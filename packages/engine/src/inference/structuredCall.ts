/**
 * The shared core behind every structured-output AI call in this package —
 * `fromProse`, `reworkModel`, `identifyFailures`, `explainFix`, chat. One LLM
 * call using structured outputs (`output_config.format`), Zod validation
 * against whatever schema the caller passes, one repair retry on validation
 * failure.
 *
 * Structured outputs, not a forced tool call (PLAN-7 phase 1): a forced
 * `tool_choice` skips thinking, and Sonnet 5.5 / Opus 5.5 / Fable reject it
 * with a 400. Callers still hand over an `Anthropic.Tool` — its
 * `input_schema` is the strict-safe JSON Schema sent as the output format
 * (same grammar compiler and limits as strict tools, so tests/toolSchema.test.ts
 * still guards it), its `description` is appended to the system prompt, and
 * its `name` labels the usage record. Keeping that shape left the seven
 * callers untouched.
 *
 * Schema/tool-agnostic (originally lived inside fromProse.ts, hardcoded to
 * `SystemModelSchema`, before `identifyFailures` and the rest needed the
 * exact same retry machinery for a different output shape). Extracted
 * rather than duplicated: this loop has already had multiple separate
 * live-discovered bugs fixed in it (the strict-mode JSON Schema gotchas
 * `fromProse.ts` documents, and the repair-retry-repairs-blind bug fixed
 * earlier this session) — every caller should get every fix, not just the
 * ones written after it existed.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { z } from "zod";

export interface StructuredCallOptions {
  apiKey?: string;
  model?: string;
  /** Repair attempts after the first call. */
  maxRetries?: number;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
  /**
   * How much the model thinks before answering (adaptive thinking is always
   * on). Defaults to `DEFAULT_EFFORT`; mechanical steps pass "low". Set per
   * step at the call site, before `...options`, so a caller can still
   * override it.
   */
  effort?: Effort;
  client?: Anthropic;
  /**
   * Prior conversation turns, prepended before the new user turn — the
   * only caller that sets this today is chatWithProject.ts, for genuine
   * multi-turn memory. Every other caller (fromProse, reworkModel,
   * identifyFailures, explainFix) is a one-shot call and simply never
   * sets it, so this is a no-op for them.
   */
  history?: Anthropic.MessageParam[];
  /**
   * Called once per API request (including repair retries and failed
   * requests) — see `AiCallRecord`. Purely observational: it can't change
   * the call, and if it throws the error is swallowed, so a broken logger
   * can never fail an AI call. Every inference function forwards `options`
   * to each `runStructuredCall` it makes, so setting this once on a public
   * entry point (`reworkModel`, `fromProse`, ...) observes all of its calls.
   */
  onCall?: (record: AiCallRecord) => void;
  /**
   * An extra check run AFTER `schema` itself validates, for an invariant
   * Zod can't express because it needs something Zod never sees: the input
   * this call is REVISING, not just the proposed output in isolation (e.g.
   * reworkModel.ts's own "did this drop an edge between two components it
   * kept" check, which needs the ORIGINAL model to answer). Return a
   * description of the problem to treat it exactly like a Zod validation
   * failure — a real, billed repair-retry, the description fed back to the
   * model the same way a Zod error would be; return null/undefined when the
   * result is fine.
   *
   * Exists because a schema-valid result can still be substantively wrong
   * in a way schema.ts's own superRefine has no way to catch — confirmed
   * live: a repair-retry once satisfied every Zod rule by patching a
   * catastrophically degenerate first attempt (a single component, one
   * edge) just enough to pass, rather than regenerating a real answer,
   * silently discarding almost the entire input model. That result was
   * schema-valid and shipped as "success."
   *
   * Typed `unknown`, not the call's own generic result type — this
   * interface isn't itself generic (every caller across the codebase
   * shares this one type), so `runStructuredCall<T>` calls it with its own
   * already-validated `T` and the one caller that sets this (reworkModel.ts)
   * narrows it back with a cast it can make safely, since it's the one that
   * knows which schema this options object is actually paired with.
   */
  validateResult?: (data: unknown) => string | null | undefined;
  /**
   * Rewrites the tool arguments BEFORE schema validation — for a mistake the
   * caller can undo deterministically, so it doesn't cost a billed repair
   * retry. reworkModel.ts uses it to drop edges that point at components it
   * was told it isn't allowed to reference: exactly what the prompt asks the
   * model to leave out, done in code instead of re-asked for.
   *
   * What's validated, echoed back on a repair retry, and returned as `raw` is
   * the NORMALIZED value, so every validation error's path (`edges.3.to`)
   * indexes into what the model is shown; `AiCallRecord.output` keeps the
   * model's original, since that's what it actually said. If it throws, the
   * original is used unchanged — a buggy normalizer must not fail a call.
   */
  normalizeOutput?: (input: unknown) => unknown;
}

/**
 * One API request made by `runStructuredCall` — a repair retry is its own
 * record, since it is its own billed request. Handed to
 * `StructuredCallOptions.onCall` so a caller can log usage without this
 * package knowing anything about where (a database, a file) or for whom.
 */
export interface AiCallRecord {
  /** Which inference step made the call (`fromProse`, `reworkModel`, `chatWithProject:route`, ...). */
  label: string;
  /** 0 for the first request, 1+ for a repair retry. */
  attempt: number;
  /** The model that answered (a server-side refusal fallback can differ from the one asked for). */
  model: string;
  /** The effort level asked for. Not stored in `ai_calls` yet (no column); there for logs and evals. */
  effort?: Effort;
  maxTokens: number;
  systemPrompt: string;
  /** The messages exactly as sent on this attempt (a repair attempt includes the failed turn). */
  messages: Anthropic.MessageParam[];
  toolName: string;
  /**
   * ok: the output validated. invalid: it came back but failed validation (a
   * retry may follow), or was cut off at `max_tokens` (no retry: the same cap
   * would cut it off again). no-tool: no usable JSON came back — a refusal
   * (`stop_reason: "refusal"`, no retry) or a reply that isn't JSON. The
   * name predates structured outputs and is kept because the `ai_calls`
   * table's check constraint lists exactly these four values. error: the
   * request itself failed (network, timeout, API error) — no usage is known
   * for these.
   */
  outcome: "ok" | "invalid" | "no-tool" | "error";
  /** The validation failure, or the request error message. */
  error?: string;
  /** The parsed JSON output (ok/invalid), or the raw response content (no-tool). */
  output?: unknown;
  stopReason: string | null;
  /** Anthropic's request id, for support — absent on a client-injected fake. */
  requestId?: string | null;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheCreationInputTokens: number;
    cacheReadInputTokens: number;
  };
  startedAt: number;
  durationMs: number;
}

export interface StructuredCallResult<T> {
  data: T;
  /** The output before validation (after `normalizeOutput`), for docs/inference-log.md. */
  raw: unknown;
  /** True if the first attempt failed validation and the retry succeeded. */
  repaired: boolean;
}

/**
 * Named by PURPOSE, not cost or speed — two tiers of what a call actually
 * needs, each overridable via env var for testing a different model
 * without touching code (set in .env.local, restart the dev server). An
 * explicit `options.model` on any individual call (see runStructuredCall
 * below) still wins over both.
 *
 * Deliberately vendor-neutral names, not ANTHROPIC_*: today this only
 * ever reaches Anthropic's API (the client below is always
 * `new Anthropic(...)`), so pointing this at a non-Claude model id will
 * fail — swapping the actual provider needs a real abstraction layer
 * (a different client, different tool-use/response shapes), not built
 * here. The naming just avoids a rename later if that layer gets built.
 */
// AI_REASONING_MODEL — judges the architecture: decides findings, topology,
// how to implement a fix or a chat-requested change. Everything this
// product's actual value depends on getting right. Sonnet 5.5: the same
// price as Sonnet 5 (cache reads half), so this keeps the "stay on Sonnet"
// decision (docs/context/findings-and-chat.md).
const REASONING_MODEL = process.env.AI_REASONING_MODEL || "claude-sonnet-5-5";
/**
 * AI_UTILITY_MODEL — everything else: a mechanical classification (is
 * this chat message a question or a change request?), snapping a stated
 * number to the nearest ladder rung, or narrating one sentence of "why
 * this fix fits." Never a call that decides what's wrong with a system or
 * how to change it (see workloadParameters.ts, chatWithProject.ts's route
 * call, explainFix.ts for where this is actually used). Still a
 * current-generation model, not a stale cheap one: Haiku 5.5, about a tenth
 * of Haiku 4.5's price. Haiku 4.5 can't be set back here: it rejects both
 * adaptive thinking and `effort`, which every request now sends.
 */
export const UTILITY_MODEL = process.env.AI_UTILITY_MODEL || "claude-haiku-5-5";
/**
 * Was 90s. Thinking makes reasoning calls longer, and the SDK retries a
 * timed-out request once, so a cap that is too tight doubles the wait. A
 * Re-simulate makes its calls one after another inside a 300s route limit
 * (`maxDuration`), so this stays well under it; measure before raising.
 */
const DEFAULT_TIMEOUT_MS = 150_000;

/**
 * `label` only affects error-message text (which caller to blame in a
 * thrown error) and the `STRUCTURED_CALL_DEBUG` env var checked for
 * verbose logging.
 */
/**
 * Shared by every structured call. Recorded on each `AiCallRecord` too, so
 * "did this call hit the ceiling" is answerable from a stored row alone.
 * Found live: 4096 cut off a large `reworkModel` answer once the extended
 * kinds made 15-20+ component systems reachable; 8192 was the next step.
 * Thinking tokens now count against it too, so 32000. Still a non-streaming
 * request: the client's explicit `timeout` (DEFAULT_TIMEOUT_MS) is what
 * bounds it, and the SDK only demands streaming when no timeout is set.
 */
const MAX_OUTPUT_TOKENS = 32000;

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Adaptive thinking on every call (PLAN-7 phase 2): the model decides how
 * much to think, and `effort` scales it. Phase 1 ran with thinking off;
 * before that, the forced tool call skipped thinking altogether, so no step
 * had ever reasoned before answering. Medium for judgement steps; the
 * mechanical ones pass "low".
 */
const DEFAULT_EFFORT: Effort = "medium";

/**
 * Server-side refusal fallback: if Sonnet 5.5 declines (cyber or
 * frontier_llm categories), the API re-runs the same request on Sonnet 5
 * inside the same call. Sent only to Sonnet 5.5: Haiku 5.5 has no fallback,
 * and other models aren't known to accept the field. Not in this SDK
 * version's non-beta types, hence the header plus an extra body field.
 */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
function supportsDefaultFallback(model: string): boolean {
  return model === "claude-sonnet-5-5";
}

/** The text blocks of a response, joined — the JSON answer under structured outputs. */
function responseText(content: Anthropic.ContentBlock[]): string {
  return content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

export async function runStructuredCall<T>(
  systemPrompt: string,
  userContent: string,
  schema: z.ZodType<T>,
  tool: Anthropic.Tool,
  options: StructuredCallOptions = {},
  label = "structuredCall",
): Promise<StructuredCallResult<T>> {
  const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!options.client && !apiKey) {
    throw new Error(
      `${label} requires an Anthropic API key. Set ANTHROPIC_API_KEY or pass { apiKey }.`,
    );
  }

  // maxRetries: 1 (SDK default is 2): transport-level retries stack under this function's own repair retries, and one
  // slow call could otherwise take 3 x the timeout.
  const client = options.client ?? new Anthropic({ apiKey, timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, maxRetries: 1 });
  const model = options.model ?? REASONING_MODEL;
  const effort = options.effort ?? DEFAULT_EFFORT;
  const maxRetries = options.maxRetries ?? 1;
  const fallback = supportsDefaultFallback(model);

  // Prompt caching: the system prompt is identical across every call this
  // label makes (every identifyFailures call shares the same instructions;
  // every repair-retry attempt within one call reuses them too), so it's a
  // cache breakpoint. The tool's description is appended here because there
  // is no tool any more for it to live on; it's static per label, so the
  // prefix stays stable.
  const fullSystemPrompt = tool.description ? `${systemPrompt}\n\nOutput: ${tool.description}` : systemPrompt;
  const cachedSystem: Anthropic.TextBlockParam[] = [
    { type: "text", text: fullSystemPrompt, cache_control: { type: "ephemeral" } },
  ];
  const outputFormat: Anthropic.JSONOutputFormat = {
    type: "json_schema",
    schema: tool.input_schema as unknown as Record<string, unknown>,
  };

  const messages: Anthropic.MessageParam[] = [
    ...(options.history ?? []),
    { role: "user", content: userContent },
  ];

  let lastError = "";
  let lastRaw: unknown;
  /**
   * The previous attempt's response content, with its JSON text replaced by
   * the NORMALIZED value (see `normalizeOutput`), so a repair retry shows the
   * model its own prior answer, not just a description of what was wrong
   * with it — a repair from the error alone was found live to repair
   * blind. Left unset after an attempt that produced no JSON: the repair
   * message falls back to a plain user turn then.
   */
  let lastAssistantContent: Anthropic.ContentBlockParam[] | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      if (lastAssistantContent) {
        messages.push(
          { role: "assistant", content: lastAssistantContent },
          {
            role: "user",
            content: `Your previous output did not validate: ${lastError}\n\nRespond again with a corrected version that fixes exactly this problem.`,
          },
        );
      } else {
        messages.push({
          role: "user",
          content: `Your previous response was not the required JSON output: ${lastError}\n\nRespond with the structured output.`,
        });
      }
    }

    const startedAt = Date.now();
    const emit = (partial: Pick<AiCallRecord, "outcome"> & Partial<AiCallRecord>) => {
      if (!options.onCall) return;
      try {
        options.onCall({
          label,
          attempt,
          model,
          effort,
          maxTokens: MAX_OUTPUT_TOKENS,
          systemPrompt: fullSystemPrompt,
          // A copy: `messages` grows on the next attempt's repair turn.
          messages: [...messages],
          toolName: tool.name,
          stopReason: null,
          startedAt,
          durationMs: Date.now() - startedAt,
          ...partial,
        });
      } catch {
        // Observational only — never let a logger fail the call.
      }
    };

    let response: Anthropic.Message;
    try {
      const body: Anthropic.MessageCreateParamsNonStreaming = {
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        thinking: { type: "adaptive" },
        system: cachedSystem,
        output_config: { format: outputFormat, effort },
        messages,
        ...(fallback ? ({ fallbacks: "default" } as object) : {}),
      };
      response = await client.messages.create(body, fallback ? { headers: { "anthropic-beta": FALLBACK_BETA } } : undefined);
    } catch (err) {
      emit({
        outcome: "error",
        error: err instanceof Error ? err.message : String(err),
        requestId: (err as { requestID?: string | null } | undefined)?.requestID ?? null,
      });
      throw err;
    }
    const usage = response.usage
      ? {
          inputTokens: response.usage.input_tokens ?? 0,
          outputTokens: response.usage.output_tokens ?? 0,
          cacheCreationInputTokens: response.usage.cache_creation_input_tokens ?? 0,
          cacheReadInputTokens: response.usage.cache_read_input_tokens ?? 0,
        }
      : undefined;
    const responseMeta = {
      ...(response.model ? { model: response.model } : {}),
      stopReason: response.stop_reason ?? null,
      requestId: (response as { _request_id?: string | null })._request_id ?? null,
      usage,
    };

    // A refusal won't change on a repair retry of the same request, and a
    // cut-off answer would be cut off again at the same cap — both used to
    // fall through to a billed repair retry that couldn't succeed. Fail now;
    // the web layer turns the throw into its friendly error.
    if (response.stop_reason === "refusal") {
      const category = response.stop_details?.category ?? "unspecified";
      const error = `The model declined the request (refusal, category: ${category}).`;
      emit({ outcome: "no-tool", error, output: response.content, ...responseMeta });
      throw new Error(`${label}: ${error}`);
    }
    if (response.stop_reason === "max_tokens") {
      const error = `The output was cut off at the ${MAX_OUTPUT_TOKENS}-token limit.`;
      emit({ outcome: "invalid", error, output: response.content, ...responseMeta });
      throw new Error(`${label}: ${error}`);
    }

    const text = responseText(response.content);
    let output: unknown;
    try {
      output = JSON.parse(text);
    } catch {
      lastError = text.trim() === "" ? "The model responded with no output." : "The model's output was not valid JSON.";
      emit({ outcome: "no-tool", error: lastError, output: response.content, ...responseMeta });
      lastRaw = response.content;
      lastAssistantContent = undefined;
      if (process.env.STRUCTURED_CALL_DEBUG) {
        console.error(`[${label}] attempt ${attempt}: no JSON output. content:`, JSON.stringify(response.content));
      }
      continue;
    }

    if (process.env.STRUCTURED_CALL_DEBUG) {
      console.error(`[${label}] attempt ${attempt}: raw output:`, text);
    }

    let candidate: unknown = output;
    if (options.normalizeOutput) {
      try {
        candidate = options.normalizeOutput(output);
      } catch {
        candidate = output;
      }
    }
    // Non-text blocks (thinking, once phase 2 turns it on) pass back
    // unchanged; the answer text becomes the normalized value.
    const echo = (): Anthropic.ContentBlockParam[] => [
      ...response.content.filter((block) => block.type !== "text").map((block) => block as Anthropic.ContentBlockParam),
      { type: "text", text: JSON.stringify(candidate) },
    ];

    const parsed = schema.safeParse(candidate);
    if (parsed.success) {
      const resultProblem = options.validateResult?.(parsed.data);
      if (!resultProblem) {
        emit({ outcome: "ok", output, ...responseMeta });
        return { data: parsed.data, raw: candidate, repaired: attempt > 0 };
      }
      // Schema-valid, but validateResult says it's still wrong — billed and
      // repaired exactly like a Zod failure below (same emit, same echo of
      // the prior answer next iteration), not a separate path.
      lastRaw = candidate;
      lastAssistantContent = echo();
      lastError = resultProblem;
      emit({ outcome: "invalid", error: lastError, output, ...responseMeta });
      continue;
    }

    lastRaw = candidate;
    lastAssistantContent = echo();
    lastError = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    emit({ outcome: "invalid", error: lastError, output, ...responseMeta });
  }

  const rawSnippet = JSON.stringify(lastRaw)?.slice(0, 500);
  throw new Error(
    `${label}: structured output still failed validation after ${maxRetries} ` +
      `repair attempt(s). Last error: ${lastError}\nLast raw output (truncated): ${rawSnippet}`,
  );
}
