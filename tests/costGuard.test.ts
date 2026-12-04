import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  BudgetRefusedError,
  CostLedger,
  type GuardPolicy,
  GuardPolicyError,
  LedgerHaltedError,
  guardedFetch,
  inputTokenUpperBound,
  withCallLabel,
} from '../src/llm/costGuard';
import { OpenAIClient } from '../src/llm/OpenAIClient';
import { PRICING, calculateCostUsd, worstCaseCostUsd } from '../src/llm/pricing';
import { makeTempDir, startProcess, tempDbPath } from './helpers';

// Offline tests of the preventive cost guard: no network, fake fetch only.

// Four tsx workers take ~1-3 s alone. The worker limit sits far above that and below the per-test limit, so a real
// hang is reported by startProcess (process table, output tails) before node:test cancels the test with no detail.
const WORKER_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 75_000;

const LUNA = 'gpt-6-luna';
const TERRA = 'gpt-6.1-terra';

const policy = (overrides: Partial<GuardPolicy> = {}): GuardPolicy => ({
  stages: ['S1', 'S2'],
  models: [LUNA, TERRA],
  maxOutputTokensPerRequest: 600,
  caps: [
    { id: 'global-usd', maxUsd: 5 },
    { id: 'luna-s1-tokens', maxTokens: 5000, models: [LUNA], stages: ['S1'] },
  ],
  ...overrides,
});

const completionBody = (usage: Record<string, unknown> | null, finish = 'stop') =>
  JSON.stringify({
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: LUNA,
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  });

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; body: string; headers: string }[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input instanceof Request ? input.url : input), body: String(init?.body ?? ''), headers: JSON.stringify(init?.headers ?? {}) });
    return respond();
  };
  return { fetchImpl, calls };
}

const request = (body: Record<string, unknown>) =>
  ['https://fake.invalid/v1/chat/completions', { method: 'POST', body: JSON.stringify(body) }] as const;

const chatBody = (extra: Record<string, unknown> = {}) => ({
  model: LUNA,
  messages: [{ role: 'user', content: 'Olá, tudo bem?' }],
  max_completion_tokens: 100,
  ...extra,
});

describe('preços e custo calculado', () => {
  it('separa entrada sem cache, entrada em cache e saída (raciocínio incluído na saída)', () => {
    const cost = calculateCostUsd(PRICING[LUNA], { promptTokens: 1_000_000, cachedPromptTokens: 400_000, completionTokens: 100_000 });
    assert.equal(cost.toFixed(6), (0.6 * 0.1 + 0.4 * 0.01 + 0.1 * 0.5).toFixed(6));
    assert.equal(worstCaseCostUsd(PRICING[TERRA], 1000, 500).toFixed(6), ((1000 * 1 + 500 * 5) / 1e6).toFixed(6));
  });

  it('limite superior de entrada é de cerca de 2× um texto em português', () => {
    const text = 'Olá, meu nome é Alex e estou testando o limite superior de tokens de entrada. '.repeat(10);
    assert.ok(inputTokenUpperBound([{ role: 'user', content: text }]) >= Math.ceil(text.length / 2));
  });
});

describe('política do guarda', () => {
  it('exige teto global em USD e preço para cada modelo', () => {
    assert.throws(() => CostLedger.open(tempDbPath(), policy({ caps: [{ id: 'x', maxTokens: 10 }] })), GuardPolicyError);
    assert.throws(() => CostLedger.open(tempDbPath(), policy({ models: ['gpt-desconhecido'] })), GuardPolicyError);
  });

  it('não permite relaxar a política gravada (mas permite apertar)', () => {
    const path = tempDbPath();
    CostLedger.open(path, policy()).close();
    assert.throws(() => CostLedger.open(path, policy({ caps: [{ id: 'global-usd', maxUsd: 6 }, policy().caps[1]] })), /relaxad/);
    assert.throws(() => CostLedger.open(path, policy({ caps: [{ id: 'global-usd', maxUsd: 5 }] })), /removido/);
    assert.throws(() => CostLedger.open(path, policy({ maxOutputTokensPerRequest: 601 })), /maxOutputTokensPerRequest/);
    assert.throws(() => CostLedger.open(path, policy({ stages: ['S1', 'S2', 'S3'] })), /nova etapa/);
    CostLedger.open(path, policy({ caps: [{ id: 'global-usd', maxUsd: 4 }, policy().caps[1]] })).close();
  });

  it('recusa endpoint desconhecido, streaming, ausência de max_completion_tokens, max_tokens legado, n>1, modelo e etapa não autorizados', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl, calls } = fakeFetch(() => new Response(completionBody({ prompt_tokens: 10, completion_tokens: 2 })));
    const f = guardedFetch(ledger, 'S1', fetchImpl);
    await assert.rejects(f('https://fake.invalid/v1/responses', { method: 'POST', body: '{}' }), GuardPolicyError);
    await assert.rejects(f(...request(chatBody({ stream: true }))), /Streaming/);
    await assert.rejects(f(...request(chatBody({ max_completion_tokens: undefined }))), /max_completion_tokens/);
    await assert.rejects(f(...request(chatBody({ max_tokens: 50 }))), /legado/);
    await assert.rejects(f(...request(chatBody({ n: 2 }))), /n > 1/);
    await assert.rejects(f(...request(chatBody({ max_completion_tokens: 601 }))), /acima do permitido/);
    await assert.rejects(f(...request(chatBody({ model: 'gpt-desconhecido' }))), GuardPolicyError);
    await assert.rejects(guardedFetch(ledger, 'S9', fetchImpl)(...request(chatBody())), /Etapa não autorizada/);
    assert.equal(calls.length, 0);
    assert.equal(ledger.rows().length, 0);
  });

  it('vincula modelos a etapas: Terra é recusado fora da etapa dele; o vínculo não pode ser relaxado', () => {
    const path = tempDbPath();
    const bound = policy({ stageModels: { S1: [LUNA], S2: [TERRA] } });
    const ledger = CostLedger.open(path, bound);
    assert.throws(() => ledger.reserve({ stage: 'S1', model: TERRA, kind: 'other', inputTokens: 10, outputTokens: 10 }), /não autorizado na etapa S1/);
    ledger.reserve({ stage: 'S2', model: TERRA, kind: 'other', inputTokens: 10, outputTokens: 10 });
    ledger.close();
    assert.throws(() => CostLedger.open(path, policy({ stageModels: { S1: [LUNA, TERRA], S2: [TERRA] } })), /adicionado/);
    assert.throws(() => CostLedger.open(path, policy()), /removido/);
  });

  it('GET /models é gratuito e fica registrado com custo zero', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl } = fakeFetch(() => new Response('{"id":"gpt-6-luna"}'));
    await guardedFetch(ledger, 'S1', fetchImpl)('https://fake.invalid/v1/models/gpt-6-luna', { method: 'GET' });
    const [row] = ledger.rows();
    assert.equal(row.status, 'free');
    assert.equal(row.charged_usd, 0);
  });
});

describe('reserva, liquidação e tetos', () => {
  it('liquida com o uso informado (cache e raciocínio) e registra latência e finish_reason', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const usage = { prompt_tokens: 40, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 20 } };
    const { fetchImpl } = fakeFetch(() => new Response(completionBody(usage, 'length')));
    await withCallLabel({ kind: 'chat', label: 'teste' }, () => guardedFetch(ledger, 'S1', fetchImpl)(...request(chatBody())));
    const [row] = ledger.rows();
    assert.equal(row.status, 'settled');
    assert.equal(row.kind, 'chat');
    assert.equal(row.cached_prompt_tokens, 10);
    assert.equal(row.reasoning_tokens, 20);
    assert.equal(row.charged_tokens, 70);
    assert.equal(row.finish_reason, 'length');
    assert.equal(Number(row.charged_usd).toFixed(9), ((30 * 0.1 + 10 * 0.01 + 30 * 0.5) / 1e6).toFixed(9));
    assert.equal(typeof row.latency_ms, 'number');
  });

  it('uso ausente, erro HTTP e falha de rede ficam com o pior caso', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    await guardedFetch(ledger, 'S1', fakeFetch(() => new Response(completionBody(null))).fetchImpl)(...request(chatBody()));
    await guardedFetch(ledger, 'S1', fakeFetch(() => new Response('{"error":{}}', { status: 500 })).fetchImpl)(...request(chatBody()));
    await assert.rejects(
      guardedFetch(ledger, 'S1', async () => {
        throw new TypeError('fetch failed');
      })(...request(chatBody())),
    );
    const rows = ledger.rows();
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.equal(row.status, 'worst_case');
      assert.equal(row.charged_usd, row.reserved_usd);
    }
  });

  it('recusa ANTES de enviar quando o pior caso passaria de um teto, sem chamar o provedor', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl, calls } = fakeFetch(() => new Response(completionBody(null)));
    const f = guardedFetch(ledger, 'S1', fetchImpl);
    const big = chatBody({ messages: [{ role: 'user', content: 'x'.repeat(4000) }], max_completion_tokens: 600 });
    await f(...request(big)); // ~2.600 reserved tokens, charged at worst case (no usage)
    await assert.rejects(f(...request(big)), BudgetRefusedError); // would pass the 5.000-token cap
    assert.equal(calls.length, 1);
    // A different stage is not under that cap (only the global USD cap applies).
    await guardedFetch(ledger, 'S2', fetchImpl)(...request(big));
    assert.equal(calls.length, 2);
  });

  it('o teto em USD vale para todos os modelos e etapas', () => {
    const ledger = CostLedger.open(tempDbPath(), policy({ caps: [{ id: 'global-usd', maxUsd: 0.01 }] }));
    ledger.reserve({ stage: 'S2', model: TERRA, kind: 'other', inputTokens: 4000, outputTokens: 600 }); // US$ 0,007
    assert.throws(() => ledger.reserve({ stage: 'S2', model: TERRA, kind: 'other', inputTokens: 4000, outputTokens: 600 }), BudgetRefusedError);
  });

  it('persiste entre reaberturas: reiniciar não zera o orçamento; reservas pendentes contam pelo pior caso', () => {
    const path = tempDbPath();
    const first = CostLedger.open(path, policy());
    first.reserve({ stage: 'S1', model: LUNA, kind: 'other', inputTokens: 4000, outputTokens: 500 }); // never settled (crash)
    first.close();
    const second = CostLedger.open(path, policy());
    assert.throws(() => second.reserve({ stage: 'S1', model: LUNA, kind: 'other', inputTokens: 400, outputTokens: 200 }), BudgetRefusedError);
    assert.equal(second.capStatus().find((c) => c.id === 'luna-s1-tokens')?.committedTokens, 4500);
  });

  it('uso real acima do reservado trava o ledger permanentemente', async () => {
    const path = tempDbPath();
    const ledger = CostLedger.open(path, policy());
    const { fetchImpl } = fakeFetch(() => new Response(completionBody({ prompt_tokens: 99_999, completion_tokens: 1 })));
    await guardedFetch(ledger, 'S1', fetchImpl)(...request(chatBody()));
    assert.ok(ledger.haltedReason());
    ledger.close();
    const reopened = CostLedger.open(path, policy());
    assert.throws(() => reopened.reserve({ stage: 'S2', model: LUNA, kind: 'other', inputTokens: 10, outputTokens: 10 }), LedgerHaltedError);
  });

  it('o arquivo do ledger não contém a chave de API nem o conteúdo das mensagens', async () => {
    const path = tempDbPath();
    const ledger = CostLedger.open(path, policy());
    const fakeKey = 'sk-fake-ledger-key-0123456789abcdef';
    const secretContent = 'CONTEUDO-PRIVADO-DA-MENSAGEM-42';
    await guardedFetch(ledger, 'S1', fakeFetch(() => new Response(completionBody({ prompt_tokens: 20, completion_tokens: 2 }))).fetchImpl)(
      'https://fake.invalid/v1/chat/completions',
      { method: 'POST', headers: { Authorization: `Bearer ${fakeKey}` }, body: JSON.stringify(chatBody({ messages: [{ role: 'user', content: secretContent }] })) },
    );
    ledger.close();
    for (const file of [path, `${path}-wal`]) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(file);
      } catch {
        continue;
      }
      assert.ok(!bytes.includes(Buffer.from(fakeKey)), file);
      assert.ok(!bytes.includes(Buffer.from(secretContent)), file);
    }
  });
});

describe('lacunas apontadas na revisão final do M3 (M-3)', () => {
  it('relaxar teto de tokens ou adicionar modelo à política gravada é recusado', () => {
    const path = tempDbPath();
    CostLedger.open(path, policy({ models: [LUNA] })).close();
    assert.throws(() => CostLedger.open(path, policy({ models: [LUNA], caps: [policy().caps[0], { ...policy().caps[1], maxTokens: 5001 }] })), /relaxad/);
    assert.throws(() => CostLedger.open(path, policy({ models: [LUNA, TERRA] })), /novo modelo/);
  });

  it('POST em endpoint que não é chat/completions e GET fora de /models são recusados sem sair do processo', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl, calls } = fakeFetch(() => new Response('{}'));
    const f = guardedFetch(ledger, 'S1', fetchImpl);
    await assert.rejects(f('https://fake.invalid/v1/embeddings', { method: 'POST', body: JSON.stringify(chatBody()) }), GuardPolicyError);
    await assert.rejects(f('https://fake.invalid/v1/files', { method: 'GET' }), GuardPolicyError);
    await assert.rejects(f('https://fake.invalid/v1/chat/completions', { method: 'GET' }), GuardPolicyError);
    assert.equal(calls.length, 0);
    assert.equal(ledger.rows().length, 0);
  });

  it('entrada acima do contexto curto do modelo (272K) é recusada antes de reservar', () => {
    const ledger = CostLedger.open(tempDbPath(), policy({ caps: [{ id: 'global-usd', maxUsd: 5 }] }));
    assert.throws(() => ledger.reserve({ stage: 'S2', model: LUNA, kind: 'other', inputTokens: 272_001, outputTokens: 10 }), /contexto curto/);
    assert.equal(ledger.rows().length, 0);
  });

  it('saída real acima da reservada trava o ledger', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl } = fakeFetch(() => new Response(completionBody({ prompt_tokens: 5, completion_tokens: 101 })));
    await guardedFetch(ledger, 'S1', fetchImpl)(...request(chatBody({ max_completion_tokens: 100 })));
    assert.match(ledger.haltedReason() ?? '', /saída real 101 > reservada 100/);
    assert.throws(() => ledger.reserve({ stage: 'S1', model: LUNA, kind: 'other', inputTokens: 1, outputTokens: 1 }), LedgerHaltedError);
  });

  it('reserva só é liquidada uma vez', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const id = ledger.reserve({ stage: 'S1', model: LUNA, kind: 'other', inputTokens: 10, outputTokens: 10 });
    ledger.settleWorstCase(id);
    assert.throws(() => ledger.settle(id, { promptTokens: 1, cachedPromptTokens: 0, completionTokens: 1, reasoningTokens: 0 }), /inexistente ou já liquidada/);
  });
});

describe('integração com o SDK', () => {
  it('toda requisição do OpenAIClient passa pelo guarda e é registrada; sem retries ocultos', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl, calls } = fakeFetch(() => new Response('{"error":{"message":"boom"}}', { status: 500 }));
    const client = new OpenAIClient({
      apiKey: 'sk-fake',
      model: LUNA,
      maxAttempts: 1,
      maxOutputTokens: 100,
      clientOptions: { baseURL: 'https://fake.invalid/v1', fetch: guardedFetch(ledger, 'S1', fetchImpl) },
    });
    await assert.rejects(client.chat([{ role: 'user', content: 'oi' }]));
    assert.equal(calls.length, 1);
    assert.equal(ledger.rows().length, 1);
    assert.equal(ledger.rows()[0].status, 'worst_case');
  });

  it('sem max_completion_tokens o cliente não consegue chamar o provedor', async () => {
    const ledger = CostLedger.open(tempDbPath(), policy());
    const { fetchImpl, calls } = fakeFetch(() => new Response(completionBody({ prompt_tokens: 1, completion_tokens: 1 })));
    const client = new OpenAIClient({
      apiKey: 'sk-fake',
      model: LUNA,
      maxAttempts: 1,
      clientOptions: { baseURL: 'https://fake.invalid/v1', fetch: guardedFetch(ledger, 'S1', fetchImpl) },
    });
    await assert.rejects(client.chat([{ role: 'user', content: 'oi' }]));
    assert.equal(calls.length, 0);
  });
});

describe('concorrência entre processos', () => {
  it('vários processos disputando o mesmo teto nunca passam dele juntos', { timeout: TEST_TIMEOUT_MS }, async () => {
    const path = tempDbPath();
    // Each reservation is 1.000 tokens; the cap allows exactly 15.
    const p = policy({ caps: [{ id: 'global-usd', maxUsd: 5 }, { id: 'luna-s1-tokens', maxTokens: 15_000, models: [LUNA], stages: ['S1'] }] });
    CostLedger.open(path, p).close();
    const root = resolve(import.meta.dirname, '..');
    const worker = join(root, 'tests/fixtures/ledgerWorker.ts');
    const tsx = join(root, 'node_modules/.bin/tsx');
    // tsx writes its cache under TMPDIR: when the parent has none (Linux CI), use a temp dir, never the repository.
    const tmp = process.env.TMPDIR ?? makeTempDir('cost-guard-worker-');
    // Same harness as the CLI tests: own process group, a deadline with diagnosis, group kill on timeout or at the
    // end of the file. A worker that hangs fails in WORKER_TIMEOUT_MS with its process table and output tails.
    const run = async () => {
      const result = await startProcess(tsx, ['--no-warnings', worker, path, '10', JSON.stringify(p)], {
        cwd: root,
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? tmp, TMPDIR: tmp },
        input: '',
        timeoutMs: WORKER_TIMEOUT_MS,
        label: 'ledgerWorker',
      }).result;
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.leftovers, false, 'um processo do grupo continuou vivo depois do worker (órfão)');
      return JSON.parse(result.stdout) as { ok: number; refused: number };
    };
    const results = await Promise.all([run(), run(), run(), run()]);
    const ok = results.reduce((a, r) => a + r.ok, 0);
    const refused = results.reduce((a, r) => a + r.refused, 0);
    assert.equal(ok, 15);
    assert.equal(refused, 25);
    const ledger = CostLedger.open(path, p);
    try {
      assert.ok(ledger.capStatus().every((c) => c.maxTokens === undefined || c.committedTokens <= c.maxTokens));
    } finally {
      ledger.close();
    }
  });
});
