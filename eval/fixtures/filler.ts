/**
 * Long technical turns with no personal facts. They grow the history so that compression runs
 * several times. Shared by the evaluation fixture and by the token benchmark scenario.
 */
export const FILLER_TOPICS = [
  'Como funciona a janela de contexto de um LLM e por que ela tem limite?',
  'Qual a diferença entre memória de curto prazo e de longo prazo em chatbots?',
  'Explique sliding window com um exemplo de atendimento ao cliente.',
  'Quais são os trade-offs de cortar mensagens antigas do histórico?',
  'Como estimar tokens sem chamar a API do provedor?',
  'Quando vale a pena resumir o histórico em vez de cortar?',
  'Como escrever um bom prompt de sumarização incremental?',
  'Que tipo de informação nunca pode se perder num resumo?',
  'Como o SQLite ajuda a persistir sessões de conversa?',
  'Que índices eu deveria criar na tabela de mensagens?',
  'Como validar entradas do usuário antes de mandar ao modelo?',
  'Como validar a saída do modelo antes de salvar no banco?',
  'Qual o impacto financeiro de mandar o histórico inteiro a cada chamada?',
  'Como medir se a compressão piorou a qualidade das respostas?',
  'Como lidar com uma mensagem única maior que o limite de tokens?',
  'Faz sentido guardar o histórico bruto mesmo depois de resumir?',
  'Como retomar uma sessão a partir do identificador?',
  'Que métricas eu mostraria num painel de uso de tokens?',
] as const;

const DETAIL =
  'Quero uma explicação prática, com exemplo aplicado a uma pequena empresa, riscos e o que você faria primeiro. ';

/** Filler turn i: one topic plus 1–3 repetitions of the detail request (deterministic). */
export function fillerTurn(index: number): string {
  return `${FILLER_TOPICS[index % FILLER_TOPICS.length]} ${DETAIL.repeat(1 + (index % 3))}`.trim();
}
