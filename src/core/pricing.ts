/**
 * Token pricing arithmetic (spec section 15).
 *
 * Phase 1 covers only the direct question "what does this many tokens cost on
 * this model". Expected total cost to success — retry cost, escalation cost and
 * failure probabilities — is Phase 4 and deliberately absent here.
 */

import type { ModelPricing, ModelSpec } from './types/model.js';

const TOKENS_PER_PRICING_UNIT = 1_000_000;

/**
 * A token count to price.
 *
 * The three input quantities are **separate and additive**, as providers report
 * them. Until 2026-09-18 the cached figure was treated as a subset of
 * `inputTokens` and clamped to it, so a request reporting 10 ordinary input
 * tokens and 57,000 cache reads was priced as 10 tokens. That is the single
 * arithmetic error behind every undercounted cost this project published.
 */
export interface TokenUsageEstimate {
  /** Ordinary input tokens. Never a total, and never inclusive of the below. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Input tokens served from a provider-side cache. */
  readonly cacheReadTokens?: number;
  /** Input tokens written into a provider-side cache. */
  readonly cacheWriteTokens?: number;
}

/** An itemised cost, so that estimates can be explained rather than asserted. */
export interface CostBreakdown {
  /** Cost of ordinary input tokens. */
  readonly inputCost: number;
  /** Cost of input tokens read from a cache. */
  readonly cacheReadCost: number;
  /** Cost of input tokens written to a cache. */
  readonly cacheWriteCost: number;
  /** Cost of output tokens. */
  readonly outputCost: number;
  /** Sum of the above. */
  readonly totalCost: number;
  /** ISO 4217 currency code, copied from the pricing record. */
  readonly currency: string;
}

/**
 * Price a token usage estimate against a pricing record.
 *
 * Every quantity is billed in addition to the others. Cache reads use
 * `cachedInputPerMillion` and cache writes `cacheWritePerMillion`; where a rate
 * is not configured the full input rate applies, because RoutePilot does not
 * assume a discount it has not been told about. A cache write typically costs
 * *more* than ordinary input, so an absent write rate under-prices rather than
 * over-prices — stated in `route --explain` and in CONFIGURATION.md rather than
 * guessed at.
 *
 * @throws RangeError if any token count is negative or not finite.
 */
export function priceTokens(pricing: ModelPricing, usage: TokenUsageEstimate): CostBreakdown {
  const inputTokens = requireTokenCount(usage.inputTokens, 'inputTokens');
  const outputTokens = requireTokenCount(usage.outputTokens, 'outputTokens');
  const cacheReadTokens = requireTokenCount(usage.cacheReadTokens ?? 0, 'cacheReadTokens');
  const cacheWriteTokens = requireTokenCount(usage.cacheWriteTokens ?? 0, 'cacheWriteTokens');

  const readRate = pricing.cachedInputPerMillion ?? pricing.inputPerMillion;
  const writeRate = pricing.cacheWritePerMillion ?? pricing.inputPerMillion;

  const inputCost = (inputTokens / TOKENS_PER_PRICING_UNIT) * pricing.inputPerMillion;
  const cacheReadCost = (cacheReadTokens / TOKENS_PER_PRICING_UNIT) * readRate;
  const cacheWriteCost = (cacheWriteTokens / TOKENS_PER_PRICING_UNIT) * writeRate;
  const outputCost = (outputTokens / TOKENS_PER_PRICING_UNIT) * pricing.outputPerMillion;

  return {
    inputCost,
    cacheReadCost,
    cacheWriteCost,
    outputCost,
    totalCost: inputCost + cacheReadCost + cacheWriteCost + outputCost,
    currency: pricing.currency,
  };
}

/** Price a token usage estimate against a model. */
export function priceModelTokens(model: ModelSpec, usage: TokenUsageEstimate): CostBreakdown {
  return priceTokens(model.pricing, usage);
}

/**
 * Whether two pricing records can be compared directly.
 *
 * Comparing costs across currencies would silently produce nonsense, so
 * callers that rank models on price must check this first.
 */
export function isComparableCurrency(a: ModelPricing, b: ModelPricing): boolean {
  return a.currency === b.currency;
}

function requireTokenCount(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a finite, non-negative token count (received ${value})`);
  }
  return value;
}
