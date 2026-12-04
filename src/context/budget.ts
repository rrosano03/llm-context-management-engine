import type { ChatMessage } from '../types';
import { estimateMessageTokens, estimateMessagesTokens, estimateTokens } from './estimateTokens';
import { renderMemoryBlock, stitchContext, trustedSystemMessage } from './stitchContext';
import { alignToUserStart, clipToTokens } from './trimToTokenBudget';

/**
 * The mandatory part of a request (trusted system prompt + the current user message) does not fit
 * in the input budget. Nothing was sent. Recoverable: shorten the message or raise the budget.
 */
export class ContextBudgetError extends Error {
  constructor(
    readonly requiredTokens: number,
    readonly availableTokens: number,
  ) {
    super(
      `A mensagem atual não cabe no orçamento de contexto (necessário ~${requiredTokens} tokens estimados, ` +
        `disponível ${availableTokens}). Nada foi enviado ao modelo: encurte a mensagem ou aumente MAX_CONTEXT_TOKENS.`,
    );
    this.name = 'ContextBudgetError';
  }
}

export interface FitContextParams {
  systemPrompt: string;
  profile: string | null;
  summary: string | null;
  /** Previous messages, oldest first. Never includes the current message. */
  history: readonly ChatMessage[];
  /** The current user message. Always sent whole, or the call fails with ContextBudgetError. */
  current: ChatMessage | null;
  /** Input budget in estimated tokens (window minus the response reserve). */
  budget: number;
  /** When false (strategy `full`), optional parts are never trimmed; the result may exceed the budget. */
  enforce?: boolean;
}

export interface FitContextResult {
  messages: ChatMessage[];
  estimatedTokens: number;
  withinBudget: boolean;
  /** History messages that were available but left out to respect the budget. They stay persisted. */
  droppedHistoryMessages: number;
  profileClipped: boolean;
  summaryClipped: boolean;
  /** Whether a (possibly clipped) summary is part of the request. */
  summaryIncluded: boolean;
  historyIncluded: number;
}

/** Longest beginning of `text` (cut by clipToTokens) that satisfies `fits`, or null if nothing fits. */
function clipUntilFits(text: string, fits: (candidate: string) => boolean): string | null {
  let lo = 1;
  let hi = estimateTokens(text);
  let best: string | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = clipToTokens(text, mid);
    if (candidate.trim() && fits(candidate)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function mandatoryTokens(systemPrompt: string, current: ChatMessage | null): number {
  return estimateMessagesTokens([trustedSystemMessage(systemPrompt), ...(current ? [current] : [])]);
}

/**
 * Builds the request under an input budget, by priority:
 *   1. trusted system prompt + current user message (mandatory, never truncated)
 *   2. memory block (profile, then summary), clipped from the end only if it alone does not fit
 *   3. most recent whole history messages, aligned to start on a user message
 * Token counts are local estimates (see estimateTokens), so the guarantee is "within the estimated budget".
 */
export function fitContextToBudget(params: FitContextParams): FitContextResult {
  const { systemPrompt, history, current, budget, enforce = true } = params;
  const tail = current ? [current] : [];
  const required = mandatoryTokens(systemPrompt, current);
  if (required > budget) throw new ContextBudgetError(required, budget);

  let profile = params.profile?.trim() || null;
  let summary = params.summary?.trim() || null;
  let profileClipped = false;
  let summaryClipped = false;

  const memoryCost = (p: string | null, s: string | null) => {
    const block = renderMemoryBlock(p, s);
    return block ? estimateMessageTokens({ role: 'user', content: block }) : 0;
  };

  let remaining = budget - required;
  if (enforce && summary && memoryCost(profile, summary) > remaining) {
    // The summary is clipped first: it is regenerated on the next compression anyway.
    summary = clipUntilFits(summary, (s) => memoryCost(profile, s) <= remaining);
    summaryClipped = true;
  }
  if (enforce && profile && memoryCost(profile, summary) > remaining) {
    profile = clipUntilFits(profile, (p) => memoryCost(p, summary) <= remaining);
    profileClipped = true;
  }

  remaining -= memoryCost(profile, summary);

  let kept: ChatMessage[];
  if (enforce) {
    const selected: ChatMessage[] = [];
    let used = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const cost = estimateMessageTokens(history[i]);
      if (used + cost > remaining) break;
      selected.unshift(history[i]);
      used += cost;
    }
    kept = alignToUserStart(selected);
  } else {
    kept = [...history];
  }

  // Final assembly is the course's stitchContext: trusted system, memory block (data), then history.
  const messages = stitchContext({ systemPrompt, userProfile: profile, summary, recentMessages: [...kept, ...tail] });
  const estimatedTokens = estimateMessagesTokens(messages);
  return {
    messages,
    estimatedTokens,
    withinBudget: estimatedTokens <= budget,
    droppedHistoryMessages: history.length - kept.length,
    profileClipped,
    summaryClipped,
    summaryIncluded: !!summary,
    historyIncluded: kept.length,
  };
}
