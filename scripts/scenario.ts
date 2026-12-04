import { fillerTurn } from '../eval/fixtures/filler';
import type { ChatCompletion } from '../src/llm/LLMClient';
import { MockLLMClient } from '../src/llm/MockLLMClient';
import type { ChatMessage } from '../src/types';

/**
 * Scripted conversation for the token benchmark and the offline demo (synthetic persona Alex Morgan).
 * It measures TOKENS and pipeline behaviour only. Memory is evaluated in eval/ with an independent
 * evaluator; nothing here is evidence of memory quality.
 */
export const FACT_TURNS = [
  'Oi! Meu nome é Alex Morgan e moro em Curitiba.',
  'Estou construindo um assistente de estudos com memória persistente.',
  'Eu prefiro respostas diretas, em tópicos curtos.',
];

export function scriptedTurns(total: number): string[] {
  const turns = [...FACT_TURNS];
  for (let i = 0; turns.length < total; i++) turns.push(fillerTurn(i));
  return turns;
}

/** Closing questions. In the benchmark they only count tokens; in the demo they illustrate the flow. */
export const CLOSING_QUESTIONS = ['Qual é o meu nome?', 'Onde eu moro?', 'O que você sabe sobre mim?'];

const ANSWER_BODY =
  'Em resumo: defina um limite claro, meça o consumo de tokens por turno, preserve o que é essencial e descarte ruído. ' +
  'Na prática, comece simples, valide com conversas reais e ajuste os parâmetros a partir das métricas. ';

/** Offline mock with long synthetic answers, so the history grows like a real conversation would. */
export class VerboseMockLLM extends MockLLMClient {
  override async chat(messages: ChatMessage[]): Promise<ChatCompletion> {
    const base = await super.chat(messages);
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    return CLOSING_QUESTIONS.includes(lastUser) ? base : { content: `${base.content} ${ANSWER_BODY.repeat(3)}`.trim() };
  }
}
