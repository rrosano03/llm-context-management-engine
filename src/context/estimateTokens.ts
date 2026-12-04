import type { ChatMessage } from '../types';

export const CHARS_PER_TOKEN = 3;
export const MESSAGE_OVERHEAD_TOKENS = 4;

export function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateMessageTokens(message: ChatMessage): number {
  return estimateTokens(message.content) + MESSAGE_OVERHEAD_TOKENS;
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((total, m) => total + estimateMessageTokens(m), 0);
}
