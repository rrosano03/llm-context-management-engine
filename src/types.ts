export type Role = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  role: Role;
  content: string;
}

export interface StoredMessage extends ChatMessage {
  id: number;
  sessionId: string;
  tokens: number;
  promptTokens: number | null;
  completionTokens: number | null;
  createdAt: string;
}

export const STRATEGIES = ['full', 'sliding', 'token', 'summary'] as const;
export type Strategy = (typeof STRATEGIES)[number];

export interface Session {
  id: string;
  title: string | null;
  profile: string | null;
  strategy: Strategy;
  summary: string | null;
  summarizedUntilId: number;
  createdAt: string;
  updatedAt: string;
}

/** Token counts reported by the LLM provider (never estimated locally). */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  /** Part of promptTokens served from the provider's prompt cache, when reported. */
  cachedPromptTokens?: number;
  /** Part of completionTokens used for hidden reasoning, when reported. */
  reasoningTokens?: number;
}

export const LLM_CALL_KINDS = ['chat', 'summary'] as const;
export type LLMCallKind = (typeof LLM_CALL_KINDS)[number];

/**
 * accepted    – response used (chat persisted / summary stored)
 * rejected    – response received but refused by validation (empty summary, output policy)
 * failed      – provider error, no usable response
 * interrupted – streaming started and broke midway (partial output was shown, nothing persisted)
 * discarded   – summary produced but not stored because another writer compressed the session first
 */
export const LLM_CALL_OUTCOMES = ['accepted', 'rejected', 'failed', 'interrupted', 'discarded'] as const;
export type LLMCallOutcome = (typeof LLM_CALL_OUTCOMES)[number];

/** Accounting for one LLM call: local estimates and provider-reported usage are kept separate. */
export interface CallAccounting {
  kind: LLMCallKind;
  outcome: LLMCallOutcome;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  providerUsage: TokenUsage | null;
  /** Wall-clock time of the provider call, when measured. */
  latencyMs?: number;
}
