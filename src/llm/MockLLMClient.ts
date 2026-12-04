import { MEMORY_TAG } from '../context/stitchContext';
import type { ChatMessage } from '../types';
import type { ChatCompletion, LLMClient, OnDelta, SummaryResult } from './LLMClient';

/**
 * Deterministic offline stand-in for an LLM, used by tests, the demo and the token benchmark.
 * Its "summarizer" is a handful of regular expressions for a few fixed Portuguese phrasings
 * ("meu nome é", "moro em"...). It exists to exercise the pipeline (cutoff, persistence, budget,
 * memory block). It is NOT evidence of summarization quality: paraphrases are missed by design.
 * Memory evaluation lives in eval/ and does not use these patterns.
 */

type FactKey = 'nome' | 'cidade' | 'profissão' | 'preferência' | 'projeto';

const VALUE = '([^.,;!?\\n]{2,60})';

const FACT_PATTERNS: [FactKey, RegExp][] = [
  ['nome', /\b(?:meu nome é|me chamo|pode me chamar de)\s+([A-Za-zÀ-ÿ]+)/i],
  ['cidade', new RegExp(`\\b(?:moro em|vivo em)\\s+${VALUE}`, 'i')],
  ['profissão', new RegExp(`\\b(?:trabalho como|atuo como)\\s+${VALUE}`, 'i')],
  ['preferência', new RegExp(`\\b(?:eu gosto de|gosto muito de|eu prefiro)\\s+${VALUE}`, 'i')],
  ['projeto', new RegExp(`\\b(?:estou construindo|estou desenvolvendo|estou trabalhando em)\\s+${VALUE}`, 'i')],
];

const SUMMARY_FACT_LINE = /^- (nome|cidade|profissão|preferência|projeto): (.+)$/gm;
const SUMMARY_TOPIC_LINE = /^• (.+)$/gm;
const SUMMARY_TOTAL = /Total de mensagens resumidas: (\d+)/;
const MAX_TOPICS = 8;

export function extractFacts(texts: readonly string[]): Map<FactKey, string> {
  const facts = new Map<FactKey, string>();
  for (const text of texts) {
    for (const match of text.matchAll(SUMMARY_FACT_LINE)) facts.set(match[1] as FactKey, match[2].trim());
    const freeText = text.replace(SUMMARY_TOPIC_LINE, '');
    for (const [key, pattern] of FACT_PATTERNS) {
      const match = freeText.match(pattern);
      if (match) facts.set(key, match[1].trim());
    }
  }
  return facts;
}

const preview = (text: string, size = 70) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > size ? `${flat.slice(0, size - 3)}...` : flat;
};

export class MockLLMClient implements LLMClient {
  readonly name = 'mock:offline';
  readonly offline = true;

  async chat(messages: ChatMessage[], onDelta?: OnDelta): Promise<ChatCompletion> {
    const completion = this.reply(messages);
    if (onDelta) for (const piece of completion.content.match(/\S+\s*/g) ?? []) onDelta(piece);
    return completion;
  }

  protected reply(messages: ChatMessage[]): ChatCompletion {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user' && !m.content.startsWith(`<${MEMORY_TAG}>`));
    const question = lastUser?.content.toLowerCase() ?? '';
    const facts = extractFacts(messages.filter((m) => m.role !== 'assistant').map((m) => m.content));
    const isMemory = (m: ChatMessage) => m.role === 'user' && m.content.startsWith(`<${MEMORY_TAG}>`);
    const hasSummary = messages.some((m) => isMemory(m) && m.content.includes('<summary>'));
    const historySize = messages.filter((m) => m.role !== 'system' && !isMemory(m)).length;

    if (/qual (?:é |e )?(?:o )?meu nome|como (?:eu )?me chamo/.test(question)) {
      const nome = facts.get('nome');
      return { content: nome ? `Seu nome é ${nome}.` : 'Ainda não sei o seu nome.' };
    }

    if (/onde (?:é que )?(?:eu )?moro/.test(question)) {
      const cidade = facts.get('cidade');
      return { content: cidade ? `Você mora em ${cidade}.` : 'Você ainda não me disse onde mora.' };
    }

    if (/o que (?:você|voce) sabe sobre mim|o que (?:você|voce) lembra (?:de|sobre) mim/.test(question)) {
      if (facts.size === 0) return { content: 'Ainda não sei nada sobre você.' };
      const list = [...facts.entries()].map(([k, v]) => `${k}: ${v}`).join('; ');
      return { content: `Sei o seguinte sobre você: ${list}.` };
    }

    const nome = facts.get('nome');
    const greeting = nome ? `Certo, ${nome}. ` : 'Certo. ';
    const context = `(contexto: ${historySize} mensagens${hasSummary ? ' + resumo' : ''})`;
    return { content: `${greeting}[offline] Registrei: "${preview(lastUser?.content ?? '')}" ${context}` };
  }

  async summarize(previousSummary: string | null, messages: ChatMessage[], _maxTokens: number): Promise<SummaryResult> {
    const previous = previousSummary ?? '';
    const userTexts = messages.filter((m) => m.role === 'user').map((m) => m.content);
    const facts = extractFacts([previous, ...userTexts]);

    const previousTopics = [...previous.matchAll(SUMMARY_TOPIC_LINE)].map((m) => m[1]);
    const topics = [...previousTopics, ...userTexts.map((t) => preview(t, 60))].slice(-MAX_TOPICS);

    const previousTotal = Number(previous.match(SUMMARY_TOTAL)?.[1] ?? 0);
    const total = previousTotal + messages.length;

    const lines = [
      'Fatos sobre o usuário:',
      ...(facts.size ? [...facts.entries()].map(([k, v]) => `- ${k}: ${v}`) : ['- (nenhum fato registrado)']),
      'Assuntos tratados:',
      ...topics.map((t) => `• ${t}`),
      `Total de mensagens resumidas: ${total}`,
    ];

    return { summary: lines.join('\n') };
  }
}
