import OpenAI from 'openai';
import type { ReasoningEffort } from '../config';

import type { ChatMessage, TokenUsage } from '../types';
import {
  type ChatCompletion,
  type ChatOptions,
  type LLMClient,
  LLMError,
  type OnDelta,
  StreamInterruptedError,
  type SummaryResult,
} from './LLMClient';
import { buildSummaryPrompt } from './summarizeHistory';
import { isQuotaExhausted, isRetryable, type RetryOptions, retryAfterMs, withRetry } from './withRetry';

export interface OpenAIClientOptions {
  apiKey: string;
  model: string;
  reasoningEffort?: ReasoningEffort;
  /** Total attempts per request, first one included (1 = no retry). Default 3. */
  maxAttempts?: number;
  /** Optional cap sent as max_completion_tokens (unset by default; see AppConfig.maxOutputTokens). */
  maxOutputTokens?: number;
  /** Per-request timeout passed to the SDK (covers the wait for the response headers). Default 60000. */
  timeoutMs?: number;
  /**
   * Streaming only: abort the request when no chunk arrives for this long. The SDK timeout stops
   * counting once the headers are in, so without this a stalled stream would hang forever.
   * Default: timeoutMs.
   */
  idleTimeoutMs?: number;
  /** Called before each retry wait. Logging is the caller's decision. */
  onRetry?: RetryOptions['onRetry'];
  /** Test hooks for the retry layer (sleep/random/delays). */
  retry?: Pick<RetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'sleep' | 'random'>;
  /** Test hooks for the SDK client (fake fetch, invalid baseURL). */
  clientOptions?: Pick<ConstructorParameters<typeof OpenAI>[0] & object, 'fetch' | 'baseURL'>;
}

export class OpenAIClient implements LLMClient {
  readonly name: string;
  readonly offline = false;
  private readonly client: OpenAI;

  constructor(private readonly options: OpenAIClientOptions) {
    // maxRetries: 0 keeps a single retry layer (withRetry); otherwise attempts would multiply.
    this.client = new OpenAI({
      apiKey: options.apiKey,
      maxRetries: 0,
      timeout: options.timeoutMs ?? 60_000,
      ...options.clientOptions,
    });
    this.name = `openai:${options.model}`;
  }

  async chat(messages: ChatMessage[], onDelta?: OnDelta, options: ChatOptions = {}): Promise<ChatCompletion> {
    const { signal } = options;
    if (signal?.aborted) throw new LLMError(CANCELLED_MESSAGE);
    try {
      return onDelta ? await this.stream(messages, onDelta, signal) : await this.complete(messages, signal);
    } catch (error) {
      if (error instanceof StreamInterruptedError) throw error;
      if (signal?.aborted || error instanceof RequestCancelledError) throw new LLMError(CANCELLED_MESSAGE, error);
      throw new LLMError(describeOpenAIError(error), error);
    }
  }

  async summarize(previousSummary: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult> {
    const { content, usage, truncated } = await this.chat(buildSummaryPrompt(previousSummary, messages, maxTokens));
    // A summary cut off by the provider would silently lose facts; the core falls back instead.
    if (truncated) throw new LLMError('Resumo incompleto (cortado pelo provedor).');
    return { summary: content.trim(), usage };
  }

  private retryOptions(shouldRetry: RetryOptions['shouldRetry'] = isRetryable): RetryOptions {
    return {
      maxAttempts: this.options.maxAttempts ?? 3,
      onRetry: this.options.onRetry,
      shouldRetry,
      ...this.options.retry,
    };
  }

  private baseParams(messages: ChatMessage[]) {
    return {
      model: this.options.model,
      messages,
      ...(this.options.reasoningEffort ? { reasoning_effort: this.options.reasoningEffort } : {}),
      ...(this.options.maxOutputTokens ? { max_completion_tokens: this.options.maxOutputTokens } : {}),
    };
  }

  private async complete(messages: ChatMessage[], signal?: AbortSignal): Promise<ChatCompletion> {
    const params = this.baseParams(messages);
    const response = await withRetry(
      async () => {
        const guard = new AttemptGuard(this.idleTimeoutMs, signal);
        try {
          return await guard.race(this.client.chat.completions.create(params, { signal: guard.signal }));
        } catch (error) {
          throw guard.normalize(error);
        } finally {
          guard.dispose();
        }
      },
      this.retryOptions((error) => !signal?.aborted && isRetryable(error)),
    );
    const choice = response.choices[0];
    return {
      content: choice?.message?.content ?? '',
      usage: toUsage(response.usage),
      ...(isTruncatedFinish(choice?.finish_reason) ? { truncated: true } : {}),
    };
  }

  /**
   * Retries only while nothing was delivered to onDelta. Once a delta reached the user, a retry
   * would duplicate or contradict text already on screen, so the failure becomes a
   * StreamInterruptedError carrying the exact partial text. A stalled stream (no chunk within
   * idleTimeoutMs) is aborted and treated like any other transport failure. User cancellation is
   * never retried.
   */
  private async stream(messages: ChatMessage[], onDelta: OnDelta, signal?: AbortSignal): Promise<ChatCompletion> {
    const params = {
      ...this.baseParams(messages),
      stream: true as const,
      stream_options: { include_usage: true },
    };
    let delivered = '';

    // After the stream is open, transport failures surface as plain errors (not APIError); they are
    // transient too, as long as no delta was delivered.
    const retryBeforeFirstDelta = (error: unknown) =>
      delivered === '' &&
      !signal?.aborted &&
      !(error instanceof RequestCancelledError) &&
      (isRetryable(error) || isStreamTransportError(error));

    try {
      return await withRetry(async () => {
        const guard = new AttemptGuard(this.idleTimeoutMs, signal);
        let iterator: AsyncIterator<OpenAI.Chat.Completions.ChatCompletionChunk> | undefined;
        try {
          const stream = await guard.race(this.client.chat.completions.create(params, { signal: guard.signal }));
          iterator = stream[Symbol.asyncIterator]();
          let usage: TokenUsage | undefined;
          let finishReason: string | null | undefined;
          guard.touch();
          for (;;) {
            // The SDK ends the stream silently when the request is aborted, so the abort is raced explicitly.
            const next = await guard.race(iterator.next());
            if (next.done) break;
            guard.touch();
            const chunk = next.value;
            const choice = chunk.choices[0];
            const delta = choice?.delta?.content;
            if (delta) {
              delivered += delta;
              onDelta(delta);
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason;
            if (chunk.usage) usage = toUsage(chunk.usage);
          }
          guard.throwIfAborted();
          return {
            content: delivered,
            usage,
            // No finish_reason at all means the connection closed before the model finished.
            ...(isTruncatedFinish(finishReason) ? { truncated: true } : {}),
          };
        } catch (error) {
          if (guard.aborted) void Promise.resolve(iterator?.return?.()).catch(() => {});
          throw guard.normalize(error);
        } finally {
          guard.dispose();
        }
      }, this.retryOptions(retryBeforeFirstDelta));
    } catch (error) {
      if (delivered !== '') {
        const cancelled = signal?.aborted || error instanceof RequestCancelledError;
        throw new StreamInterruptedError(
          cancelled
            ? `Resposta cancelada após ${delivered.length} caracteres.`
            : `Resposta interrompida após ${delivered.length} caracteres: ${describeOpenAIError(error)}`,
          delivered,
          error,
        );
      }
      throw error;
    }
  }

  private get idleTimeoutMs(): number {
    return this.options.idleTimeoutMs ?? this.options.timeoutMs ?? 60_000;
  }
}

const CANCELLED_MESSAGE = 'Requisição cancelada.';

/** No finish_reason (undefined) or a cut-off one: the answer is incomplete. */
function isTruncatedFinish(reason: string | null | undefined): boolean {
  return reason === undefined || reason === null || reason === 'length' || reason === 'content_filter';
}

/** No chunk arrived within the idle window; the attempt was aborted. */
class StreamIdleTimeoutError extends Error {
  constructor(readonly idleMs: number) {
    super(`A OpenAI parou de enviar dados por ${idleMs} ms (timeout de inatividade).`);
    this.name = 'StreamIdleTimeoutError';
  }
}

/** The caller's AbortSignal fired. Never retried. */
class RequestCancelledError extends Error {
  constructor() {
    super(CANCELLED_MESSAGE);
    this.name = 'RequestCancelledError';
  }
}

/**
 * Per-attempt abort plumbing: one AbortController combining the user's signal with the idle timer.
 * `race` makes pending SDK promises reject as soon as the controller aborts, even if the
 * underlying body reader would not notice.
 */
class AttemptGuard {
  private readonly controller = new AbortController();
  private readonly abortedPromise: Promise<never>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly onUserAbort = () => this.controller.abort(new RequestCancelledError());

  constructor(
    private readonly idleMs: number,
    private readonly userSignal?: AbortSignal,
  ) {
    this.abortedPromise = new Promise<never>((_, reject) => {
      this.controller.signal.addEventListener('abort', () => reject(this.controller.signal.reason), { once: true });
    });
    this.abortedPromise.catch(() => {});
    if (userSignal?.aborted) this.onUserAbort();
    else userSignal?.addEventListener('abort', this.onUserAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }

  /** (Re)starts the idle timer; call after every chunk. */
  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.controller.abort(new StreamIdleTimeoutError(this.idleMs)), this.idleMs);
  }

  race<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {}); // the loser of the race must not become an unhandled rejection
    return Promise.race([promise, this.abortedPromise]);
  }

  throwIfAborted(): void {
    if (this.aborted) throw this.controller.signal.reason;
  }

  /** When our own abort caused the failure, report that cause instead of the SDK's generic abort error. */
  normalize(error: unknown): unknown {
    const reason = this.controller.signal.reason;
    if (this.aborted && (reason instanceof RequestCancelledError || reason instanceof StreamIdleTimeoutError)) return reason;
    return error;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.userSignal?.removeEventListener('abort', this.onUserAbort);
  }
}

type ApiUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
  completion_tokens_details?: { reasoning_tokens?: number } | null;
};

function toUsage(usage: ApiUsage | null | undefined): TokenUsage | undefined {
  if (!usage) return undefined;
  return {
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    ...(typeof usage.prompt_tokens_details?.cached_tokens === 'number' ? { cachedPromptTokens: usage.prompt_tokens_details.cached_tokens } : {}),
    ...(typeof usage.completion_tokens_details?.reasoning_tokens === 'number'
      ? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens }
      : {}),
  };
}

const TRANSPORT_CODE = /^(ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|UND_ERR_[A-Z_]+)$/;
const TRANSPORT_MESSAGE = /terminated|fetch failed|other side closed|premature close|network|socket/i;

/**
 * Real transport failures while reading an open stream: the idle timeout, errors carrying a network
 * code (also through `cause`, where undici puts it) and the TypeError undici throws for a broken
 * connection. Ordinary bugs (TypeError from our own code, RangeError, SyntaxError...) are not retried.
 */
function isStreamTransportError(error: unknown, depth = 0): boolean {
  if (error instanceof StreamIdleTimeoutError) return true;
  if (!(error instanceof Error) || error instanceof OpenAI.OpenAIError) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSPORT_CODE.test(code)) return true;
  if (error instanceof TypeError && TRANSPORT_MESSAGE.test(error.message)) return true;
  return depth < 3 && error.cause !== undefined && isStreamTransportError(error.cause, depth + 1);
}

const SECRET_PATTERN = /sk-[A-Za-z0-9_-]{8,}/g;

/** Friendly message for the CLI. Never includes the API key (known secrets are masked defensively). */
export function describeOpenAIError(error: unknown): string {
  const redact = (text: string) => text.replace(SECRET_PATTERN, 'sk-***');
  if (error instanceof RequestCancelledError || error instanceof OpenAI.APIUserAbortError) return CANCELLED_MESSAGE;
  if (error instanceof StreamIdleTimeoutError) return error.message;
  if (error instanceof OpenAI.APIError) {
    if (isQuotaExhausted(error)) {
      return 'Cota ou créditos da OpenAI esgotados (429 insufficient_quota). Adicione saldo ao projeto; tentar de novo não resolve.';
    }
    switch (error.status) {
      case 401:
        return 'Chave da OpenAI inválida (401). Confira OPENAI_API_KEY no .env.local.';
      case 403:
        return 'Acesso negado pela OpenAI (403). Verifique as permissões do projeto e da chave.';
      case 404:
        return 'Modelo não encontrado (404). Ajuste OPENAI_MODEL no .env.local.';
      case 429: {
        const waitMs = retryAfterMs(error);
        if (waitMs !== undefined) {
          return `Limite de requisições da OpenAI atingido (429). O servidor pediu para aguardar ${Math.ceil(waitMs / 1000)} s; tente de novo depois disso.`;
        }
        return 'Limite de requisições da OpenAI atingido (429), mesmo após novas tentativas. Aguarde um pouco e tente de novo.';
      }
      default:
        if (error instanceof OpenAI.APIConnectionTimeoutError) {
          return 'A OpenAI não respondeu a tempo (timeout), mesmo após novas tentativas.';
        }
        if (error instanceof OpenAI.APIConnectionError) {
          return 'Não foi possível conectar à OpenAI. Verifique a conexão de rede.';
        }
        return redact(`Erro da OpenAI (${error.status ?? 'sem status'}): ${error.message}`);
    }
  }
  if (error instanceof Error) return redact(`Falha ao chamar a OpenAI: ${error.message}`);
  return 'Falha desconhecida ao chamar a OpenAI.';
}
