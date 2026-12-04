/**
 * Standard-tier list prices used to CALCULATE (not to observe) the cost of provider-reported usage.
 * Source: https://developers.openai.com/api/docs/pricing — Standard table, short context
 * (≤ 272K input tokens), checked on 2026-12-03. A calculated cost is not the amount actually billed.
 *
 * Reasoning tokens: the source page does not state how they are billed. The provider reports them
 * inside completion_tokens, and they are charged here at the output price (conservative assumption).
 */
export interface ModelPricing {
  /** USD per 1M input tokens (uncached). */
  input: number;
  /** USD per 1M cached input tokens. */
  cachedInput: number;
  /** USD per 1M output tokens (reasoning included). */
  output: number;
  /** Above this many input tokens the long-context price applies; requests above it are refused. */
  maxShortContextInputTokens: number;
}

export const PRICING_SOURCE = 'https://developers.openai.com/api/docs/pricing (Standard, short context, checked 2026-12-03)';

export const PRICING: Readonly<Record<string, ModelPricing>> = Object.freeze({
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5, maxShortContextInputTokens: 272_000 },
  'gpt-6.1-terra': { input: 1.0, cachedInput: 0.05, output: 5.0, maxShortContextInputTokens: 272_000 },
});

export interface BilledUsage {
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
}

export function pricingFor(model: string): ModelPricing | undefined {
  return Object.hasOwn(PRICING, model) ? PRICING[model] : undefined;
}

const PER_MILLION = 1_000_000;

/** Calculated cost of provider-reported usage. Cached tokens are a subset of prompt tokens. */
export function calculateCostUsd(pricing: ModelPricing, usage: BilledUsage): number {
  const cached = Math.min(Math.max(0, usage.cachedPromptTokens), usage.promptTokens);
  const uncached = usage.promptTokens - cached;
  return (uncached * pricing.input + cached * pricing.cachedInput + usage.completionTokens * pricing.output) / PER_MILLION;
}

/** Worst-case cost of a request: every input token uncached and the full output cap used. */
export function worstCaseCostUsd(pricing: ModelPricing, inputTokens: number, outputTokens: number): number {
  return (inputTokens * pricing.input + outputTokens * pricing.output) / PER_MILLION;
}
