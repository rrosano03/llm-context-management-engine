import OpenAI from 'openai';
import { BudgetRefusedError, type CallKind, CostLedger, GuardPolicyError, LedgerHaltedError, guardedFetch, withCallLabel } from '../../src/llm/costGuard';
import type { ChatCompletion, ChatOptions, LLMClient, OnDelta, SummaryResult } from '../../src/llm/LLMClient';
import type { ReasoningEffort } from '../../src/config';
import type { ChatMessage } from '../../src/types';
import { createPaidClient } from '../clients';

/**
 * Paid client of the M3 harness. Every HTTP request goes through the cost guard (guardedFetch: worst
 * case reserved in the persistent ledger BEFORE sending), one request per call (maxAttempts: 1, SDK
 * retries 0), never streaming, with max_completion_tokens on every request. Each call is labelled
 * (chat / probe / summary) with a unique, non-sensitive label so ledger rows can be joined to results.
 */

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PaidClientParams {
  apiKey: string;
  model: string;
  stage: string;
  ledger: CostLedger;
  /** undefined = parameter omitted (provider default). */
  reasoningEffort?: ReasoningEffort;
  maxCompletionTokens: { chat: number; probe: number; summary: number };
  timeoutMs: number;
  /** Inner fetch under the guard (tests: fake). Default: global fetch. */
  fetchImpl?: FetchLike;
  /** Tests only (e.g. https://fake.invalid/v1). */
  baseURL?: string;
}

const GUARD_ERRORS = [BudgetRefusedError, LedgerHaltedError, GuardPolicyError] as const;

/** The cost guard's refusal anywhere in the cause chain (the SDK wraps fetch errors in APIConnectionError). */
export function findGuardError(error: unknown): Error | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current; depth++) {
    if (GUARD_ERRORS.some((E) => current instanceof E)) return current as Error;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** HTTP status of a provider error anywhere in the cause chain, if any. */
export function httpStatusOf(error: unknown): number | null {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current; depth++) {
    if (current instanceof OpenAI.APIError && typeof current.status === 'number') return current.status;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** 429 insufficient_quota anywhere in the chain (retrying cannot help). */
export function isQuotaError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current; depth++) {
    if (current instanceof OpenAI.APIError && current.status === 429 && /insufficient_quota/.test(`${current.code ?? ''} ${current.message}`)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export class LabeledPaidClient implements LLMClient {
  readonly offline = false;
  readonly name: string;
  /** First refusal of the cost guard; after it, every call is refused locally (the run must stop). */
  guardError: Error | null = null;
  private scope = 'init';
  private phase: 'chat' | 'probe' = 'chat';

  constructor(
    private readonly chatClient: LLMClient,
    private readonly probeClient: LLMClient,
    private readonly summaryClient: LLMClient,
    private readonly prefix: string,
    model: string,
  ) {
    this.name = `openai:${model}`;
  }

  /** Scope of the next calls (e.g. "t12" for turn 12, "p-city" for a probe). */
  setScope(scope: string, phase: 'chat' | 'probe'): void {
    this.scope = scope;
    this.phase = phase;
  }

  labelFor(kind: CallKind, scope = this.scope): string {
    return `${this.prefix}/${scope}/${kind}`;
  }

  private async track<T>(kind: CallKind, fn: () => Promise<T>): Promise<T> {
    if (this.guardError) throw this.guardError;
    try {
      return await withCallLabel({ kind, label: this.labelFor(kind) }, fn);
    } catch (error) {
      const guard = findGuardError(error);
      if (guard) this.guardError = guard;
      throw error;
    }
  }

  // onDelta is ignored on purpose: paid runs never stream (the guard would refuse it anyway).
  chat(messages: ChatMessage[], _onDelta?: OnDelta, options?: ChatOptions): Promise<ChatCompletion> {
    const client = this.phase === 'probe' ? this.probeClient : this.chatClient;
    return this.track(this.phase, () => client.chat(messages, undefined, options));
  }

  summarize(previousSummary: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult> {
    return this.track('summary', () => this.summaryClient.summarize(previousSummary, messages, maxTokens));
  }
}

/** Builds the labelled paid client: three OpenAIClients (chat, probe, summary caps) sharing one guarded fetch. */
export function createLabeledPaidClient(params: PaidClientParams, prefix: string): LabeledPaidClient {
  const fetch = guardedFetch(params.ledger, params.stage, params.fetchImpl ?? globalThis.fetch);
  const clientOptions = { fetch, ...(params.baseURL ? { baseURL: params.baseURL } : {}) };
  const make = (maxOutputTokens: number) =>
    createPaidClient(
      {
        apiKey: params.apiKey,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        timeoutMs: params.timeoutMs,
        maxOutputTokens,
      },
      clientOptions,
    );
  const { chat, probe, summary } = params.maxCompletionTokens;
  return new LabeledPaidClient(make(chat), make(probe), make(summary), prefix, params.model);
}
