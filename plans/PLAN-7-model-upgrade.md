# PLAN-7: Upgrade the AI layer to current Claude capabilities

Status: **Complete (Dec 4 2026).** Phases 1–3 done and verified live: Phase 1 $0.54, Phase 2 ~$1.35, Phase 3 $1.16, about $3.05 in total. Phase 4 closed without code changes: measured, not worth doing (below).

## Where we are

| | Today | Problem |
|---|---|---|
| Reasoning model | `claude-sonnet-5` ($2/$10) | Superseded by Sonnet 5.5 at the **same price** (cache reads half price) |
| Utility model | `claude-haiku-4-5-20251001` ($1/$5) | Haiku 5.5 is **$0.10/$0.50**, about 10x cheaper, with better instruction following |
| Output mechanism | Forced `tool_choice: {type: "tool"}` + `strict: true` on every call (`structuredCall.ts:309`) | 1) A forced tool call **skips thinking**, so builds, reworks and findings all answer with no reasoning step. 2) Sonnet 5.5, Opus 5.5 and Fable reject forced tool_choice with a 400, so the code is locked to older models |
| Thinking / effort | Not set | We get no thinking now. Once forced tool use is gone, Sonnet 5.5 runs adaptive thinking at effort `high` by default, so cost would change with nobody choosing it |
| `max_tokens` | 8192, non-streaming | Too small once thinking counts toward it. A cut-off answer currently looks like a validation failure and triggers a **billed repair retry** |
| Stop reasons | Not checked | `max_tokens` and `refusal` both fall through to the repair loop and get re-billed |
| Pricing table | Flat 0.1x cache-read multiplier | Sonnet 5.5 cache reads are 0.05x of input, and the new model ids are missing, so the dashboard would show `null` cost |

The prompts compensate for having no thinking ("write the rationale before deciding… reason first, conclude second", the 8 `considered` review areas). That scaffolding stays: it is shown to the user and checked in code. With thinking on, the model also gets to reason *before* it commits to a JSON answer.

Related decision: we stay on Sonnet ([findings-and-chat.md](../docs/context/findings-and-chat.md)). Sonnet 5.5 is the same tier at the same price, so moving to it keeps that decision. This plan does **not** move the reasoning model to Opus. Phase 1 does remove the forced-tool-use blocker, so a cheap Opus 5.5 A/B becomes possible later ($4/$20, cheaper than the Opus 5 trial was) if you ever want one.

## Phases

Each phase can ship on its own and has its own rollback.

### Phase 1: Replace forced tool use with structured outputs (no model change)

Change `runStructuredCall` only. Every caller keeps its schema, `normalizeOutput`, `validateResult` and repair loop.

- Send the existing hand-built JSON Schema (already strict-safe, with hoisted `definitions`) as `output_config: { format: { type: "json_schema", schema } }`. Drop `tools` and `tool_choice`. Read the first `text` block by type and `JSON.parse` it, then run the same Zod check.
- Repair turn: append the **whole** `response.content` as the assistant turn (thinking blocks included, unchanged), then a user turn with the validation error. History stays append-only, which keeps preserved thinking valid.
- The `no-tool` outcome goes away. Add `truncated` (`stop_reason: "max_tokens"`) and `refused` (`stop_reason: "refusal"`, with `stop_details.category`). Neither triggers a blind repair retry. `truncated` retries once with a larger cap, and `refused` fails fast to the existing friendly error.
- Switch to streaming (`client.messages.stream(...).finalMessage()`) so a larger `max_tokens` can't hit HTTP timeouts. Raise `MAX_OUTPUT_TOKENS` to about 32K, sized for thinking plus a 20-component model.
- Run this phase on **Sonnet 5 with `thinking: {type: "disabled"}`**. It should behave exactly like today, so any eval difference is down to the transport change alone.
- Keep `toolSchema.test.ts`. The grammar limits (no `minItems` > 1, hoisted reused objects, the compiled-size limit that motivated the extended-components split) apply to structured outputs too.
- Update the fake client in `structuredCall.test.ts` and the other engine tests (about 41 references) to return `text` JSON instead of `tool_use`.

Rollback: revert one file and its tests.

**As built** (where it differs from the bullets above):
- Still non-streaming `messages.create`, with `MAX_OUTPUT_TOKENS` raised from 8192 to **16000**, the safe ceiling without streaming. Streaming and a larger cap move to Phase 2, where thinking tokens start counting against the cap. Staying on `create` also kept every test fake working unchanged.
- A cut-off answer **fails fast** instead of retrying with a larger cap, because a retry at the same cap would be cut off too. A refusal fails fast as well, with its category in the error.
- No new `outcome` values: the `ai_calls` check constraint allows only `ok/invalid/no-tool/error`, and a new value would need the SQL re-run in Supabase. A cut-off answer is recorded as `invalid` and a refusal or non-JSON reply as `no-tool`, each with an error message that says which.
- The tool's `description` is appended to the system prompt as a final `Output: …` line. Tests identify each step from that line (`tests/helpers/callName.ts`) now that requests carry no tool name. The build step's description lost its pre-pivot "capacity model" wording.
- Tests: 336 engine (+4: request shape, thinking off, refusal and cut-off fail fast), each new test mutation-checked. 355 web tests unchanged. Typecheck and lint clean.

### Phase 2: Move to Sonnet 5.5 and Haiku 5.5 with explicit effort per step

- `REASONING_MODEL` default `claude-sonnet-5-5`, `UTILITY_MODEL` default `claude-haiku-5-5`. The env-var overrides stay.
- Add `effort` to `StructuredCallOptions` and set it per step. Don't send `thinking`, so the models run adaptive thinking:

  | Step | Model | Starting effort | Why |
  |---|---|---|---|
  | `fromProse`, `extendedComponents` propose | Sonnet 5.5 | `medium` | Topology judgement |
  | `reworkModel` (base and extended revise) | Sonnet 5.5 | `medium` | Most retries happen here. Thinking should cut them |
  | `identifyFailures` | Sonnet 5.5 | `medium`, try `high` | The product's core value. This is where we hoped to get Opus-like depth |
  | `chatWithProject` route | Haiku 5.5 | `low` | Classification plus a short reply |
  | `workloadParameters`, `explainFix` | Haiku 5.5 | `low` | Mechanical |

- Turn on server-side refusal fallback for Sonnet 5.5 (`betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`, via `client.beta.messages`). Don't use it for Haiku 5.5, which doesn't support it. Architecture prompts will rarely be refused. This is a cheap safety net.
- Confirm no `temperature`, `top_p`, `top_k` or prefill is sent anywhere. Checked: none today.
- Pricing (`apps/web/lib/usage/pricing.ts`): add `claude-sonnet-5-5` and `claude-haiku-5-5`, make the cache multipliers per model (Sonnet 5.5 read = $0.10/MTok), and bump `PRICE_VERSION`. Add a `thinking`/effort column to `AiCallRecord` so the dashboard can tell thinking cost apart from answer cost.

Rollback: set `AI_REASONING_MODEL=claude-sonnet-5` and `AI_UTILITY_MODEL=claude-haiku-4-5-20251001`. The Phase 1 code path works on both.

**As built** (where it differs from the bullets above):
- **No streaming.** The SDK only demands streaming when no timeout is set, and the client sets one. The call timeout went from 90s to 150s and `MAX_OUTPUT_TOKENS` from 16000 to 32000. The slowest live call was 15.5s, so streaming isn't needed yet; revisit if calls ever approach the timeout.
- **Rollback is not quite as written.** Every request sends adaptive thinking and `effort`, which Haiku 4.5 rejects, so `AI_UTILITY_MODEL` can't go back to Haiku 4.5 by env var. Sonnet 5 accepts both, so the reasoning rollback works. The full rollback is reverting the Phase 2 commit.
- **Fallback:** sent only to `claude-sonnet-5-5`, as an extra body field plus a beta header, because this SDK version's non-beta types lack `fallbacks`. The usage record takes `response.model`, so a fallback is priced at the model that answered.
- **Effort:** coverage check `low` (it's extraction), as are chat route, workload and explain-fix. Everything else uses the `medium` default. `effort` is on `AiCallRecord` but has no `ai_calls` column yet. The eval now prints per-step calls, time and output tokens.
- **Findings at `high`:** fewer findings, a retry on both samples, 2–3x the cost of `medium`. Not adopted (`docs/context/findings-and-chat.md`).
- Tests: 340 engine (+4) and 357 web (+2), each new test mutation-checked.

### Phase 3: Prompt audit for the new models

Prompts were tuned against Sonnet 5 with no thinking. Run the `prompt-audit` pass over `prompt.ts`, `reworkModel.ts`, `identifyFailures.ts`, `extendedComponents.ts` and `chatWithProject.ts`:

- **Keep** every rule and invariant (AI judges, code validates; provenance honesty; minimal start; DAG; size limits).
- **Trim** "Found live: …" stories inside prompt text (for example `chatWithProject.ts:136`). Keep the rule and move the story to the code comment or `docs/context/`. The model needs the rule, not how we found it.
- **Remove** any workaround that thinking now covers, only where the eval shows no regression.
- Drop the system-prompt line asking the model to reason in output fields only where that field isn't user-facing. Rationale fields stay, because the user reads them.

**As built (Phase 3):** 9 audit findings applied, plus one fix the live check called for.
- **Findings prompt:** defined `applies` as "you list at least one finding in that area", with an area whose only risk is excluded (an instance count, already reported) decided false. This was the cause of the findings retries.
- **Conflicting at-scale rules:** the older "not a finding yet" line was rewritten to match the newer bitesAt contract.
- **The extra fix:** the first live run showed the model marking scale-independent risks (a config service with no fallback, assets with no rollback) as "larger-scale", so the code hid them at the launch tier. The bitesAt instruction now says the question is whether the failure depends on load.
- **Chat:** a part named by its role, when exactly one component plays that role, is that component; emphasis on the "no-change" bucket toned down; the history note moved to a code comment; the sentence cap made qualitative.
- **Explain-fix:** "computed risk" corrected.
- **Every prompt:** "Output only the structured …" lines removed (structured output enforces the shape), as were "same as always" and "as before". The build prompt lost "reason first, conclude second".
- **Not changed:** broad capital-letter emphasis, "think like an architect", and two overlapping edge-keeping passages that agree.
- **Tests:** 344 engine (+4), each new test mutation-checked.

### Phase 4: Caching and chat structure — closed, not done

Measured offline before starting: the chat prompt is about 2,800 tokens (about 1,500 of fixed instructions, 1,250 of model and state), about 3,200 per turn with history. Phase 2 moved chat to Haiku 5.5, so a turn costs about $0.0003 uncached, and perfect caching would save at most that: about 30 cents per 1,000 chat messages. The premise was also overstated. The model JSON changes only on Re-simulate or when something is queued, so between those events the system prompt is identical and its breakpoint already hits. The sliding 8-message history window moves the prefix every turn once a chat is long, so history can't stay cached anyway. Moving the model out of the system prompt would change a prompt just verified live, and the check would cost more than the change saves. Revisit only if chat moves to a much more expensive model or the history window changes.

Original proposal:

- Chat puts the whole model JSON inside the **system prompt** (`chatWithProject.ts:151`), so the cached prefix breaks on every turn and the history after it is never cached. Change it to static instructions in `system` (cached) and the current model, findings and queue as the latest user turn's context, or as a mid-conversation `role: "system"` message (supported by Sonnet 5.5 and Haiku 5.5).
- Remove the tool cache breakpoint that Phase 1 makes pointless. Keep the system breakpoint: repair retries and chat turns inside 5 minutes still hit it, and the 512-token minimum on the new models means short prompts cache now too.

## Verification

1. Offline: `pnpm test` in both packages, `tsc`, lint. All must pass after every phase.
2. Live, **only with your go-ahead**, priced from `eval-live.ts`'s ~$0.15 per scenario:
   - Phase 1 (Sonnet 5, thinking off): `EVAL_SET=small`, plus one live call per schema to confirm the API accepts each one as an output format. About **$0.60**.
   - Phase 2: `EVAL_SET=all` once at the chosen efforts, plus a findings-depth comparison on Apex Arena (Sonnet 5 vs Sonnet 5.5 at `medium` and at `high`). About **$1.50–2.50**.
   - Total about **$2–3**.
3. After each live phase, report a reliability score using the usual rubric: n, pass rate, retries and wasted spend, cost per completed flow vs today's baseline (build+findings $0.12, Re-simulate share), confidence, and what is still unverified.

## Expected outcome (to be confirmed by the evals, not promised)

- Findings and rework quality: the model reasons before answering for the first time. That is the depth gain we hoped scaffolding would bring.
- Retries: thinking plus truncation detection should cut the "48% of Re-simulate spend wasted on failed attempts" figure.
- Cost: utility calls about 10x cheaper. Reasoning calls pay for thinking tokens at `medium`, partly offset by fewer retries. The net figure is measured in Phase 2, not assumed.

## Risks

- **Thinking-token cost on rework.** Output tokens are already ~60% of a Re-simulate's cost. If `medium` costs too much, drop rework to `low` and compare.
- **Structured-output schema acceptance.** Same grammar compiler as strict tools, but each schema gets one live check in Phase 1.
- **Haiku 5.5 tokenizer** counts about 30% more tokens. That is irrelevant at its price, but cost-dashboard history isn't comparable across the switch.
- **SDK** `@anthropic-ai/sdk@0.126.0` already types `output_config.format`, `effort` and `refusal`, so no SDK upgrade is required. Upgrading it is a separate decision. The newest releases move the API version to `2026-10-21`.
