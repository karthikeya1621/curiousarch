/**
 * `fromProse` against a fake Anthropic client — no network, no API cost.
 *
 * This exercises the part that doesn't need a live model: the validate ->
 * repair-retry -> give-up state machine. The actual "does the LLM produce a
 * sane rough model" question still needs a live key; this only proves the
 * harness around it is correct.
 *
 * `fromProse` makes THREE calls now — topology and workloadParameters in
 * parallel, then extendedComponents sequentially after (see fromProse.ts's
 * own comment on why) — so the fake client here routes canned responses by
 * which tool is being called rather than a single shared sequential queue.
 * These tests are all about the TOPOLOGY call's retry behavior; the
 * workload-parameters and extended-components calls are always given one
 * simple valid response each so neither interferes with what's being
 * tested. `workloadParameters.test.ts`/`extendedComponents.test.ts` cover
 * those calls' own retry behavior independently.
 */

import { beforeEach, describe, expect, it } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { fromProse } from "../src/inference/fromProse.js";
import { SYSTEM_PROMPT } from "../src/inference/prompt.js";
import { callName } from "./helpers/callName.js";

const validModelInput = {
  id: "toy",
  name: "Toy system",
  workload: {},
  components: [
    {
      id: "gw",
      label: "Gateway",
      kind: "gateway",
      hasRateLimiting: { rationale: "No limit stated; assumed default.", provenance: "default", value: false },
    },
    {
      id: "svc",
      label: "Service",
      kind: "service",
      instanceCount: { rationale: "Two instances stated.", provenance: "stated", value: "multiple" },
      hasCircuitBreaker: { rationale: "Default assumption.", provenance: "default", value: false },
    },
  ],
  edges: [{ from: "gw", to: "svc" }],
};

const invalidModelInput = {
  ...validModelInput,
  components: validModelInput.components.map((c) =>
    c.id === "svc" ? { ...c, hasCircuitBreaker: { ...c.hasCircuitBreaker, rationale: "" } } : c,
  ),
};

const validWorkloadParamsInput = {
  users: { included: true, tier: 100, target: 100 },
  requests: { included: false, tier: 1000, target: 1000 },
};

function toolUseResponse(toolName: string, input: unknown): Anthropic.Message {
  return {
    content: [{ type: "text", text: JSON.stringify(input) }],
  } as unknown as Anthropic.Message;
}

function textOnlyResponse(): Anthropic.Message {
  return { content: [{ type: "text", text: "I have a question first." }] } as unknown as Anthropic.Message;
}

function toolNameOf(args: unknown): string {
  return callName(args);
}

const emptyExtendedComponentsInput = { components: [], edges: [] };

/** What the coverage check answers in these tests: by default every named part is covered. */
let coverageInput: unknown = { parts: [] };
function coverageResponse(): Anthropic.Message {
  return toolUseResponse("emit_coverage", coverageInput);
}

/**
 * Routes by which tool is being called (`emit_system_model` vs
 * `emit_workload_parameters` vs `emit_extended_components`), since
 * fromProse now makes all three (the first two concurrently, the third
 * after). Each tool gets its own sequential queue of canned responses.
 */
function fakeClient(topologyResponses: Anthropic.Message[]): Anthropic {
  let topologyCall = 0;
  let workloadCall = 0;
  let extendedCall = 0;
  return {
    messages: {
      create: async (args: unknown) => {
        const tool = toolNameOf(args);
        if (tool === "emit_workload_parameters") {
          const response = workloadCall === 0 ? toolUseResponse("emit_workload_parameters", validWorkloadParamsInput) : undefined;
          workloadCall++;
          if (!response) throw new Error("fakeClient: no more canned workload-parameters responses");
          return response;
        }
        if (tool === "emit_coverage") return coverageResponse();
        if (tool === "emit_extended_components") {
          const response = extendedCall === 0 ? toolUseResponse("emit_extended_components", emptyExtendedComponentsInput) : undefined;
          extendedCall++;
          if (!response) throw new Error("fakeClient: no more canned extended-components responses");
          return response;
        }
        const response = topologyResponses[topologyCall];
        topologyCall++;
        if (!response) throw new Error("fakeClient: no more canned topology responses");
        return response;
      },
    },
  } as unknown as Anthropic;
}

describe("fromProse", () => {
  beforeEach(() => {
    coverageInput = { parts: [] };
  });

  it("returns a model unrepaired when the first attempt validates", async () => {
    const client = fakeClient([toolUseResponse("emit_system_model", validModelInput)]);
    const result = await fromProse("a toy system", { client });

    expect(result.repaired).toBe(false);
    expect(result.model.id).toBe("toy");
    // The workload-parameters call's result is merged in alongside the topology.
    expect(result.model.workload.users?.tier).toBe(100);
  });

  it("starts at the minimum for the lowest tier: a protection the model chose on its own comes back off, one the description states stays on", async () => {
    const chosen = {
      ...validModelInput,
      components: validModelInput.components.map((c) =>
        c.id === "gw"
          ? { ...c, hasRateLimiting: { rationale: "Typical for a public gateway.", provenance: "default", value: true } }
          : c.id === "svc"
            ? { ...c, hasCircuitBreaker: { rationale: "The description says calls use breakers.", provenance: "stated", value: true } }
            : c,
      ),
    };
    const client = fakeClient([toolUseResponse("emit_system_model", chosen)]);
    const result = await fromProse("a toy system", { client });
    const gw = result.model.components.find((c) => c.id === "gw") as unknown as { hasRateLimiting: { value: boolean } };
    const svc = result.model.components.find((c) => c.id === "svc") as unknown as { hasCircuitBreaker: { value: boolean } };
    expect(gw.hasRateLimiting.value).toBe(false);
    expect(svc.hasCircuitBreaker.value).toBe(true);
  });

  it("repairs once when the first attempt fails validation", async () => {
    const client = fakeClient([
      toolUseResponse("emit_system_model", invalidModelInput),
      toolUseResponse("emit_system_model", validModelInput),
    ]);
    const result = await fromProse("a toy system", { client });

    expect(result.repaired).toBe(true);
    expect(result.model.id).toBe("toy");
  });

  it("treats a response with no tool_use block as a failed attempt, not a crash", async () => {
    const client = fakeClient([textOnlyResponse(), toolUseResponse("emit_system_model", validModelInput)]);
    const result = await fromProse("a toy system", { client });

    expect(result.repaired).toBe(true);
  });

  it("throws with the validation error after exhausting the repair retry", async () => {
    const client = fakeClient([
      toolUseResponse("emit_system_model", invalidModelInput),
      toolUseResponse("emit_system_model", invalidModelInput),
    ]);

    await expect(fromProse("a toy system", { client })).rejects.toThrow(
      /still failed validation/i,
    );
  });

  it("requires an API key when no client is injected", async () => {
    const original = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      await expect(fromProse("a toy system")).rejects.toThrow(/API key/i);
    } finally {
      if (original !== undefined) process.env.ANTHROPIC_API_KEY = original;
    }
  });

  it("respects maxRetries: 0 by giving up after the first failure", async () => {
    const client = fakeClient([toolUseResponse("emit_system_model", invalidModelInput)]);
    await expect(
      fromProse("a toy system", { client, maxRetries: 0 }),
    ).rejects.toThrow(/after 0 repair attempt/i);
  });

  it("gives the repair attempt its own previous answer to correct, not just an error string", async () => {
    // Discovered live (reworkModel, same shared retry loop): appending the
    // repair instruction as a second consecutive plain "user" message, with
    // no assistant turn showing what the model actually output before,
    // left it repairing blind — on a large input it reconstructed something
    // even MORE broken than the original rather than a precise fix. The fix
    // is to echo the previous answer as an assistant turn, then a user turn
    // naming what failed (under structured outputs there is no tool call to
    // answer with a tool_result). This test inspects the actual second
    // `messages.create` call (for the topology tool specifically) to
    // confirm that shape, not just the outcome.
    const topologyCalls: unknown[] = [];
    const client = {
      messages: {
        create: async (args: unknown) => {
          const tool = toolNameOf(args);
          if (tool === "emit_workload_parameters") {
            return toolUseResponse("emit_workload_parameters", validWorkloadParamsInput);
          }
          if (tool === "emit_extended_components") {
            return toolUseResponse("emit_extended_components", emptyExtendedComponentsInput);
          }
          if (tool === "emit_coverage") return coverageResponse();
          topologyCalls.push(args);
          return topologyCalls.length === 1
            ? toolUseResponse("emit_system_model", invalidModelInput)
            : toolUseResponse("emit_system_model", validModelInput);
        },
      },
    } as unknown as Anthropic;

    await fromProse("a toy system", { client });

    expect(topologyCalls).toHaveLength(2);
    const secondCallMessages = (topologyCalls[1] as { messages: Anthropic.MessageParam[] }).messages;

    // [user: original prose, assistant: the invalid answer, user: the error]
    expect(secondCallMessages).toHaveLength(3);
    expect(secondCallMessages[0]!.role).toBe("user");

    const assistantTurn = secondCallMessages[1]!;
    expect(assistantTurn.role).toBe("assistant");
    const assistantContent = assistantTurn.content as Anthropic.TextBlockParam[];
    expect(assistantContent).toHaveLength(1);
    expect(assistantContent[0]!.type).toBe("text");
    expect(JSON.parse(assistantContent[0]!.text)).toEqual(invalidModelInput);

    const repairTurn = secondCallMessages[2]!;
    expect(repairTurn.role).toBe("user");
    expect(String(repairTurn.content)).toMatch(/did not validate/i);
  });
});

describe("SYSTEM_PROMPT", () => {
  it("asks for short rationales (output tokens are most of a build's cost)", () => {
    expect(SYSTEM_PROMPT).toMatch(/one short sentence \(roughly 8 to 15 words\)/);
  });

  it("asks for the system's defining data path as its own component (a media tier was missing from a Zoom-like build)", () => {
    expect(SYSTEM_PROMPT).toMatch(/defining data path and give it its own component/);
  });

  // Regression test for a confirmed-live bug, not a style preference: naming
  // the exact banned rationale word ("placeholder") as the negative example
  // measurably primes the model to reproduce that literal word when it has
  // nothing specific to say (see schema.ts's STRUCTURAL_SELF_CHECK doc
  // comment). Only checking the distinctive ones — "none"/"unknown" are also
  // banned but too common as ordinary English to substring-check safely.
  it("asks for protections to start OFF at the starting tier, and says 'typical' means a first launch", () => {
    expect(SYSTEM_PROMPT).toMatch(/protections: rate limiting, circuit breakers, stampede protection and dead-letter queues are all OFF/);
    expect(SYSTEM_PROMPT).toMatch(/typical for a first launch/);
    expect(SYSTEM_PROMPT).toMatch(/on only when the description states the system already has it/);
  });

  it("never spells out a banned rationale word as an example", () => {
    const text = SYSTEM_PROMPT.toLowerCase();
    for (const word of ["placeholder", "lorem ipsum", "tbd", "n/a"]) {
      expect(text).not.toContain(word);
    }
  });
});

describe("fromProse: the description-coverage check", () => {
  const part = (name: string, owner: string, componentId: string) => ({ name, owner, componentId, reason: "because" });
  const withSubscriber = {
    ...validModelInput,
    components: [
      ...validModelInput.components,
      { id: "audit", label: "Audit service", kind: "service", instanceCount: { rationale: "One instance at launch.", provenance: "default", value: "single" }, hasCircuitBreaker: { rationale: "Not part of the described system.", provenance: "default", value: false } },
    ],
    edges: [...validModelInput.edges, { from: "svc", to: "audit" }],
  };

  /** A client that records every topology call's user content and answers topology calls in order. */
  function recording(topologies: unknown[]) {
    const seen: string[] = [];
    let topologyCall = 0;
    const client = {
      messages: {
        create: async (args: { tools?: { name: string }[]; messages: { content: unknown }[] }) => {
          const tool = callName(args);
          if (tool === "emit_workload_parameters") return toolUseResponse("emit_workload_parameters", validWorkloadParamsInput);
          if (tool === "emit_extended_components") return toolUseResponse("emit_extended_components", emptyExtendedComponentsInput);
          if (tool === "emit_coverage") return coverageResponse();
          seen.push(JSON.stringify(args.messages[0]!.content));
          const next = topologies[topologyCall++];
          if (!next) throw new Error("no more topology responses");
          return toolUseResponse("emit_system_model", next);
        },
      },
    } as unknown as Anthropic;
    return { client, seen };
  }

  it("a part the draft leaves out triggers exactly one more draft that spells it out, and that draft is used", async () => {
    coverageInput = { parts: [part("gateway", "base", "gw"), part("audit subscriber", "base", "")] };
    const { client, seen } = recording([validModelInput, withSubscriber]);
    const result = await fromProse("a toy system with an audit subscriber", { client });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("left out these parts");
    expect(seen[1]).toContain("audit subscriber");
    expect(result.model.components.map((c) => c.id)).toContain("audit");
  });

  it("when every named part is covered there is no second draft", async () => {
    coverageInput = { parts: [part("gateway", "base", "gw"), part("service", "base", "svc"), part("a CDN", "extended", ""), part("users", "not-built", "")] };
    const { client, seen } = recording([validModelInput]);
    await fromProse("a toy system", { client });
    expect(seen).toHaveLength(1);
  });

  it("the prompt makes a named subscriber a 'base' part when nothing covers it, and reserves 'not-built' for things never built", async () => {
    let prompt = "";
    const client = {
      messages: {
        create: async (args: { tools?: { name: string }[]; system?: unknown }) => {
          const tool = callName(args);
          if (tool === "emit_coverage") { prompt = JSON.stringify(args.system); return coverageResponse(); }
          if (tool === "emit_workload_parameters") return toolUseResponse("emit_workload_parameters", validWorkloadParamsInput);
          if (tool === "emit_extended_components") return toolUseResponse("emit_extended_components", emptyExtendedComponentsInput);
          return toolUseResponse("emit_system_model", validModelInput);
        },
      },
    } as unknown as Anthropic;
    await fromProse("a toy system", { client });
    expect(prompt).toContain("never \\\"not-built\\\"");
    expect(prompt).toContain("ONLY for something that is never built or run");
  });

  it("an extended or non-component part is never asked for, even with no component id", async () => {
    coverageInput = { parts: [part("a CDN", "extended", ""), part("a million users", "not-built", "")] };
    const { client, seen } = recording([validModelInput]);
    await fromProse("a toy system", { client });
    expect(seen).toHaveLength(1);
  });

  it("a failed second draft falls back to the first, and a failed check never fails the build", async () => {
    coverageInput = { parts: [part("audit subscriber", "base", "")] };
    const { client } = recording([validModelInput]); // the second draft has no canned response -> throws
    const result = await fromProse("a toy system", { client });
    expect(result.model.components.map((c) => c.id)).toEqual(["gw", "svc"]);
    coverageInput = { parts: [part("x", "base", "ghost-id")] }; // invalid id twice -> the check gives up
    const again = await fromProse("a toy system", { client: recording([validModelInput]).client });
    expect(again.model.components).toHaveLength(2);
  });

  it("is skipped when the draft is already near the component cap", async () => {
    const big = {
      ...validModelInput,
      components: [
        ...validModelInput.components,
        ...Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, label: `S${i}`, kind: "service", instanceCount: { rationale: "One instance at launch.", provenance: "default", value: "single" }, hasCircuitBreaker: { rationale: "Not part of the described system.", provenance: "default", value: false } })),
      ],
      edges: [...validModelInput.edges, ...Array.from({ length: 12 }, (_, i) => ({ from: "svc", to: `s${i}` }))],
    };
    coverageInput = { parts: [part("audit subscriber", "base", "")] };
    const { client, seen } = recording([big]);
    await fromProse("a big toy system", { client });
    expect(seen).toHaveLength(1); // 14 components: no coverage call, no second draft
  });

  it("a direct edge beside a path through a newly built load balancer is removed at build (the rewrites run on the merged graph)", async () => {
    const lb = {
      id: "lb1", label: "Load balancer", kind: "load-balancer",
      instanceCount: { value: "single", provenance: "default", rationale: "One balancer at launch scale." },
      hasHealthChecks: { value: false, provenance: "default", rationale: "No health checks described." },
    };
    const client = {
      messages: {
        create: async (args: { tools?: { name: string }[] }) => {
          const tool = callName(args);
          if (tool === "emit_workload_parameters") return toolUseResponse("emit_workload_parameters", validWorkloadParamsInput);
          if (tool === "emit_coverage") return coverageResponse();
          if (tool === "emit_extended_components") return toolUseResponse("emit_extended_components", { components: [lb], edges: [{ from: "gw", to: "lb1" }, { from: "lb1", to: "svc" }] });
          return toolUseResponse("emit_system_model", validModelInput);
        },
      },
    } as unknown as Anthropic;
    const result = await fromProse("a toy system", { client });
    expect(result.model.edges).not.toContainEqual({ from: "gw", to: "svc" });
    expect(result.model.edges).toContainEqual({ from: "gw", to: "lb1" });
  });
});

describe("the build thinks at high effort; its utility calls and Re-simulate do not", () => {
  it("sends high to the topology draft and the extended step, and leaves workload and coverage at low", async () => {
    const effortByStep = new Map<string, string>();
    const client = {
      messages: {
        create: async (args: unknown) => {
          const step = toolNameOf(args);
          effortByStep.set(step, (args as { output_config: { effort: string } }).output_config.effort);
          if (step === "emit_workload_parameters") return toolUseResponse(step, validWorkloadParamsInput);
          if (step === "emit_coverage") return coverageResponse();
          if (step === "emit_extended_components") return toolUseResponse(step, emptyExtendedComponentsInput);
          return toolUseResponse("emit_system_model", validModelInput);
        },
      },
    } as unknown as Anthropic;
    await fromProse("a toy system", { client });
    expect(effortByStep.get("emit_system_model")).toBe("high");
    expect(effortByStep.get("emit_extended_components")).toBe("high");
    expect(effortByStep.get("emit_workload_parameters")).toBe("low");
    expect(effortByStep.get("emit_coverage")).toBe("low");
  });
});
