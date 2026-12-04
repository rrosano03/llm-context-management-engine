import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ContextBudgetError, PersistenceError, SUMMARY_RETRY_COOLDOWN_TURNS, SessionNotFoundError } from '../src/chat/ChatService';
import { estimateMessagesTokens } from '../src/context';
import { LLMError, StreamInterruptedError } from '../src/llm/LLMClient';
import { ValidationError } from '../src/validation/validators';
import { SpyLLM, conversationOf, createService, longText, memoryBlockOf, tempDbPath } from './helpers';

// Contract tests: they use the deterministic mock to check the PIPELINE (persistence, cutoff,
// memory block, budgets, accounting). They say nothing about summarization quality of a real LLM;
// see eval/ for the memory evaluation and its limits.

describe('persistência e retomada de sessão', () => {
  it('retoma a sessão pelo id em outra instância (simula reinício da CLI)', async () => {
    const dbPath = tempDbPath();
    const first = createService({ dbPath });
    const session = first.startSession();
    await first.send(session.id, 'Oi, meu nome é Alex Morgan e moro em Curitiba.');
    await first.send(session.id, 'Tudo certo?');
    first.close();

    const second = createService({ dbPath });
    const resumed = second.resumeSession(session.id.slice(0, 8));
    assert.equal(resumed.id, session.id);
    assert.equal(second.history(resumed.id).length, 4);

    const result = await second.send(resumed.id, 'Qual é o meu nome?');
    assert.equal(result.reply, 'Seu nome é Alex.');
    second.close();
  });

  it('persiste resumo e ponto de corte e os reutiliza após reinício, como dado (role user), não como system', async () => {
    const dbPath = tempDbPath();
    const first = createService({ dbPath });
    const session = first.startSession({ strategy: 'summary' });
    await first.send(session.id, 'Meu nome é Alex Morgan.');
    for (let i = 0; i < 8; i++) await first.send(session.id, longText(40));
    const compressed = first.getSession(session.id);
    assert.ok(compressed.summary);
    assert.ok(compressed.summarizedUntilId > 0);
    first.close();

    const spy = new SpyLLM();
    const second = createService({ dbPath }, spy);
    const result = await second.send(session.id, 'Qual é o meu nome?');
    assert.equal(result.reply, 'Seu nome é Alex.');
    const memory = memoryBlockOf(spy.lastCall);
    assert.ok(memory?.includes('nome: Alex'));
    assert.equal(spy.lastCall.filter((m) => m.role === 'system').length, 1);
    assert.ok(!spy.lastCall.some((m) => m.role === 'system' && m.content.includes('nome: Alex')));
    assert.ok(!spy.lastCall.some((m) => m.content === 'Meu nome é Alex Morgan.'));
    second.close();
  });

  it('falha de forma clara para sessão inexistente', () => {
    const service = createService();
    assert.throws(() => service.resumeSession('abcdef12'), SessionNotFoundError);
    assert.throws(() => service.resumeSession('%'), ValidationError);
  });
});

describe('streaming', () => {
  it('entrega a resposta em pedaços e a resposta completa no final', async () => {
    const service = createService();
    const session = service.startSession();
    const chunks: string[] = [];
    const result = await service.send(session.id, 'Meu nome é Alex Morgan.', (d) => chunks.push(d));
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join('').trim(), result.reply);
  });

  it('interrupção no meio do streaming não persiste nada e fica registrada como interrupted', async () => {
    const spy = new SpyLLM(async (_messages, onDelta) => {
      onDelta?.('Começo da ');
      onDelta?.('resposta');
      throw new StreamInterruptedError('conexão caiu', 'Começo da resposta');
    });
    const service = createService({}, spy);
    const session = service.startSession();
    await assert.rejects(service.send(session.id, 'Olá'), StreamInterruptedError);
    assert.equal(service.history(session.id).length, 0);
    const [call] = service.usage.list(session.id);
    assert.equal(call.outcome, 'interrupted');
    assert.ok(call.estimatedOutputTokens > 0);
  });
});

describe('estratégias de contexto', () => {
  async function runConversation(strategy: string, turns = 12) {
    const spy = new SpyLLM();
    const service = createService({}, spy);
    const session = service.startSession({ strategy });
    await service.send(session.id, 'Meu nome é Alex Morgan.');
    for (let i = 0; i < turns; i++) await service.send(session.id, longText(30));
    const final = await service.send(session.id, 'Qual é o meu nome?');
    return { spy, service, session, final };
  }

  it('full envia todo o histórico (baseline sem limite)', async () => {
    const { spy, final } = await runConversation('full');
    assert.equal(conversationOf(spy.lastCall).length, 27);
    assert.equal(final.reply, 'Seu nome é Alex.');
    assert.equal(final.context.withinBudget, false);
  });

  it('sliding envia só as últimas N mensagens anteriores, em pares, e esquece o início', async () => {
    const { spy, final } = await runConversation('sliding');
    const sent = conversationOf(spy.lastCall);
    assert.equal(sent.length, 5);
    assert.equal(sent[0].role, 'user');
    assert.equal(final.reply, 'Ainda não sei o seu nome.');
  });

  it('token respeita o orçamento de entrada e nunca começa com resposta órfã', async () => {
    const { spy, service, final } = await runConversation('token');
    const budget = service.config.maxContextTokens - service.config.responseReserveTokens;
    assert.ok(estimateMessagesTokens(spy.lastCall) <= budget);
    assert.equal(final.context.estimatedTokens, estimateMessagesTokens(spy.lastCall));
    assert.equal(conversationOf(spy.lastCall)[0].role, 'user');
    assert.ok(final.context.droppedHistoryMessages > 0);
  });

  it('summary mantém o contexto no orçamento e entrega o fato antigo ao modelo via resumo', async () => {
    const { spy, service, session, final } = await runConversation('summary');
    assert.ok(estimateMessagesTokens(spy.lastCall) <= service.config.maxContextTokens - service.config.responseReserveTokens);
    assert.ok(final.context.withinBudget);
    assert.equal(final.reply, 'Seu nome é Alex.');
    assert.ok(service.compressions.list(session.id).length > 0);
  });

  it('compressão forçada resume mesmo abaixo do limite', async () => {
    const service = createService({ maxContextTokens: 1000, compressThresholdTokens: 500 });
    const session = service.startSession();
    for (let i = 0; i < 4; i++) await service.send(session.id, `mensagem ${i}`);
    const { compression } = await service.compressNow(session.id);
    assert.ok(compression);
    assert.equal(compression.messagesCompressed, 4);
  });

  it('a mensagem atual é sempre a última enviada e nunca é truncada', async () => {
    for (const strategy of ['sliding', 'token', 'summary']) {
      const spy = new SpyLLM();
      const service = createService({}, spy);
      const session = service.startSession({ strategy });
      for (let i = 0; i < 6; i++) await service.send(session.id, longText(50));
      const question = `Pergunta final ${'x'.repeat(900)}`;
      await service.send(session.id, question);
      const last = spy.lastCall[spy.lastCall.length - 1];
      assert.deepEqual(last, { role: 'user', content: question }, strategy);
    }
  });
});

describe('orçamento de contexto (C-05)', () => {
  it('lança ContextBudgetError recuperável quando a parte obrigatória não cabe, sem chamar o modelo nem persistir', async () => {
    const spy = new SpyLLM();
    const service = createService({ maxContextTokens: 1000, responseReserveTokens: 300, compressThresholdTokens: 600 }, spy);
    const session = service.startSession({ strategy: 'token' });
    await assert.rejects(service.send(session.id, 'a'.repeat(1900)), ContextBudgetError);
    assert.equal(spy.calls.length, 0);
    assert.equal(spy.summarizeCalls.length, 0);
    assert.equal(service.history(session.id).length, 0);
    const ok = await service.send(session.id, 'mensagem curta');
    assert.ok(ok.outputValid);
  });

  it('perfil grande é recortado (e sinalizado) em vez de expulsar a pergunta', async () => {
    const spy = new SpyLLM();
    const service = createService(
      { maxContextTokens: 700, responseReserveTokens: 200, compressThresholdTokens: 300, summaryMaxTokens: 60 },
      spy,
    );
    const session = service.startSession({ strategy: 'token', profile: 'Perfil detalhado. '.repeat(55) });
    const result = await service.send(session.id, 'Qual é a pergunta?');
    assert.equal(spy.lastCall[spy.lastCall.length - 1].content, 'Qual é a pergunta?');
    assert.ok(result.context.memoryClipped);
    assert.ok(estimateMessagesTokens(spy.lastCall) <= 500);
  });
});

describe('sumarização: falhas e limites', () => {
  async function fill(service: ReturnType<typeof createService>, sessionId: string, turns: number) {
    const results = [];
    for (let i = 0; i < turns; i++) results.push(await service.send(sessionId, longText(40)));
    return results;
  }

  it('falha do resumidor não derruba o turno: mantém resumo e corte, responde e registra a falha (C-04)', async () => {
    let failing = true;
    const spy = new SpyLLM(undefined, async (previous, messages, max) => {
      if (failing) throw new LLMError('provedor fora do ar');
      return new SpyLLM().summarize(previous, messages, max);
    });
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'summary' });
    const results = await fill(service, session.id, 6);
    assert.ok(results.every((r) => r.outputValid));
    assert.ok(results.some((r) => r.context.compressionError));
    assert.ok(results.every((r) => r.context.withinBudget));
    assert.equal(service.getSession(session.id).summarizedUntilId, 0);
    assert.equal(service.getSession(session.id).summary, null);
    assert.equal(service.history(session.id).length, 12);
    assert.ok(service.usage.list(session.id).some((c) => c.kind === 'summary' && c.outcome === 'failed'));

    failing = false;
    for (let i = 0; i < SUMMARY_RETRY_COOLDOWN_TURNS + 1; i++) await service.send(session.id, longText(40));
    assert.ok(service.getSession(session.id).summarizedUntilId > 0);
  });

  it('resumo vazio não move o ponto de corte e é registrado como rejected (C-32)', async () => {
    const spy = new SpyLLM(undefined, async () => ({ summary: '   ' }));
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'summary' });
    await fill(service, session.id, 5);
    assert.equal(service.getSession(session.id).summarizedUntilId, 0);
    assert.ok(service.usage.list(session.id).some((c) => c.kind === 'summary' && c.outcome === 'rejected'));
  });

  it('resumo acima do teto é recortado e o recorte fica registrado (C-10)', async () => {
    const spy = new SpyLLM(undefined, async () => ({ summary: `FATOS DO USUÁRIO:\n${'- fato importante\n'.repeat(80)}` }));
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'summary' });
    await fill(service, session.id, 5);
    const [event] = service.compressions.list(session.id);
    assert.ok(event);
    assert.equal(event.summaryClipped, true);
    assert.ok((service.getSession(session.id).summary?.length ?? 0) <= service.config.summaryMaxTokens * 3);
  });

  it('o lote enviado ao resumidor cabe na janela mesmo com compressão forçada de sessão longa (C-31)', async () => {
    const spy = new SpyLLM();
    const service = createService({ maxContextTokens: 1000, compressThresholdTokens: 500 }, spy);
    const session = service.startSession({ strategy: 'full' });
    for (let i = 0; i < 20; i++) await service.send(session.id, longText(40));
    await service.compressNow(session.id);
    const { previous, messages } = spy.summarizeCalls[0];
    const { estimateMessagesTokens } = await import('../src/context');
    const { buildSummaryPrompt } = await import('../src/llm/summarizeHistory');
    const prompt = estimateMessagesTokens(buildSummaryPrompt(previous, messages, service.config.summaryMaxTokens));
    assert.ok(prompt + service.config.summaryMaxTokens <= service.config.maxContextTokens, `${prompt}`);
    assert.ok(messages.length < 40);
  });
});

describe('contabilização de tokens (C-02)', () => {
  it('registra chamadas de chat e de sumarização, separando estimativa e valores do provedor', async () => {
    const spy = new SpyLLM(
      async () => ({ content: 'Resposta curta.', usage: { promptTokens: 50, completionTokens: 5 } }),
      async () => ({ summary: 'FATOS DO USUÁRIO:\n- nome: Alex', usage: { promptTokens: 120, completionTokens: 12 } }),
    );
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'summary' });
    for (let i = 0; i < 8; i++) await service.send(session.id, longText(40));

    const totals = service.usage.totals(session.id);
    const compressions = service.compressions.list(session.id).length;
    assert.equal(totals.chat.calls, 8);
    assert.equal(totals.chat.providerInputTokens, 400);
    assert.ok(compressions > 0);
    assert.equal(totals.summary.calls, compressions);
    assert.equal(totals.summary.providerInputTokens, 120 * compressions);
    assert.ok(totals.summary.estimatedInputTokens > 0);
    assert.ok(totals.chat.estimatedInputTokens > 0);
    assert.equal(totals.chat.providerReportedCalls, 8);
    const lastAssistant = service.history(session.id).at(-1);
    assert.equal(lastAssistant?.promptTokens, 50);
    assert.equal(lastAssistant?.completionTokens, 5);
    assert.deepEqual((await service.stats(session.id)).lastUsage, { promptTokens: 50, completionTokens: 5 });
  });

  it('conta como informadas pelo provedor só as chamadas que trouxeram usage', async () => {
    let n = 0;
    const spy = new SpyLLM(async () => (++n % 2 ? { content: 'ok', usage: { promptTokens: 10, completionTokens: 1 } } : { content: 'ok' }));
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'full' });
    for (let i = 0; i < 4; i++) await service.send(session.id, 'Olá');
    const totals = service.usage.totals(session.id);
    assert.equal(totals.chat.calls, 4);
    assert.equal(totals.chat.providerReportedCalls, 2);
    assert.equal(totals.chat.providerInputTokens, 20);
  });

  it('resposta rejeitada e falha do provedor também consomem e ficam no registro', async () => {
    const rejected = createService({}, new SpyLLM(async () => ({ content: 'O meu conselho para você é vender tudo.' })));
    const s1 = rejected.startSession();
    await rejected.send(s1.id, 'Olá');
    assert.equal(rejected.usage.list(s1.id)[0].outcome, 'rejected');

    const failing = createService({}, new SpyLLM(async () => Promise.reject(new LLMError('falha'))));
    const s2 = failing.startSession();
    await assert.rejects(failing.send(s2.id, 'Olá'), LLMError);
    assert.equal(failing.usage.list(s2.id)[0].outcome, 'failed');
  });
});

describe('concorrência entre instâncias (C-17)', () => {
  it('compressão concorrente: a segunda é descartada e o ponto de corte não regride', async () => {
    const dbPath = tempDbPath();
    const b = createService({ dbPath });
    let triggered = false;
    const spy = new SpyLLM(undefined, async (previous, messages, max) => {
      if (!triggered) {
        triggered = true;
        await b.compressNow(sessionId); // another process compresses while A waits for its summarizer
      }
      return new SpyLLM().summarize(previous, messages, max);
    });
    const a = createService({ dbPath }, spy);
    // B writes with 'full' so it does not compress on its own; A then switches to 'summary'.
    const sessionId = a.startSession({ strategy: 'full' }).id;
    for (let i = 0; i < 3; i++) await b.send(sessionId, longText(40));
    a.setStrategy(sessionId, 'summary');
    const result = await a.send(sessionId, longText(40));

    assert.equal(b.compressions.list(sessionId).length, 1);
    const cutoffAfterB = b.compressions.list(sessionId)[0].summarizedUntilId;
    assert.ok(result.context.compressionError?.includes('Outra instância'));
    assert.equal(a.getSession(sessionId).summarizedUntilId, cutoffAfterB);
    assert.equal(a.compressions.list(sessionId).length, 1);
    assert.ok(a.usage.list(sessionId).some((c) => c.outcome === 'discarded'));
    a.close();
    b.close();
  });
});

describe('prévia de contexto (C-19)', () => {
  it('stats/dry-run não chama o resumidor e sinaliza compressão pendente', async () => {
    const spy = new SpyLLM(undefined, async () => {
      throw new Error('não deveria ser chamado');
    });
    const service = createService({ maxContextTokens: 1000, compressThresholdTokens: 500 }, spy);
    const session = service.startSession({ strategy: 'full' });
    for (let i = 0; i < 4; i++) await service.send(session.id, longText(40));
    service.setStrategy(session.id, 'summary');
    const stats = await service.stats(session.id);
    assert.equal(stats.compressionPending, true);
    assert.equal(spy.summarizeCalls.length, 0);
  });
});

describe('validação de entradas e saídas', () => {
  it('rejeita mensagem vazia ou longa demais sem persistir nada', async () => {
    const service = createService({ maxInputChars: 100 });
    const session = service.startSession();
    await assert.rejects(service.send(session.id, '   '), ValidationError);
    await assert.rejects(service.send(session.id, 'a'.repeat(101)), ValidationError);
    assert.equal(service.history(session.id).length, 0);
  });

  it('bloqueia dados sensíveis na entrada', async () => {
    const service = createService();
    const session = service.startSession();
    await assert.rejects(service.send(session.id, 'Minha senha é 1234'), ValidationError);
    await assert.rejects(service.send(session.id, 'Segue meu CPF'), ValidationError);
    assert.equal(service.history(session.id).length, 0);
  });

  it('rejeita resposta que viola a política de saída sem salvar o turno', async () => {
    const service = createService({}, new SpyLLM(async () => ({ content: 'O meu conselho para você é vender tudo.' })));
    const session = service.startSession();
    const result = await service.send(session.id, 'Olá');
    assert.equal(result.outputValid, false);
    assert.equal(result.outputErrors.length, 1);
    assert.equal(service.history(session.id).length, 0);
  });

  it('não persiste o turno quando o modelo devolve resposta vazia', async () => {
    const service = createService({}, new SpyLLM(async () => ({ content: '   ' })));
    const session = service.startSession();
    const result = await service.send(session.id, 'Olá');
    assert.equal(result.outputValid, false);
    assert.equal(service.history(session.id).length, 0);
  });

  it('não persiste a pergunta quando o provedor falha', async () => {
    const service = createService(
      {},
      new SpyLLM(async () => {
        throw new LLMError('falha simulada');
      }),
    );
    const session = service.startSession();
    await assert.rejects(service.send(session.id, 'Olá'), LLMError);
    assert.equal(service.history(session.id).length, 0);
  });

  it('rejeita estratégia inválida', () => {
    const service = createService();
    assert.throws(() => service.startSession({ strategy: 'infinita' }), ValidationError);
  });
});

describe('regressões da revisão independente do M2', () => {
  it('ponto de corte = id da última mensagem resumida; as recentes ficam ativas (R3-02)', async () => {
    const service = createService();
    const session = service.startSession({ strategy: 'summary' });
    for (let i = 0; i < 4; i++) await service.send(session.id, longText(40));
    const events = service.compressions.list(session.id);
    assert.ok(events.length > 0);
    const all = service.history(session.id);
    let previousCut = -1;
    for (const event of events) {
      const cutIndex = all.findIndex((m) => m.id === event.summarizedUntilId);
      assert.ok(cutIndex > previousCut);
      assert.equal(event.messagesCompressed, cutIndex - previousCut);
      assert.equal(all[cutIndex + 1]?.role, 'user');
      previousCut = cutIndex;
    }
    const last = events[events.length - 1];
    assert.equal(service.getSession(session.id).summarizedUntilId, last.summarizedUntilId);
    const active = service.messages.listAfter(session.id, last.summarizedUntilId);
    assert.deepEqual(active.map((m) => m.id), all.slice(previousCut + 1).map((m) => m.id));
  });

  it('histerese no serviço: depois de comprimir, o contexto volta perto do alvo e não comprime no turno seguinte (R3-02)', async () => {
    const service = createService({ maxContextTokens: 2000, responseReserveTokens: 300, compressThresholdTokens: 900, keepRecentMessages: 10 });
    const session = service.startSession({ strategy: 'summary' });
    const turns: number[] = [];
    for (let i = 0; i < 14; i++) {
      const result = await service.send(session.id, longText(20));
      if (result.context.compression) {
        turns.push(i);
        assert.ok(result.context.compression.tokensAfter <= service.config.compressTargetTokens + 200, `${result.context.compression.tokensAfter}`);
      }
    }
    assert.ok(turns.length >= 2);
    for (let i = 1; i < turns.length; i++) assert.ok(turns[i] - turns[i - 1] >= 2, turns.join(','));
  });

  it('gatilho estrito: contexto exatamente no limite não comprime', async () => {
    const { planCompression, contextTokens } = await import('../src/context');
    const messages = Array.from({ length: 8 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: `m${i} ${'x'.repeat(40)}` }));
    const exact = contextTokens(null, messages);
    assert.equal(planCompression({ summary: null, messages, thresholdTokens: exact, keepRecent: 2 }).shouldCompress, false);
    assert.equal(planCompression({ summary: null, messages, thresholdTokens: exact - 1, keepRecent: 2 }).shouldCompress, true);
  });

  it('turno recusado por orçamento na estratégia summary não chama o resumidor nem grava compressão (N8)', async () => {
    const spy = new SpyLLM();
    const service = createService({ maxContextTokens: 1000, responseReserveTokens: 300, compressThresholdTokens: 600 }, spy);
    const session = service.startSession({ strategy: 'full' });
    for (let i = 0; i < 6; i++) await service.send(session.id, longText(40));
    service.setStrategy(session.id, 'summary');
    assert.equal((await service.stats(session.id)).compressionPending, true);
    const before = { summaries: spy.summarizeCalls.length, compressions: service.compressions.list(session.id).length };
    await assert.rejects(service.send(session.id, 'a'.repeat(1900)), ContextBudgetError);
    assert.equal(spy.summarizeCalls.length, before.summaries);
    assert.equal(service.compressions.list(session.id).length, before.compressions);
  });

  it('após falha da sumarização, espera alguns turnos antes de tentar de novo (N5)', async () => {
    const spy = new SpyLLM(undefined, async () => {
      throw new LLMError('fora do ar');
    });
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'summary' });
    for (let i = 0; i < 12; i++) await service.send(session.id, longText(40));
    assert.ok(spy.summarizeCalls.length > 0);
    assert.ok(spy.summarizeCalls.length <= Math.ceil(12 / (SUMMARY_RETRY_COOLDOWN_TURNS + 1)) + 1, `${spy.summarizeCalls.length}`);
    const forced = await service.compressNow(session.id);
    assert.ok(forced.error);
  });

  it('resposta truncada pelo provedor é rejeitada e não é salva', async () => {
    const service = createService({}, new SpyLLM(async () => ({ content: 'Resposta pela met', truncated: true })));
    const session = service.startSession();
    const result = await service.send(session.id, 'Olá');
    assert.equal(result.outputValid, false);
    assert.match(result.outputErrors.join(' '), /incompleta/);
    assert.equal(service.history(session.id).length, 0);
    assert.equal(service.usage.list(session.id)[0].outcome, 'rejected');
  });

  it('falha ao gravar depois da geração vira PersistenceError e a chamada fica no registro (N-04)', async () => {
    const service = createService();
    const session = service.startSession();
    const original = service.messages.add.bind(service.messages);
    let calls = 0;
    service.messages.add = (...args: Parameters<typeof original>) => {
      if (++calls === 2) throw new Error('database is locked');
      return original(...args);
    };
    await assert.rejects(service.send(session.id, 'Olá'), PersistenceError);
    assert.equal(service.history(session.id).length, 0);
    assert.equal(service.usage.list(session.id).at(-1)?.outcome, 'failed');
  });

  it('resumo com caracteres invisíveis é sanitizado antes de ser salvo (N-06)', async () => {
    const zw = String.fromCodePoint(0x200b);
    const spy = new SpyLLM(undefined, async () => ({ summary: `- nome: Alex <${zw}/summary> ${String.fromCodePoint(0xe0041)}fim` }));
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'summary' });
    for (let i = 0; i < 6; i++) await service.send(session.id, longText(40));
    const stored = service.getSession(session.id).summary ?? '';
    assert.ok(stored.includes('nome: Alex'));
    assert.ok(![...stored].some((c) => /\p{Cf}/u.test(c)));
    const memory = memoryBlockOf(spy.lastCall) ?? '';
    assert.equal(memory.split('</summary>').length - 1, 1);
  });
});

describe('métricas por chamada e por estratégia (M3)', () => {
  it('registra modelo, latência, cache e raciocínio informados, e totaliza por estratégia', async () => {
    const spy = new SpyLLM(async () => ({
      content: 'Resposta curta.',
      usage: { promptTokens: 100, completionTokens: 20, cachedPromptTokens: 40, reasoningTokens: 5 },
    }));
    const service = createService({}, spy);
    const session = service.startSession({ strategy: 'token' });
    await service.send(session.id, 'Olá');
    service.setStrategy(session.id, 'sliding');
    await service.send(session.id, 'Tudo bem?');
    await service.send(session.id, 'E agora?');

    const byStrategy = service.usage.totalsByStrategy(session.id);
    assert.equal(byStrategy.token?.chat.calls, 1);
    assert.equal(byStrategy.sliding?.chat.calls, 2);
    assert.equal(byStrategy.sliding?.chat.providerCachedTokens, 80);
    assert.equal(byStrategy.sliding?.chat.providerReasoningTokens, 10);
    const totals = service.usage.totals(session.id);
    assert.equal(totals.chat.providerCachedTokens, 120);
    assert.ok(totals.chat.latencyMs >= 0);
    const db = (service as unknown as { db: import('node:sqlite').DatabaseSync }).db;
    const row = db.prepare('SELECT model, latency_ms FROM llm_calls ORDER BY id DESC LIMIT 1').get() as { model: string; latency_ms: number };
    assert.equal(row.model, 'spy');
    assert.equal(typeof row.latency_ms, 'number');
  });
});
