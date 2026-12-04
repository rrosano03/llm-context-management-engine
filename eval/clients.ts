import { estimateTokens } from '../src/context';
import type { ChatCompletion, LLMClient, OnDelta, SummaryResult } from '../src/llm/LLMClient';
import { MockLLMClient } from '../src/llm/MockLLMClient';
import { OpenAIClient, type OpenAIClientOptions } from '../src/llm/OpenAIClient';
import type { ChatMessage } from '../src/types';

/**
 * LLM clients used by the evaluation. These are the MECHANISM under evaluation; the evaluator
 * (eval/scoring.ts) does not import this file.
 *
 * The chat side of every offline client is a neutral stub that answers a fixed "Ok.": chat replies
 * never carry facts, so nothing the offline chat says can be mistaken for memory.
 */
export const NEUTRAL_REPLY = 'Ok.';

export const SUMMARIZERS = ['mock-regex', 'extractive-verbatim'] as const;
export type SummarizerId = (typeof SUMMARIZERS)[number];

abstract class NeutralChatClient implements LLMClient {
  abstract readonly name: string;
  readonly offline = true;

  async chat(_messages: ChatMessage[], onDelta?: OnDelta): Promise<ChatCompletion> {
    onDelta?.(NEUTRAL_REPLY);
    return { content: NEUTRAL_REPLY };
  }

  abstract summarize(previousSummary: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult>;
}

/**
 * Weak baseline: delegates summarization to the offline mock (fixed-phrasing regular expressions
 * plus short previews of the last messages). Shows how much the old result depended on phrasing.
 */
export class MockRegexSummarizerClient extends NeutralChatClient {
  readonly name = 'eval:mock-regex';
  private readonly inner = new MockLLMClient();

  summarize(previousSummary: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult> {
    return this.inner.summarize(previousSummary, messages, maxTokens);
  }
}

/**
 * Not an LLM and not a real summarizer: previous summary + every new user message, verbatim.
 * It never rewrites or drops anything itself, so it measures the PIPELINE (cutoff, persistence,
 * memory block, clipping at SUMMARY_MAX_TOKENS, budget) under a purely extractive, non-LLM
 * summarizer. It is NOT an upper bound: a summarizer that condenses could keep more facts than
 * this one inside the same SUMMARY_MAX_TOKENS clip, and one that drops or distorts could keep fewer.
 */
export class ExtractiveVerbatimClient extends NeutralChatClient {
  readonly name = 'eval:extractive-verbatim';

  async summarize(previousSummary: string | null, messages: ChatMessage[]): Promise<SummaryResult> {
    const lines = [
      ...(previousSummary?.trim() ? [previousSummary.trim()] : []),
      ...messages.filter((m) => m.role === 'user').map((m) => `- ${m.content.replace(/\s+/g, ' ').trim()}`),
    ];
    return { summary: lines.join('\n') };
  }
}

export function createSummarizerClient(id: SummarizerId): LLMClient {
  return id === 'mock-regex' ? new MockRegexSummarizerClient() : new ExtractiveVerbatimClient();
}

/**
 * Planning stand-in for a real model (no network): chat replies and summaries have an assumed
 * size, so the offline run reproduces the call count and the estimated token volume of a real run.
 */
export class PlanningClient implements LLMClient {
  readonly name = 'eval:planning';
  readonly offline = true;

  constructor(private readonly replyTokens: number) {}

  async chat(): Promise<ChatCompletion> {
    return { content: sizedText('Resposta simulada para planejamento.', this.replyTokens) };
  }

  async summarize(_previous: string | null, _messages: ChatMessage[], maxTokens: number): Promise<SummaryResult> {
    return { summary: sizedText('Resumo simulado para planejamento.', maxTokens) };
  }
}

function sizedText(seed: string, tokens: number): string {
  const words: string[] = [];
  while (estimateTokens(words.join(' ')) < tokens) words.push(seed);
  return words.join(' ');
}

export interface PaidClientSettings {
  apiKey: string;
  model: string;
  reasoningEffort?: OpenAIClientOptions['reasoningEffort'];
  timeoutMs?: number;
  /** Cap sent as max_completion_tokens on every request (includes reasoning tokens). */
  maxOutputTokens: number;
}

/**
 * The paid client of the evaluation: ONE request per call (maxAttempts: 1, so the retry layer never
 * multiplies calls behind the cost guard's back) and a hard cap on the output of each request.
 * `clientOptions.fetch` is where the cost guard (guardedFetch) is plugged in; tests pass a fake.
 */
export function createPaidClient(settings: PaidClientSettings, clientOptions?: OpenAIClientOptions['clientOptions']): OpenAIClient {
  return new OpenAIClient({
    apiKey: settings.apiKey,
    model: settings.model,
    reasoningEffort: settings.reasoningEffort,
    timeoutMs: settings.timeoutMs,
    maxOutputTokens: settings.maxOutputTokens,
    maxAttempts: 1,
    ...(clientOptions ? { clientOptions } : {}),
  });
}
