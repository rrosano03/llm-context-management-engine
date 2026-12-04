import type { TurnResult } from '../src/chat/ChatService';

/**
 * One assistant line for a transcript. A reply the core rejected (output policy, truncated by the
 * provider) was not persisted and must never be printed as a valid answer.
 */
export function formatAssistantReply(
  result: Pick<TurnResult, 'reply' | 'outputValid' | 'outputErrors'>,
  size: number,
): { text: string; md: string } {
  const flat = result.reply.replace(/\s+/g, ' ').trim();
  const clipped = flat.length > size ? `${flat.slice(0, size - 3)}...` : flat;
  if (result.outputValid) return { text: `assistente › ${clipped}`, md: `**assistente ›** ${clipped}  ` };
  const reason = result.outputErrors.join('; ') || 'resposta incompleta ou inválida';
  const label = `assistente (RESPOSTA REJEITADA, não salva: ${reason}) ›`;
  return { text: `${label} ${clipped}`, md: `**${label}** ${clipped}  ` };
}
