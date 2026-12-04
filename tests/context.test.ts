import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ContextBudgetError,
  ContextWindow,
  MESSAGE_OVERHEAD_TOKENS,
  TRUNCATION_MARKER,
  alignToUserStart,
  fitContextToBudget,
  planCompression,
  truncateToTokens,
  estimateMessagesTokens,
  clipToTokens,
  estimateTokens,
  EmptySummaryError,
  maybeCompress,
  slidingWindow,
  stitchContext,
  trimToTokenBudget,
} from '../src/context';
import type { ChatMessage } from '../src/types';

const msg = (role: 'user' | 'assistant', content: string): ChatMessage => ({ role, content });
const conversation = (n: number, size = 30) =>
  Array.from({ length: n }, (_, i) => msg(i % 2 === 0 ? 'user' : 'assistant', `m${i} ${'x'.repeat(size)}`));

describe('estimateTokens', () => {
  it('usa a heurística de 3 caracteres por token', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens(null), 0);
    assert.equal(estimateTokens('abc'), 1);
    assert.equal(estimateTokens('abcd'), 2);
  });

  it('soma o overhead por mensagem', () => {
    const messages = [msg('user', 'abc'), msg('assistant', 'abcdef')];
    assert.equal(estimateMessagesTokens(messages), 1 + 2 + 2 * MESSAGE_OVERHEAD_TOKENS);
  });
});

describe('ContextWindow', () => {
  it('adiciona, restaura e estima tokens', () => {
    const window = new ContextWindow();
    window.restore('system', 'base');
    window.addUserMessage('olá');
    window.addAssistantMessage('oi');
    assert.equal(window.length, 3);
    assert.deepEqual(
      window.getMessages().map((m) => m.role),
      ['system', 'user', 'assistant'],
    );
    assert.equal(window.estimateTokens(), estimateMessagesTokens(window.getMessages()));
  });

  it('aplica sliding window ao passar do limite de mensagens', () => {
    const window = new ContextWindow(4);
    for (let i = 0; i < 6; i++) window.addUserMessage(`m${i}`);
    assert.deepEqual(
      window.getMessages().map((m) => m.content),
      ['m2', 'm3', 'm4', 'm5'],
    );
  });

  it('devolve cópias para que o histórico interno não seja alterado por fora', () => {
    const window = new ContextWindow();
    window.addUserMessage('original');
    window.getMessages()[0].content = 'alterado';
    assert.equal(window.getMessages()[0].content, 'original');
  });
});

describe('slidingWindow', () => {
  it('mantém apenas as últimas N mensagens', () => {
    const messages = conversation(10);
    const window = slidingWindow(messages, 4);
    assert.equal(window.length, 4);
    assert.deepEqual(window, messages.slice(6));
  });

  it('não altera conversas menores que a janela', () => {
    assert.equal(slidingWindow(conversation(3), 10).length, 3);
  });
});

describe('trimToTokenBudget', () => {
  it('mantém as mensagens mais recentes que cabem no orçamento', () => {
    const messages = conversation(10, 60);
    const budget = 100;
    const trimmed = trimToTokenBudget(messages, budget);
    assert.ok(estimateMessagesTokens(trimmed) <= budget);
    assert.deepEqual(trimmed, messages.slice(messages.length - trimmed.length));
  });

  it('nunca excede orçamentos minúsculos (marcador maior que o espaço)', () => {
    for (const budget of [5, 8, 12, 20]) {
      const trimmed = trimToTokenBudget([msg('user', 'y'.repeat(3000))], budget);
      assert.ok(estimateMessagesTokens(trimmed) <= budget, `budget ${budget}`);
    }
    assert.ok(truncateToTokens('z'.repeat(100), 3).length <= 9);
    const long = `INICIO ${'m'.repeat(300)} FIM-DA-MENSAGEM`;
    assert.ok(truncateToTokens(long, 40).endsWith('FIM-DA-MENSAGEM'));
    assert.ok(!truncateToTokens(long, 40).includes('INICIO'));
  });

  it('trunca a última mensagem quando ela sozinha excede o orçamento', () => {
    const trimmed = trimToTokenBudget([msg('user', 'y'.repeat(3000))], 50);
    assert.equal(trimmed.length, 1);
    assert.ok(trimmed[0].content.startsWith(TRUNCATION_MARKER));
    assert.ok(estimateMessagesTokens(trimmed) <= 50);
  });
});

describe('maybeCompress', () => {
  const summarize = async (previous: string | null, messages: ChatMessage[]) =>
    `${previous ? `${previous} | ` : ''}resumo de ${messages.length}`;

  it('não comprime abaixo do limite', async () => {
    const messages = conversation(6, 10);
    const result = await maybeCompress({ summary: null, messages, thresholdTokens: 10_000, keepRecent: 2, summarize });
    assert.equal(result.compressed, false);
    assert.equal(result.recent.length, 6);
  });

  it('resume as antigas e preserva as recentes acima do limite', async () => {
    const messages = conversation(10, 60);
    const result = await maybeCompress({ summary: null, messages, thresholdTokens: 100, keepRecent: 4, summarize });
    assert.equal(result.compressed, true);
    assert.equal(result.summary, 'resumo de 6');
    assert.deepEqual(result.recent, messages.slice(6));
    assert.equal(result.compressedMessages.length, 6);
    assert.ok(result.tokensAfter < result.tokensBefore);
  });

  it('incorpora o resumo anterior (resumo incremental)', async () => {
    const result = await maybeCompress({
      summary: 'resumo antigo',
      messages: conversation(8, 60),
      thresholdTokens: 50,
      keepRecent: 2,
      summarize,
    });
    assert.equal(result.summary, 'resumo antigo | resumo de 6');
  });

  it('limita as mensagens recentes por orçamento de tokens, em pares, e comprime mais do que o mínimo', async () => {
    const messages = conversation(10, 150);
    const result = await maybeCompress({
      summary: null,
      messages,
      thresholdTokens: 100,
      keepRecent: 8,
      keepRecentTokens: 130,
      summarize,
    });
    assert.equal(result.compressed, true);
    assert.equal(result.recent.length, 2);
    assert.equal(result.compressedMessages.length, 8);
    assert.deepEqual(result.recent, messages.slice(8));
  });

  it('nunca deixa menos de duas mensagens recentes', async () => {
    const result = await maybeCompress({
      summary: null,
      messages: conversation(6, 600),
      thresholdTokens: 10,
      keepRecent: 6,
      keepRecentTokens: 1,
      summarize,
    });
    assert.equal(result.recent.length, 2);
  });

  it('histerese: depois de comprimir, resumo + recentes ficam abaixo do alvo, longe do gatilho', async () => {
    const messages = conversation(20, 90);
    const summaryMax = 40;
    const target = 150;
    const result = await maybeCompress({
      summary: null,
      messages,
      thresholdTokens: 300,
      keepRecent: 10,
      keepRecentTokens: target - summaryMax,
      summarize: async () => 'r'.repeat(summaryMax * 3),
    });
    assert.ok(result.compressed);
    assert.ok(result.tokensAfter <= target, `${result.tokensAfter}`);
  });

  it('limita o lote enviado ao resumidor e termina o lote em fronteira de par', () => {
    const messages = conversation(30, 60);
    const plan = planCompression({ summary: null, messages, thresholdTokens: 10, keepRecent: 2, maxBatchTokens: 140 });
    assert.ok(plan.shouldCompress);
    assert.ok(estimateMessagesTokens(messages.slice(0, plan.cut)) <= 140);
    assert.equal(plan.cut % 2, 0);
    assert.equal(messages[plan.cut].role, 'user');
  });

  it('resumo vazio lança EmptySummaryError (o chamador não move o ponto de corte)', async () => {
    await assert.rejects(
      maybeCompress({ summary: null, messages: conversation(10, 60), thresholdTokens: 10, keepRecent: 2, summarize: async () => '  ' }),
      EmptySummaryError,
    );
  });

  it('não comprime se só houver mensagens recentes, mesmo forçando', async () => {
    const result = await maybeCompress({
      summary: null,
      messages: conversation(3, 500),
      thresholdTokens: 10,
      keepRecent: 4,
      summarize,
      force: true,
    });
    assert.equal(result.compressed, false);
  });
});

describe('clipToTokens', () => {
  it('corta na última quebra de linha em vez de no meio de uma frase', () => {
    const text = ['- primeiro fato completo', '- segundo fato completo', '- terceiro fato que será cortado no meio da frase'].join('\n');
    const clipped = clipToTokens(text, 18);
    assert.equal(clipped, '- primeiro fato completo\n- segundo fato completo');
  });

  it('usa reticências quando não há quebra de linha útil', () => {
    assert.ok(clipToTokens('a'.repeat(200), 20).endsWith('...'));
  });
});

describe('stitchContext', () => {
  it('ordena sistema confiável, bloco de memória (dado, role user) e histórico recente', () => {
    const stitched = stitchContext({
      systemPrompt: 'base',
      userProfile: 'dev',
      summary: 'resumo',
      recentMessages: [msg('user', 'oi')],
    });
    assert.deepEqual(
      stitched.map((m) => m.role),
      ['system', 'user', 'user'],
    );
    assert.ok(stitched[0].content.startsWith('base'));
    assert.match(stitched[1].content, /<user_profile>\s+dev\s+<\/user_profile>/);
    assert.match(stitched[1].content, /<summary>\s+resumo\s+<\/summary>/);
    assert.ok(!stitched[0].content.includes('dev'));
  });

  it('omite o bloco de memória quando perfil e resumo estão vazios', () => {
    const stitched = stitchContext({ systemPrompt: 'base', userProfile: ' ', summary: null, recentMessages: [] });
    assert.equal(stitched.length, 1);
  });
});

describe('alignToUserStart', () => {
  it('remove respostas órfãs do início da janela', () => {
    assert.deepEqual(
      alignToUserStart([msg('assistant', 'a'), msg('user', 'u'), msg('assistant', 'b')]).map((m) => m.content),
      ['u', 'b'],
    );
    assert.deepEqual(alignToUserStart([msg('assistant', 'a')]), []);
  });
});

describe('fitContextToBudget', () => {
  const base = { systemPrompt: 'base', profile: null, summary: null };

  it('lança ContextBudgetError quando sistema + mensagem atual não cabem', () => {
    assert.throws(
      () => fitContextToBudget({ ...base, history: [], current: msg('user', 'x'.repeat(3000)), budget: 300 }),
      ContextBudgetError,
    );
  });

  it('mantém a mensagem atual intacta e por último, descartando histórico antigo inteiro', () => {
    const current = msg('user', 'pergunta atual');
    const fit = fitContextToBudget({ ...base, history: conversation(20, 120), current, budget: 400 });
    assert.deepEqual(fit.messages[fit.messages.length - 1], current);
    assert.ok(fit.estimatedTokens <= 400);
    assert.ok(fit.droppedHistoryMessages > 0);
    assert.equal(fit.messages[1].role, 'user');
  });

  it('recorta o resumo antes do perfil e sinaliza', () => {
    const fit = fitContextToBudget({
      systemPrompt: 'base',
      profile: 'perfil curto',
      summary: 'linha de resumo\n'.repeat(200),
      history: [],
      current: msg('user', 'oi'),
      budget: 300,
    });
    assert.ok(fit.summaryClipped);
    assert.ok(!fit.profileClipped);
    assert.ok(fit.estimatedTokens <= 300);
    assert.ok(fit.summaryIncluded);
  });

  it('histórico que cabe exatamente no orçamento entra inteiro (fronteira)', () => {
    const current = msg('user', 'agora');
    const history = conversation(4, 30);
    const exact = estimateMessagesTokens(stitchContext({ systemPrompt: 'base', recentMessages: [...history, current] }));
    const fit = fitContextToBudget({ ...base, history, current, budget: exact });
    assert.equal(fit.historyIncluded, 4);
    assert.equal(fit.estimatedTokens, exact);
    assert.equal(fitContextToBudget({ ...base, history, current, budget: exact - 1 }).historyIncluded, 2);
  });

  it('sem enforce (full) não recorta nada e informa que passou do orçamento', () => {
    const fit = fitContextToBudget({ ...base, history: conversation(40, 120), current: msg('user', 'oi'), budget: 400, enforce: false });
    assert.equal(fit.droppedHistoryMessages, 0);
    assert.equal(fit.withinBudget, false);
  });
});

describe('recentCount', () => {
  it('não separa pergunta e resposta: arredonda para baixo quando o corte cairia no meio de um par', async () => {
    const { recentCount } = await import('../src/context');
    const messages = conversation(10, 30);
    assert.equal(recentCount(messages, 5), 4);
    assert.equal(recentCount(messages, 3), 2);
    assert.equal(recentCount(messages, 2), 2);
  });
});
