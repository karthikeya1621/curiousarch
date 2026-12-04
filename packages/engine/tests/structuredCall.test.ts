/**
 * The `onCall` usage hook on `runStructuredCall` — against a fake Anthropic
 * client, no network. What matters: exactly one record per API request
 * (a repair retry is its own billed request, and so is a failed one), the
 * token counts and request id reach the record, and a broken logger can
 * never fail the call it's observing.
 */

import { describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { runStructuredCall, type AiCallRecord, type StructuredCallOptions } from "../src/inference/structuredCall.js";

const Schema = z.object({ answer: z.string().min(1) });
const tool = {
  name: "emit_answer",
  description: "x",
  input_schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
} as unknown as Anthropic.Tool;

const usage = {
  input_tokens: 120,
  output_tokens: 45,
  cache_creation_input_tokens: 10,
  cache_read_input_tokens: 800,
};

function toolResponse(input: unknown, extra: Record<string, unknown> = {}): Anthropic.Message {
  return {
    content: [{ type: "text", text: JSON.stringify(input) }],
    stop_reason: "end_turn",
    usage,
    _request_id: "req_abc",
    ...extra,
  } as unknown as Anthropic.Message;
}

function fakeClient(steps: (Anthropic.Message | Error)[]): Anthropic {
  let call = 0;
  return {
    messages: {
      create: async () => {
        const step = steps[call++];
        if (!step) throw new Error("fakeClient: out of responses");
        if (step instanceof Error) throw step;
        return step;
      },
    },
  } as unknown as Anthropic;
}

async function run(steps: (Anthropic.Message | Error)[], onCall?: (r: AiCallRecord) => void, maxRetries = 1) {
  return runStructuredCall("SYSTEM", "the question", Schema, tool, { client: fakeClient(steps), onCall, maxRetries }, "test:label");
}

describe("runStructuredCall onCall", () => {
  it("emits one ok record carrying usage, request id, prompts and output", async () => {
    const records: AiCallRecord[] = [];
    await run([toolResponse({ answer: "hi" })], (r) => records.push(r));

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      label: "test:label",
      attempt: 0,
      outcome: "ok",
      toolName: "emit_answer",
      stopReason: "end_turn",
      requestId: "req_abc",
      // The tool's description rides along as the last line — there's no tool for it to live on.
      systemPrompt: "SYSTEM\n\nOutput: x",
      output: { answer: "hi" },
      maxTokens: 32000,
      effort: "medium",
      usage: { inputTokens: 120, outputTokens: 45, cacheCreationInputTokens: 10, cacheReadInputTokens: 800 },
    });
    expect(records[0]!.messages).toEqual([{ role: "user", content: "the question" }]);
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("emits a record per attempt — a failed validation is billed, so it's recorded, then the repair", async () => {
    const records: AiCallRecord[] = [];
    const result = await run([toolResponse({ answer: "" }), toolResponse({ answer: "fixed" })], (r) => records.push(r));

    expect(result.repaired).toBe(true);
    expect(records.map((r) => [r.attempt, r.outcome])).toEqual([
      [0, "invalid"],
      [1, "ok"],
    ]);
    expect(records[0]!.error).toMatch(/answer/);
    // Each record snapshots the messages AS SENT: the repair attempt includes the failed turn, the first doesn't.
    expect(records[0]!.messages).toHaveLength(1);
    expect(records[1]!.messages.length).toBeGreaterThan(1);
  });

  it("records a response that never called the tool", async () => {
    const records: AiCallRecord[] = [];
    const noTool = { content: [{ type: "text", text: "sorry" }], stop_reason: "end_turn", usage } as unknown as Anthropic.Message;
    await run([noTool, toolResponse({ answer: "ok" })], (r) => records.push(r));

    expect(records[0]).toMatchObject({ outcome: "no-tool", stopReason: "end_turn", usage: { inputTokens: 120 } });
    expect(records[0]!.output).toEqual([{ type: "text", text: "sorry" }]);
  });

  it("fails fast on a cut-off answer — the same cap would cut off a retry too, so none is billed", async () => {
    const records: AiCallRecord[] = [];
    const cutOff = { content: [{ type: "text", text: '{"answ' }], stop_reason: "max_tokens", usage } as unknown as Anthropic.Message;
    await expect(run([cutOff, toolResponse({ answer: "ok" })], (r) => records.push(r))).rejects.toThrow(/cut off/);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "invalid", stopReason: "max_tokens" });
  });

  it("fails fast on a refusal, naming its category — a retry of the same request would be refused again", async () => {
    const records: AiCallRecord[] = [];
    const refusal = {
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", category: "cyber", explanation: null },
      usage,
    } as unknown as Anthropic.Message;
    await expect(run([refusal, toolResponse({ answer: "ok" })], (r) => records.push(r))).rejects.toThrow(/declined.*cyber/);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "no-tool", stopReason: "refusal" });
  });

  it("records a failed request (no usage known) and still throws it", async () => {
    const records: AiCallRecord[] = [];
    await expect(run([new Error("connection reset")], (r) => records.push(r))).rejects.toThrow(/connection reset/);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "error", error: "connection reset" });
    expect(records[0]!.usage).toBeUndefined();
  });

  it("never lets a throwing logger fail the call", async () => {
    const result = await run([toolResponse({ answer: "fine" })], () => {
      throw new Error("logger is down");
    });
    expect(result.data).toEqual({ answer: "fine" });
  });

  it("is a no-op when no onCall is given", async () => {
    const result = await run([toolResponse({ answer: "fine" })]);
    expect(result.data.answer).toBe("fine");
  });
});

describe("runStructuredCall validateResult", () => {
  // Not tied to any particular caller's invariant (reworkModel.ts's own
  // "no dropped edges" check has its own dedicated test) — this only proves
  // the generic wiring: a schema-valid result validateResult objects to is
  // billed and repaired exactly like a Zod failure, not a separate path.
  const rejectShort = (data: unknown) => {
    const answer = (data as { answer: string }).answer;
    return answer.length < 3 ? `"${answer}" is too short` : null;
  };

  it("accepts a result validateResult has nothing to say about", async () => {
    const result = await runStructuredCall("SYSTEM", "q", Schema, tool, { client: fakeClient([toolResponse({ answer: "long enough" })]), validateResult: rejectShort }, "t");
    expect(result.data.answer).toBe("long enough");
    expect(result.repaired).toBe(false);
  });

  it("bills and records a validateResult rejection the same way as a Zod failure — outcome 'invalid', with its message as the error", async () => {
    const records: AiCallRecord[] = [];
    const result = await runStructuredCall(
      "SYSTEM",
      "q",
      Schema,
      tool,
      {
        client: fakeClient([toolResponse({ answer: "no" }), toolResponse({ answer: "yes now" })]),
        validateResult: rejectShort,
        onCall: (r) => records.push(r),
      },
      "t",
    );

    expect(result.data.answer).toBe("yes now");
    expect(result.repaired).toBe(true);
    expect(records.map((r) => [r.attempt, r.outcome])).toEqual([
      [0, "invalid"],
      [1, "ok"],
    ]);
    expect(records[0]!.error).toBe('"no" is too short');
  });

  it("feeds validateResult's message back as real repair-retry context — the same tool_use/tool_result echo a Zod failure gets", async () => {
    const seenMessages: unknown[] = [];
    const client = fakeClient([toolResponse({ answer: "no" }), toolResponse({ answer: "yes now" })]);
    const wrapped = {
      messages: {
        create: async (params: unknown) => {
          seenMessages.push((params as { messages: unknown }).messages);
          return (client as unknown as { messages: { create: (p: unknown) => unknown } }).messages.create(params);
        },
      },
    } as unknown as Anthropic;

    await runStructuredCall("SYSTEM", "q", Schema, tool, { client: wrapped, validateResult: rejectShort }, "t");

    const repairTurn = (seenMessages[1] as { role: string; content: unknown }[])[2]!;
    expect(repairTurn.role).toBe("user");
    expect(JSON.stringify(repairTurn.content)).toContain("is too short");
  });

  it("still throws after exhausting retries when validateResult never accepts the result", async () => {
    await expect(
      runStructuredCall(
        "SYSTEM",
        "q",
        Schema,
        tool,
        { client: fakeClient([toolResponse({ answer: "no" }), toolResponse({ answer: "no" })]), validateResult: rejectShort, maxRetries: 1 },
        "t",
      ),
    ).rejects.toThrow(/too short/);
  });

  it("never lets validateResult itself crash the call — an exception from it propagates as a normal thrown error, not a silent pass", async () => {
    // Documents current behavior rather than prescribing it: unlike onCall
    // (explicitly swallowed — see structuredCall.ts), validateResult is
    // part of deciding whether the result is USABLE, so a bug in it failing
    // loud (the call rejects) is more honest than silently treating a
    // crashing check as "no problem found."
    await expect(
      runStructuredCall(
        "SYSTEM",
        "q",
        Schema,
        tool,
        {
          client: fakeClient([toolResponse({ answer: "fine" })]),
          validateResult: () => {
            throw new Error("checker bug");
          },
        },
        "t",
      ),
    ).rejects.toThrow(/checker bug/);
  });
});

describe("runStructuredCall normalizeOutput", () => {
  const call = (
    steps: (Anthropic.Message | Error)[],
    normalizeOutput: (input: unknown) => unknown,
    onCall?: (r: AiCallRecord) => void,
    onCreate?: (params: unknown) => void,
  ) => {
    const inner = fakeClient(steps);
    const client = {
      messages: {
        create: async (params: unknown) => {
          onCreate?.(params);
          return (inner as unknown as { messages: { create: (p: unknown) => unknown } }).messages.create(params);
        },
      },
    } as unknown as Anthropic;
    return runStructuredCall("SYSTEM", "q", Schema, tool, { client, normalizeOutput, onCall, maxRetries: 1 }, "t");
  };
  const fixEmpty = (input: unknown) => {
    const o = input as { answer: string };
    return o.answer === "" ? { answer: "filled in" } : input;
  };

  it("fixes an otherwise-invalid output BEFORE validation, so it costs no repair retry", async () => {
    let requests = 0;
    const result = await call([toolResponse({ answer: "" })], fixEmpty, undefined, () => requests++);
    expect(result.data.answer).toBe("filled in");
    expect(result.repaired).toBe(false);
    expect(requests).toBe(1);
  });

  it("records what the model ACTUALLY said, not the normalized value", async () => {
    const records: AiCallRecord[] = [];
    await call([toolResponse({ answer: "" })], fixEmpty, (r) => records.push(r));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "ok", output: { answer: "" } });
  });

  it("echoes the NORMALIZED value on a repair retry, so error paths index into what the model is shown", async () => {
    const seen: { messages: { role: string; content: unknown }[] }[] = [];
    let n = 0;
    // First attempt: the model said "original", the normalizer turns it into
    // something invalid. Second attempt is left alone.
    const result = await call(
      [toolResponse({ answer: "original" }), toolResponse({ answer: "fixed" })],
      (input) => (n++ === 0 ? { answer: "" } : input),
      undefined,
      (params) => seen.push(params as never),
    );
    expect(result.data.answer).toBe("fixed");
    const echoed = seen[1]!.messages[1]!.content as { type: string; text: string }[];
    expect(echoed).toEqual([{ type: "text", text: '{"answer":""}' }]); // what was validated — and what the error paths refer to
    expect(JSON.stringify(echoed)).not.toContain("original");
  });

  it("falls back to the model's original output if the normalizer throws — it must never fail a call", async () => {
    const result = await call([toolResponse({ answer: "fine" })], () => {
      throw new Error("normalizer bug");
    });
    expect(result.data.answer).toBe("fine");
  });

  it("does nothing when not given", async () => {
    const result = await run([toolResponse({ answer: "plain" })]);
    expect(result.data.answer).toBe("plain");
  });
});

describe("runStructuredCall request shape", () => {
  async function firstRequest(
    extra: Partial<StructuredCallOptions> = {},
  ): Promise<Record<string, unknown> & { requestOptions?: { headers?: Record<string, string> } }> {
    let params: Record<string, unknown> = {};
    let requestOptions: { headers?: Record<string, string> } | undefined;
    const client = {
      messages: {
        create: async (p: Record<string, unknown>, o?: { headers?: Record<string, string> }) => {
          params = p;
          requestOptions = o;
          return toolResponse({ answer: "hi" });
        },
      },
    } as unknown as Anthropic;
    await runStructuredCall("SYSTEM", "q", Schema, tool, { client, ...extra }, "t");
    return { ...params, requestOptions };
  }

  it("asks for structured output with the tool's schema — no tool, no forced tool_choice (which skips thinking and newer models reject)", async () => {
    const params = await firstRequest();
    expect(params.tools).toBeUndefined();
    expect(params.tool_choice).toBeUndefined();
    expect((params.output_config as { format: unknown }).format).toEqual({ type: "json_schema", schema: tool.input_schema });
  });

  it("thinks adaptively, at medium effort unless the step says otherwise", async () => {
    const params = await firstRequest();
    expect(params.thinking).toEqual({ type: "adaptive" });
    expect((params.output_config as { effort: string }).effort).toBe("medium");
    const low = await firstRequest({ effort: "low" });
    expect((low.output_config as { effort: string }).effort).toBe("low");
  });

  it("asks for the server-side refusal fallback on Sonnet 5.5 only — Haiku 5.5 has none", async () => {
    const sonnet = await firstRequest({ model: "claude-sonnet-5-5" });
    expect(sonnet.fallbacks).toBe("default");
    expect(sonnet.requestOptions?.headers?.["anthropic-beta"]).toBe("server-side-fallback-2026-07-01");

    const haiku = await firstRequest({ model: "claude-haiku-5-5" });
    expect(haiku.fallbacks).toBeUndefined();
    expect(haiku.requestOptions).toBeUndefined();
  });

  it("keeps the system prompt as one cacheable block, with the tool's description appended", async () => {
    const params = await firstRequest();
    expect(params.system).toEqual([{ type: "text", text: "SYSTEM\n\nOutput: x", cache_control: { type: "ephemeral" } }]);
  });
});

describe("runStructuredCall with thinking", () => {
  it("records the model that actually answered — a refusal fallback can differ from the one asked for", async () => {
    const records: AiCallRecord[] = [];
    await run([toolResponse({ answer: "hi" }, { model: "claude-sonnet-5" })], (r) => records.push(r));
    expect(records[0]!.model).toBe("claude-sonnet-5");
  });

  it("reads the answer past a leading thinking block, and passes that block back unchanged on a repair", async () => {
    const thinking = { type: "thinking", thinking: "", signature: "sig_1" };
    const first = {
      content: [thinking, { type: "text", text: JSON.stringify({ answer: "" }) }],
      stop_reason: "end_turn",
      usage,
    } as unknown as Anthropic.Message;
    const second = {
      content: [{ ...thinking, signature: "sig_2" }, { type: "text", text: JSON.stringify({ answer: "fixed" }) }],
      stop_reason: "end_turn",
      usage,
    } as unknown as Anthropic.Message;
    const seen: { messages: { role: string; content: unknown }[] }[] = [];
    const inner = fakeClient([first, second]);
    const client = {
      messages: {
        create: async (p: unknown) => {
          seen.push(p as never);
          return (inner as unknown as { messages: { create: (p: unknown) => unknown } }).messages.create(p);
        },
      },
    } as unknown as Anthropic;

    const result = await runStructuredCall("SYSTEM", "q", Schema, tool, { client }, "t");
    expect(result.data.answer).toBe("fixed");
    expect(seen[1]!.messages[1]!.content).toEqual([thinking, { type: "text", text: '{"answer":""}' }]);
  });
});
