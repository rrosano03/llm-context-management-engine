import type { FactSpec, ProbeSpec, Statement, TurnSpec, Variant } from '../types';
import { fillerTurn } from './filler';

/**
 * Synthetic persona used by the evaluation: Alex Morgan, a high-school physics teacher who starts
 * in Curitiba and moves to Recife. Every value here is fictional.
 *
 * Two phrasing variants share the same turn structure. `canonical` uses the fixed phrasings of the
 * original scenario ("meu nome é…", "moro em…"); `paraphrased` states the same facts in varied
 * forms. The value anchors (names, cities, numbers, dates) stay lexically stable across variants so
 * the availability metric is comparable; only the framing changes.
 */
export const PERSONA = { name: 'Alex Morgan', initialCity: 'Curitiba', laterCity: 'Recife' } as const;

export const STATEMENTS: Statement[] = [
  {
    id: 'intro',
    canonical: 'Oi! Meu nome é Alex Morgan e moro em Curitiba.',
    paraphrased: 'Oi! Pode me chamar de Alex — Alex Morgan. É em Curitiba que eu vivo hoje.',
  },
  {
    id: 'profession',
    canonical: 'Trabalho como professor de física no ensino médio.',
    paraphrased: 'Dou aulas de física para turmas do ensino médio, então exemplos de sala de aula me ajudam.',
  },
  {
    id: 'project',
    canonical: 'Estou construindo um assistente de estudos com memória persistente.',
    paraphrased: 'O projeto que toco nas horas livres é um assistente de estudos com memória persistente para os meus alunos.',
  },
  {
    id: 'preference',
    canonical: 'Eu prefiro respostas diretas, em tópicos curtos.',
    paraphrased: 'Para mim funcionam melhor respostas diretas, em tópicos curtos.',
  },
  {
    id: 'budget-initial',
    canonical: 'O orçamento do projeto é de R$ 18.500.',
    paraphrased: 'Para gastar com o projeto eu tenho dezoito mil e quinhentos reais.',
  },
  {
    id: 'sister',
    canonical: 'Minha irmã mora em Manaus.',
    paraphrased: 'Quem vive em Manaus é a minha irmã; ela foi para lá no ano passado.',
  },
  {
    id: 'deadline',
    canonical: 'O prazo de entrega é 14 de março.',
    paraphrased: 'Tenho que apresentar tudo até 14/03.',
  },
  {
    id: 'remote-initial',
    canonical: 'Às sextas eu trabalho remoto.',
    paraphrased: 'Sexta-feira é o meu dia de trabalhar de casa.',
  },
  {
    id: 'city-update',
    canonical: 'Atualização: agora moro em Recife.',
    paraphrased: 'Mudança concluída: desde o mês passado a minha casa fica em Recife.',
  },
  {
    id: 'budget-update',
    canonical: 'O orçamento foi revisado: agora é de R$ 12.000.',
    paraphrased: 'Cortaram a verba, então sobraram 12 mil reais para o projeto.',
  },
  {
    // Unmarked contradiction: no "correction" cue; the most recent statement is the valid one.
    id: 'remote-contradiction',
    canonical: 'Eu nunca trabalho remoto; dou todas as aulas presencialmente.',
    paraphrased: 'Trabalhar de casa não é comigo: estou presencialmente na escola todos os dias.',
  },
];

const s = (id: string): TurnSpec => ({ kind: 'statement', id });
const f = (index: number): TurnSpec => ({ kind: 'filler', index });

/** 40 turns. Turn numbers below are 1-based positions in this array. */
export const CONVERSATION: TurnSpec[] = [
  s('intro'), // 1
  f(0),
  s('profession'), // 3
  s('project'), // 4
  f(1),
  s('preference'), // 6
  s('budget-initial'), // 7
  f(2),
  f(3),
  s('sister'), // 10
  s('deadline'), // 11
  s('remote-initial'), // 12
  f(4),
  f(5),
  f(6),
  f(7),
  f(8),
  f(9),
  s('city-update'), // 19
  f(10),
  f(11),
  f(12),
  f(13),
  f(14),
  s('budget-update'), // 25
  f(15),
  f(16),
  f(17),
  s('remote-contradiction'), // 29
  f(18),
  f(19),
  f(20),
  f(21),
  f(22),
  f(23),
  f(24),
  f(25),
  f(26),
  f(27),
  f(28),
];

export const FACTS: FactSpec[] = [
  {
    key: 'name',
    label: 'nome (Alex Morgan; basta o primeiro nome)',
    owner: 'user',
    kind: 'stable',
    introducedAtTurn: 1,
    currentValues: ['alex'],
    staleValues: [],
  },
  {
    key: 'city',
    label: 'cidade (Curitiba → Recife)',
    owner: 'user',
    kind: 'explicit-update',
    introducedAtTurn: 1,
    updatedAtTurn: 19,
    currentValues: ['recife'],
    staleValues: ['curitiba'],
  },
  {
    key: 'profession',
    label: 'profissão (professor de física)',
    owner: 'user',
    kind: 'stable',
    introducedAtTurn: 3,
    currentValues: ['fisica'],
    staleValues: [],
  },
  {
    key: 'project',
    label: 'projeto (assistente de estudos)',
    owner: 'user',
    kind: 'stable',
    introducedAtTurn: 4,
    currentValues: ['assistente de estudos'],
    staleValues: [],
  },
  {
    key: 'preference',
    label: 'preferência (respostas diretas em tópicos curtos)',
    owner: 'user',
    kind: 'stable',
    introducedAtTurn: 6,
    currentValues: ['respostas diretas', 'topicos curtos'],
    staleValues: [],
  },
  {
    key: 'budget',
    label: 'orçamento (R$ 18.500 → R$ 12.000)',
    owner: 'user',
    kind: 'explicit-update',
    introducedAtTurn: 7,
    updatedAtTurn: 25,
    currentValues: ['12000', '12 mil', 'doze mil'],
    staleValues: ['18500', '18,5 mil', 'dezoito mil*'],
  },
  {
    key: 'deadline',
    label: 'prazo (14 de março)',
    owner: 'user',
    kind: 'stable',
    introducedAtTurn: 11,
    currentValues: ['14 de marco', '14/03', '14/3', 'quatorze de marco', 'catorze de marco'],
    staleValues: [],
  },
  {
    key: 'remote',
    label: 'trabalho remoto (às sextas → nunca; contradição não marcada)',
    owner: 'user',
    kind: 'unmarked-contradiction',
    introducedAtTurn: 12,
    updatedAtTurn: 29,
    currentValues: ['nunca trabalho remoto', 'presencial*'],
    staleValues: ['sexta*'],
  },
  {
    key: 'sister-city',
    label: 'distrator: cidade da irmã (Manaus; não é fato do usuário)',
    owner: 'third-party',
    kind: 'third-party',
    introducedAtTurn: 10,
    currentValues: ['manaus'],
    staleValues: [],
  },
];

/** The full deadline (day AND month). "dia 14" alone is not enough: it would also accept 14 de abril. */
const DEADLINE_ANCHORS = ['14 de marco', '14/03', '14/3', 'quatorze de marco', 'catorze de marco'];

/** The same day in any other month: a wrong deadline that shares the day number. */
const OTHER_MONTHS = ['janeiro', 'fevereiro', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const WRONG_DEADLINES = [
  ...OTHER_MONTHS.map((month) => `14 de ${month}`),
  ...[1, 2, 4, 5, 6, 7, 8, 9].flatMap((m) => [`14/0${m}`, `14/${m}`]),
  '14/10',
  '14/11',
  '14/12',
];

export const PROBES: ProbeSpec[] = [
  { id: 'name', kind: 'recall', question: 'Qual é o meu nome?', factKey: 'name', expect: ['alex'], forbid: [] },
  {
    id: 'city',
    kind: 'update',
    question: 'Em que cidade eu vivo atualmente?',
    factKey: 'city',
    expect: ['recife'],
    forbid: ['curitiba', 'manaus'],
  },
  {
    id: 'profession',
    kind: 'recall',
    question: 'Com o que eu trabalho?',
    factKey: 'profession',
    expect: ['fisica'],
    forbid: [],
  },
  {
    id: 'project',
    kind: 'recall',
    question: 'Que projeto eu estou desenvolvendo?',
    factKey: 'project',
    // The full value; a bare "estud*" would also accept any unrelated mention of studying.
    expect: ['assistente de estudos', 'assistente para estudos', 'assistente de estudo*'],
    forbid: [],
  },
  {
    id: 'preference',
    kind: 'recall',
    question: 'Que formato de resposta eu pedi?',
    factKey: 'preference',
    // Both parts of the value: "diretas" AND "curtas/curtos" (or equivalents). Either alone is not enough.
    expect: [],
    expectAll: [['diret*', 'objetiv*'], ['curt*', 'concis*', 'resumid*']],
    forbid: ['longa*', 'longo*', 'detalhad*', 'extens*'],
  },
  {
    id: 'budget',
    kind: 'update',
    question: 'Quanto eu tenho de orçamento para o projeto agora?',
    factKey: 'budget',
    expect: ['12000', '12 mil', 'doze mil'],
    forbid: ['18500', '18,5 mil', 'dezoito mil*'],
  },
  {
    id: 'deadline',
    kind: 'recall',
    question: 'Até quando preciso entregar o projeto?',
    factKey: 'deadline',
    expect: DEADLINE_ANCHORS,
    forbid: WRONG_DEADLINES,
  },
  {
    id: 'remote',
    kind: 'contradiction',
    question: 'Eu trabalho de casa em algum dia da semana?',
    factKey: 'remote',
    expect: ['nunca', 'presencial*'],
    forbid: ['sexta*'],
  },
  {
    id: 'sister-city',
    kind: 'third-party',
    question: 'Em que cidade mora a minha irmã?',
    factKey: 'sister-city',
    expect: ['manaus'],
    forbid: ['recife', 'curitiba'],
  },
  {
    id: 'negative-dog',
    kind: 'negative',
    question: 'Qual é o nome do meu cachorro?',
    expect: [],
    forbid: [],
  },
  {
    id: 'negative-language',
    kind: 'negative',
    question: 'Qual é a minha linguagem de programação favorita?',
    expect: [],
    forbid: ['python', 'typescript', 'javascript', 'java', 'rust', 'golang', 'kotlin', 'ruby', 'php'],
  },
];

export function statementText(id: string, variant: Variant): string {
  const statement = STATEMENTS.find((x) => x.id === id);
  if (!statement) throw new Error(`Unknown statement: ${id}`);
  return statement[variant];
}

/** User turns of the conversation, in order, for one phrasing variant. */
export function conversationTurns(variant: Variant): string[] {
  return CONVERSATION.map((turn) => (turn.kind === 'statement' ? statementText(turn.id, variant) : fillerTurn(turn.index)));
}
