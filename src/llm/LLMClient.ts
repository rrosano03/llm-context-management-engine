import type { ChatMessage, TokenUsage } from '../types';

export interface ChatCompletion {
  content: string;
  usage?: TokenUsage;
  /**
   * True when the provider stopped before finishing the answer (output limit reached, or a stream
   * that ended without a finish reason). A truncated answer is never accepted as a complete reply.
   */
  truncated?: boolean;
}

export interface ChatOptions {
  /** Cancels the request (e.g. Ctrl+C in the CLI). */
  signal?: AbortSignal;
}

/** Raw summarizer output. Size enforcement (clipping) happens in the core, so it is uniform and recorded. */
export interface SummaryResult {
  summary: string;
  usage?: TokenUsage;
}

export type OnDelta = (delta: string) => void;

export interface LLMClient {
  readonly name: string;
  readonly offline: boolean;
  chat(messages: ChatMessage[], onDelta?: OnDelta, options?: ChatOptions): Promise<ChatCompletion>;
  summarize(previousSummary: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult>;
}

export class LLMError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'LLMError';
  }
}

/**
 * Streaming broke after part of the answer was already delivered through onDelta.
 * The partial text is exposed so the caller can label it; it is never retried automatically
 * and never persisted.
 */
export class StreamInterruptedError extends LLMError {
  constructor(
    message: string,
    readonly partialContent: string,
    cause?: unknown,
  ) {
    super(message, cause);
    this.name = 'StreamInterruptedError';
  }
}
