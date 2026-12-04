# Cost and usage

> Part of the project context; the index is [`CONTEXT.md`](../../CONTEXT.md). What the usage dashboard showed about where money goes, and the levers chosen because of it. Read before changing prompts for cost or output length.

Each section below is one decision: the heading is the decision, the text is the reason and the evidence. A decision marked ~~struck through~~ or "superseded" is kept on purpose, so the reasoning is not lost.

## Cost work is driven by the usage dashboard's numbers, not guesses

With ~$0.81 of real usage logged: 54% of all spend was Re-simulate, and 48% of THAT was failed attempts (every retry was in Re-simulate; builds, findings and chat never retried). After the base-view / extended-edges fixes the first live Re-simulate needed zero retries — one sample, worth re-checking. A clean Re-simulate's floor is output tokens (~60% of its cost: the rework re-writes the whole model, mostly per-trait rationale prose), so the rework/build/extended prompts now ask for one short rationale of roughly 8 to 15 words — kept above the validator's 10-character minimum so brevity can't itself cause a retry; measure the effect in the dashboard's "Avg out tok" per step. Prompt caching is not a lever here (Re-simulates are further apart than the 5-minute cache, so it costs ~0.2 cents/call in write premium for almost no reads). The dashboard now shows the retry bill directly: a "Wasted on failed attempts" KPI, a per-day chart with the wasted share inside each bar, and a Wasted column per step (needs `db/ai-usage.sql` re-run; the page degrades to "—" until then).


## The new models' prices are in the pricing table, including Sonnet 5.5's cheaper cache reads

`apps/web/lib/usage/pricing.ts` (PRICE_VERSION 2026-12-04) prices `claude-sonnet-5-5` at $2/$10 with cache reads at $0.10 (0.05x input, not the usual 0.1x, via a per-model `cacheReadPerMTok`) and `claude-haiku-5-5` at $0.10/$0.50 (its rate for prompts up to 100K tokens; engine prompts are far below that). The old defaults stay priced for earlier rows. Thinking tokens bill as output and are inside `output_tokens`. Measured per small eval scenario: about $0.03 on the new models, against $0.05–0.08 before.


## Chat prompt caching is not a lever on Haiku 5.5 (PLAN-7 phase 4 closed)

Measured offline: a chat turn sends about 3,200 input tokens (system prompt about 2,800: 1,500 of fixed instructions, 1,250 of model and state), about $0.0003 on Haiku 5.5. Perfect caching would save at most about 30 cents per 1,000 chat messages. The system prompt is already identical between Re-simulates and queued changes, so its breakpoint already hits, and the sliding 8-message history window moves the prefix every turn once a chat is long. Restructuring the prompt to cache more would cost more to verify live than it saves. Revisit only if chat moves to a much more expensive model or the history window changes.
