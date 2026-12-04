import OpenAI from 'openai';

export interface RetryOptions {
  /** Total number of attempts, the first one included (1 = no retry). */
  maxAttempts: number;
  /** Delay before the first retry; doubles on each following retry. Default 500 ms. */
  baseDelayMs?: number;
  /**
   * Upper bound for any single backoff wait. A Retry-After above this bound is not honored by
   * retrying early: the error is thrown instead. Default 8000 ms.
   */
  maxDelayMs?: number;
  /** Decides whether a failure is worth another attempt. Default: {@link isRetryable}. */
  shouldRetry?: (error: unknown) => boolean;
  /** Notified before each wait. The library never logs by itself. */
  onRetry?: (info: RetryInfo) => void;
  /** Injectable for tests (no real waiting). */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable random source in [0, 1) for the jitter. */
  random?: () => number;
}

export interface RetryInfo {
  /** The attempt that just failed (1-based). */
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: unknown;
}

const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 8000;

/** True when the provider says the quota is exhausted: waiting does not help, so it is permanent. */
export function isQuotaExhausted(error: unknown): boolean {
  return error instanceof OpenAI.APIError && error.status === 429 && error.code === 'insufficient_quota';
}

/** Transient failures: connection/timeout, 408, 409, 429 (rate limit only) and 5xx. Everything else is permanent. */
export function isRetryable(error: unknown): boolean {
  if (error instanceof OpenAI.APIUserAbortError) return false;
  if (error instanceof OpenAI.APIConnectionError) return true; // includes APIConnectionTimeoutError
  if (!(error instanceof OpenAI.APIError)) return false;
  if (isQuotaExhausted(error)) return false;
  const status = error.status ?? 0;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** Delay requested by the server (`retry-after-ms`, then `retry-after` in seconds or HTTP date), if any. */
export function retryAfterMs(error: unknown, now: number = Date.now()): number | undefined {
  const headers = error instanceof OpenAI.APIError ? error.headers : undefined;
  if (!headers || typeof headers.get !== 'function') return undefined;

  const ms = Number(headers.get('retry-after-ms'));
  if (headers.get('retry-after-ms') !== null && Number.isFinite(ms) && ms >= 0) return ms;

  const value = headers.get('retry-after');
  if (value === null) return undefined;
  const seconds = Number(value);
  if (value.trim() !== '' && Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Runs `fn` up to `maxAttempts` times in total. This is the only retry layer of the application
 * (the SDK is created with maxRetries: 0). Backoff is exponential with jitter; a server-provided
 * Retry-After wins over the computed delay. If the server asks for more than `maxDelayMs`, retrying
 * sooner would only hit the limit again, so the error is thrown without another attempt.
 */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
  const {
    maxAttempts,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    shouldRetry = isRetryable,
    onRetry,
    sleep = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
  } = options;

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts precisa ser um inteiro >= 1');
  }

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetry(error)) throw error;
      const requested = retryAfterMs(error);
      if (requested !== undefined && requested > maxDelayMs) throw error;
      const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      // "Equal jitter": half fixed, half random, so the wait stays within [exponential/2, exponential].
      const backoff = exponential / 2 + (exponential / 2) * random();
      const delayMs = requested ?? backoff;
      onRetry?.({ attempt, maxAttempts, delayMs, error });
      await sleep(delayMs);
    }
  }
}
