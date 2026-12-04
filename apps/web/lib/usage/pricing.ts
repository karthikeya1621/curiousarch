/**
 * USD cost of a call, from its token counts. The token counts are what's
 * stored as the source of truth — cost is derived from them at write time
 * and stamped with `PRICE_VERSION`, so when prices change a SQL backfill can
 * recompute old rows instead of trusting a number that was right once.
 *
 * Only models whose price is actually known are listed. A model with no
 * entry gets `null` cost rather than a guess: a wrong dollar figure that
 * looks authoritative is worse than an obviously missing one. Add or
 * override prices without a deploy via `AI_MODEL_PRICES`, a JSON object of
 * `{ "<model id>": { "inputPerMTok": <usd>, "outputPerMTok": <usd> } }`
 * (USD per million tokens), e.g. for the reasoning model
 * (`AI_REASONING_MODEL`, default `claude-sonnet-5-5`) — set it from
 * Anthropic's pricing page.
 */

export const PRICE_VERSION = "2026-12-04";

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /**
   * Cache-read price when it isn't the usual 0.1x of input — Sonnet 5.5
   * reads cache at $0.10/MTok, 0.05x its $2 input.
   */
  cacheReadPerMTok?: number;
}

const DEFAULT_PRICES: Record<string, ModelPrice> = {
  // The two tiers structuredCall.ts falls back to when AI_REASONING_MODEL /
  // AI_UTILITY_MODEL aren't set — which is every deployment unless someone
  // overrides them. Priced so a fresh setup shows real cost with no
  // AI_MODEL_PRICES at all; that var is then only for a price change or a
  // model swapped in via those two env vars.
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
  // Haiku 5.5's rate for prompts up to 100K tokens; longer prompts bill at
  // $0.50/$2.50. No engine prompt comes near 100K.
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5 },
  // The previous defaults: kept so rows recorded before the switch, and a
  // deployment still pinned to them by env var, keep a known price.
  "claude-sonnet-5": { inputPerMTok: 2, outputPerMTok: 10 },
  "claude-haiku-4-5-20251001": { inputPerMTok: 1, outputPerMTok: 5 },
};

// Prompt caching: writing a 5-minute ephemeral cache entry costs 1.25x the
// base input price, reading one costs 0.1x (structuredCall.ts marks the
// system prompt and tool as ephemeral breakpoints).
const CACHE_WRITE_MULTIPLIER = 1.25;
const CACHE_READ_MULTIPLIER = 0.1;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export function loadPrices(overrides: string | undefined = process.env.AI_MODEL_PRICES): Record<string, ModelPrice> {
  const prices = { ...DEFAULT_PRICES };
  if (!overrides) return prices;
  try {
    const parsed = JSON.parse(overrides) as Record<string, Partial<ModelPrice>>;
    for (const [model, price] of Object.entries(parsed)) {
      if (
        typeof price?.inputPerMTok === "number" &&
        typeof price?.outputPerMTok === "number" &&
        price.inputPerMTok >= 0 &&
        price.outputPerMTok >= 0
      ) {
        prices[model] = {
          inputPerMTok: price.inputPerMTok,
          outputPerMTok: price.outputPerMTok,
          ...(typeof price.cacheReadPerMTok === "number" && price.cacheReadPerMTok >= 0
            ? { cacheReadPerMTok: price.cacheReadPerMTok }
            : {}),
        };
      }
    }
  } catch {
    console.warn("[usage] AI_MODEL_PRICES is not valid JSON — ignoring it.");
  }
  return prices;
}

/**
 * `costUsd`: what the call cost. `cacheSavingsUsd`: what the cache reads
 * saved versus paying full input price for those tokens — the number that
 * says whether the prompt-caching setup is paying off. Both `null` when the
 * model's price is unknown or the call has no usage (a failed request).
 */
export function computeCost(
  model: string,
  usage: TokenUsage | undefined,
  prices: Record<string, ModelPrice>,
): { costUsd: number | null; cacheSavingsUsd: number | null } {
  const price = prices[model];
  if (!price || !usage) return { costUsd: null, cacheSavingsUsd: null };
  const perToken = {
    input: price.inputPerMTok / 1e6,
    output: price.outputPerMTok / 1e6,
    cacheRead: (price.cacheReadPerMTok ?? price.inputPerMTok * CACHE_READ_MULTIPLIER) / 1e6,
  };
  const costUsd =
    usage.inputTokens * perToken.input +
    usage.cacheCreationInputTokens * perToken.input * CACHE_WRITE_MULTIPLIER +
    usage.cacheReadInputTokens * perToken.cacheRead +
    usage.outputTokens * perToken.output;
  const cacheSavingsUsd = usage.cacheReadInputTokens * (perToken.input - perToken.cacheRead);
  return { costUsd, cacheSavingsUsd };
}
