import { existsSync } from 'node:fs';
import { z } from 'zod';
import { estimateMessagesTokens } from './context/estimateTokens';
import { buildSummaryPrompt } from './llm/summarizeHistory';
import { STRATEGIES, type Strategy } from './types';

for (const file of ['.env.local', '.env']) {
  if (existsSync(file)) process.loadEnvFile(file);
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
/**
 * Integer env var. Empty strings mean "not set" (the default or undefined applies). The default and
 * the optional marker must live INSIDE the preprocess step: outside it, an empty value would reach
 * z.coerce.number() and become NaN.
 */
const int = (min: number, fallback: number) => z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).default(fallback));
const optionalInt = (min: number) => z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).optional());

export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

const EnvSchema = z.object({
  LLM_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['auto', 'openai', 'mock']).default('auto')),
  OPENAI_API_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  OPENAI_MODEL: z.preprocess(emptyToUndefined, z.string().default('gpt-6-luna')),
  OPENAI_REASONING_EFFORT: z.preprocess(emptyToUndefined, z.enum(REASONING_EFFORTS).optional()),
  DB_PATH: z.preprocess(emptyToUndefined, z.string().default('./data/chatbot.db')),
  DEFAULT_STRATEGY: z.preprocess(emptyToUndefined, z.enum(STRATEGIES).default('summary')),
  MAX_CONTEXT_TOKENS: int(500, 4096),
  RESPONSE_RESERVE_TOKENS: int(0, 512),
  MAX_OUTPUT_TOKENS: optionalInt(16),
  COMPRESS_THRESHOLD_TOKENS: int(200, 2500),
  COMPRESS_TARGET_TOKENS: optionalInt(100),
  KEEP_RECENT_MESSAGES: int(2, 6),
  SLIDING_WINDOW_SIZE: int(2, 10),
  SUMMARY_MAX_TOKENS: int(50, 400),
  MAX_INPUT_CHARS: int(100, 2000),
  LLM_MAX_ATTEMPTS: int(1, 3),
  LLM_TIMEOUT_MS: int(1000, 60_000),
});

export interface AppConfig {
  provider: 'auto' | 'openai' | 'mock';
  openaiApiKey?: string;
  openaiModel: string;
  reasoningEffort?: ReasoningEffort;
  dbPath: string;
  defaultStrategy: Strategy;
  /** Total context window assumed for the model (input + output), in estimated tokens. */
  maxContextTokens: number;
  /** Part of the window kept free for the model's answer. Input budget = maxContextTokens - responseReserveTokens. */
  responseReserveTokens: number;
  /**
   * Optional hard cap sent to the provider (max_completion_tokens). Unset by default: for reasoning
   * models the cap also counts hidden reasoning tokens and can produce empty answers.
   */
  maxOutputTokens?: number;
  /** High-water mark: the summary strategy compresses when summary + active history exceed it. */
  compressThresholdTokens: number;
  /** Low-water mark: after compressing, summary + recent messages aim to stay at or below it (hysteresis). */
  compressTargetTokens: number;
  keepRecentMessages: number;
  /** Number of previous messages kept by the sliding strategy (aligned to whole user/assistant pairs). */
  slidingWindowSize: number;
  summaryMaxTokens: number;
  maxInputChars: number;
  /** Total attempts per LLM request (1 = no retry). Retries happen in one layer only (the app). */
  llmMaxAttempts: number;
  llmTimeoutMs: number;
}

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Configuração inválida:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

export function inputBudget(config: Pick<AppConfig, 'maxContextTokens' | 'responseReserveTokens'>): number {
  return config.maxContextTokens - config.responseReserveTokens;
}

/** Window left for the transcript in a summarization call when the previous summary is at its maximum. */
export function summarizationWindowFree(c: Pick<AppConfig, 'maxContextTokens' | 'summaryMaxTokens'>): number {
  const fullPreviousSummary = 'x'.repeat(c.summaryMaxTokens * 3);
  const fixed = estimateMessagesTokens(buildSummaryPrompt(fullPreviousSummary, [], c.summaryMaxTokens));
  return c.maxContextTokens - c.summaryMaxTokens - fixed;
}

/** Cross-field rules. Runs on the final config, after overrides, so tests and scripts cannot bypass it. */
export function validateConfig(c: AppConfig): AppConfig {
  const issues: string[] = [];
  if (c.responseReserveTokens >= c.maxContextTokens) {
    issues.push('RESPONSE_RESERVE_TOKENS precisa ser menor que MAX_CONTEXT_TOKENS');
  }
  if (c.compressThresholdTokens >= inputBudget(c)) {
    issues.push('COMPRESS_THRESHOLD_TOKENS precisa ser menor que MAX_CONTEXT_TOKENS - RESPONSE_RESERVE_TOKENS');
  }
  if (c.compressTargetTokens >= c.compressThresholdTokens) {
    issues.push('COMPRESS_TARGET_TOKENS precisa ser menor que COMPRESS_THRESHOLD_TOKENS');
  }
  if (c.maxOutputTokens !== undefined && c.maxOutputTokens > c.responseReserveTokens) {
    issues.push('MAX_OUTPUT_TOKENS não pode passar de RESPONSE_RESERVE_TOKENS');
  }
  if (c.summaryMaxTokens >= c.compressTargetTokens) {
    issues.push('SUMMARY_MAX_TOKENS precisa ser menor que COMPRESS_TARGET_TOKENS');
  }
  // The summarization call must fit in the window too: its fixed prompt plus a full previous summary,
  // the summary it writes, and at least one batch large enough to bring the context from the
  // threshold back to the target. Otherwise compression degenerates into tiny, oversized calls.
  const summaryWindowFree = summarizationWindowFree(c);
  if (summaryWindowFree < c.compressThresholdTokens - c.compressTargetTokens) {
    issues.push(
      `A janela não comporta a sumarização (livre ~${summaryWindowFree} tokens, necessário ` +
        `${c.compressThresholdTokens - c.compressTargetTokens}): aumente MAX_CONTEXT_TOKENS ou reduza SUMMARY_MAX_TOKENS/COMPRESS_THRESHOLD_TOKENS`,
    );
  }
  if (issues.length) throw new ConfigError(issues);
  return c;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<AppConfig> = {}): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`));
  }
  const e = parsed.data;
  const base: Omit<AppConfig, 'compressTargetTokens'> = {
    provider: e.LLM_PROVIDER,
    openaiApiKey: e.OPENAI_API_KEY,
    openaiModel: e.OPENAI_MODEL,
    reasoningEffort: e.OPENAI_REASONING_EFFORT,
    dbPath: e.DB_PATH,
    defaultStrategy: e.DEFAULT_STRATEGY,
    maxContextTokens: e.MAX_CONTEXT_TOKENS,
    responseReserveTokens: e.RESPONSE_RESERVE_TOKENS,
    maxOutputTokens: e.MAX_OUTPUT_TOKENS,
    compressThresholdTokens: e.COMPRESS_THRESHOLD_TOKENS,
    keepRecentMessages: e.KEEP_RECENT_MESSAGES,
    slidingWindowSize: e.SLIDING_WINDOW_SIZE,
    summaryMaxTokens: e.SUMMARY_MAX_TOKENS,
    maxInputChars: e.MAX_INPUT_CHARS,
    llmMaxAttempts: e.LLM_MAX_ATTEMPTS,
    llmTimeoutMs: e.LLM_TIMEOUT_MS,
  };
  const merged = { ...base, ...overrides };
  const compressTargetTokens =
    overrides.compressTargetTokens ?? e.COMPRESS_TARGET_TOKENS ?? Math.floor(merged.compressThresholdTokens / 2);
  return validateConfig({ ...merged, compressTargetTokens });
}

export const SYSTEM_PROMPT = [
  'Você é um assistente útil, direto e cordial. Responda em português do Brasil.',
  'Use o histórico e a memória da conversa para manter coerência com o que já foi dito.',
  'Se uma informação não estiver no contexto, diga que não sabe em vez de inventar.',
].join(' ');

export const BLOCKED_INPUT_TERMS = ['senha', 'pix', 'cpf', 'cnh', 'cartão de crédito'];

/**
 * Output policy: phrases of unsolicited prescriptive advice that the assistant should not give.
 * This is a simple keyword policy for demonstration. It does NOT detect hallucinations.
 */
export const OUTPUT_POLICY_PHRASES = ['eu acho que você deveria fazer', 'você deve fazer', 'o meu conselho para você é'];
