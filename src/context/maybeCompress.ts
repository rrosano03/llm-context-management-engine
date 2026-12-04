import type { ChatMessage } from '../types';
import { estimateMessageTokens, estimateMessagesTokens, estimateTokens } from './estimateTokens';

export type Summarizer = (previousSummary: string | null, messages: ChatMessage[]) => Promise<string>;

export const MIN_RECENT_MESSAGES = 2;

/** The summarizer returned nothing usable. The cutoff must not move, or old messages would vanish from memory. */
export class EmptySummaryError extends Error {
  constructor() {
    super('O resumidor devolveu um resumo vazio; a compressão foi cancelada e nada foi descartado.');
    this.name = 'EmptySummaryError';
  }
}

export interface CompressionPlanParams {
  summary: string | null;
  messages: readonly ChatMessage[];
  /** High-water mark: compress when summary + messages exceed it. */
  thresholdTokens: number;
  /** Maximum number of recent messages kept verbatim. */
  keepRecent: number;
  /** Token allowance for recent messages after compression (low-water mark minus the summary allowance). */
  keepRecentTokens?: number;
  /** Upper bound for the messages sent to the summarizer in one call, so that call also fits the window. */
  maxBatchTokens?: number;
  force?: boolean;
}

export interface CompressionPlan {
  shouldCompress: boolean;
  tokensBefore: number;
  /** Index where kept messages start: messages[0, cut) are summarized in this round. */
  cut: number;
}

export interface MaybeCompressParams<T extends ChatMessage> extends CompressionPlanParams {
  messages: readonly T[];
  summarize: Summarizer;
}

export interface MaybeCompressResult<T extends ChatMessage> {
  compressed: boolean;
  summary: string | null;
  recent: T[];
  compressedMessages: T[];
  tokensBefore: number;
  tokensAfter: number;
}

export function contextTokens(summary: string | null, messages: readonly ChatMessage[]): number {
  return estimateTokens(summary) + estimateMessagesTokens(messages);
}

export function recentCount(messages: readonly ChatMessage[], keepRecent: number, keepRecentTokens?: number): number {
  let count = 0;
  let tokens = 0;

  for (let i = messages.length - 1; i >= 0 && count < keepRecent; i--) {
    const cost = estimateMessageTokens(messages[i]);
    if (keepRecentTokens !== undefined && count >= MIN_RECENT_MESSAGES && tokens + cost > keepRecentTokens) break;
    tokens += cost;
    count++;
  }

  const splitsPair = count < messages.length && count > MIN_RECENT_MESSAGES && count % 2 === 1;
  return splitsPair ? count - 1 : count;
}

/** Pure decision, no LLM call: used both by maybeCompress and by dry-run previews. */
export function planCompression(params: CompressionPlanParams): CompressionPlan {
  const { summary, messages, thresholdTokens, keepRecent, keepRecentTokens, maxBatchTokens, force = false } = params;
  const tokensBefore = contextTokens(summary, messages);
  const keep = recentCount(messages, keepRecent, keepRecentTokens);
  let cut = messages.length - keep;

  if (maxBatchTokens !== undefined && cut > 0) {
    // Summarize at most maxBatchTokens per call (oldest first). The rest stays active and is
    // handled by the next compression. Always take at least one message to guarantee progress.
    let used = 0;
    let limit = 0;
    while (limit < cut && (limit === 0 || used + estimateMessageTokens(messages[limit]) <= maxBatchTokens)) {
      used += estimateMessageTokens(messages[limit]);
      limit++;
    }
    // End the batch on a pair boundary (next kept message is a user message) when possible.
    let aligned = limit;
    while (aligned > 1 && aligned < messages.length && messages[aligned].role !== 'user') aligned--;
    cut = Math.min(cut, aligned > 0 ? aligned : limit);
  }

  const hasOldMessages = cut > 0;
  const overThreshold = tokensBefore > thresholdTokens;
  return { shouldCompress: hasOldMessages && (overThreshold || force), tokensBefore, cut };
}

export async function maybeCompress<T extends ChatMessage>(
  params: MaybeCompressParams<T>,
): Promise<MaybeCompressResult<T>> {
  const { summary, messages, summarize } = params;
  const plan = planCompression(params);

  if (!plan.shouldCompress) {
    return {
      compressed: false,
      summary,
      recent: [...messages],
      compressedMessages: [],
      tokensBefore: plan.tokensBefore,
      tokensAfter: plan.tokensBefore,
    };
  }

  const old = messages.slice(0, plan.cut);
  const recent = messages.slice(plan.cut);
  const newSummary = (await summarize(summary, old.map(({ role, content }) => ({ role, content })))).trim();
  if (!newSummary) throw new EmptySummaryError();

  return {
    compressed: true,
    summary: newSummary,
    recent,
    compressedMessages: old,
    tokensBefore: plan.tokensBefore,
    tokensAfter: contextTokens(newSummary, recent),
  };
}
