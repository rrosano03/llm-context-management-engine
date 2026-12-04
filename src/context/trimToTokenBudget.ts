import type { ChatMessage } from '../types';
import { CHARS_PER_TOKEN, MESSAGE_OVERHEAD_TOKENS, estimateMessageTokens, estimateTokens } from './estimateTokens';

export const TRUNCATION_MARKER = '[...trecho inicial removido por limite de tokens...] ';

/** Keeps the END of the text within maxTokens (estimated). Never exceeds the budget, even when it is tiny. */
export function truncateToTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_MARKER.length) return text.slice(text.length - maxChars);
  return TRUNCATION_MARKER + text.slice(text.length - (maxChars - TRUNCATION_MARKER.length));
}

/** Keeps the BEGINNING of the text within maxTokens (estimated), preferring a line break as the cut point. */
export function clipToTokens(text: string, maxTokens: number): string {
  const maxChars = Math.max(0, maxTokens * CHARS_PER_TOKEN);
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, Math.max(0, maxChars - 3));
  const lastBreak = cut.lastIndexOf('\n');
  const clipped = lastBreak > cut.length * 0.5 ? cut.slice(0, lastBreak).trimEnd() : `${cut.trimEnd()}...`;
  return estimateTokens(clipped) <= maxTokens ? clipped : clipped.slice(0, maxChars);
}

/** Drops leading assistant messages so a history window never starts with an answer whose question was cut. */
export function alignToUserStart<T extends ChatMessage>(messages: readonly T[]): T[] {
  const first = messages.findIndex((m) => m.role === 'user');
  return first === -1 ? [] : messages.slice(first);
}

/**
 * Keeps the most recent messages that fit in the budget (estimated tokens).
 * If even the newest message does not fit, it is truncated from the start (marked) so the result
 * never exceeds the budget. Generic utility; the chat pipeline uses fitContextToBudget instead,
 * which never truncates the current user message.
 */
export function trimToTokenBudget<T extends ChatMessage>(messages: readonly T[], budget: number): T[] {
  if (messages.length === 0 || budget <= MESSAGE_OVERHEAD_TOKENS) return [];

  const result: T[] = [];
  let used = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const cost = estimateMessageTokens(message);

    if (used + cost <= budget) {
      result.unshift(message);
      used += cost;
      continue;
    }

    if (result.length === 0) {
      const available = budget - MESSAGE_OVERHEAD_TOKENS;
      result.unshift({ ...message, content: truncateToTokens(message.content, available) });
    }
    break;
  }

  return result;
}
