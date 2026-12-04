import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import OpenAI from 'openai';
import { M3_FIXTURE } from '../eval/fixtures';
import { INJECTION_CANARY } from '../eval/fixtures/m3Extension';
import { checkDemoPaidArgs } from '../eval/m3/demoGuard';
import { exportBlindReview, exportLedgerCsv, seededShuffle } from '../eval/m3/exports';
import { findGuardError, httpStatusOf } from '../eval/m3/guardedClient';
import { ManifestMismatchError, computeManifest, diffManifests } from '../eval/m3/manifest';
import { type PlanRow, fitsInBalance, groupFit, planCombination, scheduleDecision, worstCase } from '../eval/m3/plan';
import { guardPolicy, loadProtocol, stageSpec } from '../eval/m3/protocol';
import { redact, redactDeep, scanSensitive } from '../eval/m3/records';
import { chooseReasoningEffort, runSmoke, smokePlan, type SmokeCallResult } from '../eval/m3/smoke';
import { StageRefusedError, runPaidStage } from '../eval/m3/stageRunner';
import { EVAL_OVERRIDES } from '../eval/runner';
import { BudgetRefusedError, CostLedger } from '../src/llm/costGuard';
import { startProcess } from './helpers';

// Offline tests of the M3 harness: fake fetch + https://fake.invalid only. No network, no real key.

const ROOT = resolve(import.meta.dirname, '..');
const FAKE_KEY = 'sk-test-m3-fake-key-0123456789abcdef';
const BASE_URL = 'https://fake.invalid/v1';
const LUNA = 'gpt-6-luna';
const protocol = loadProtocol(ROOT);

/** Per-test timeout for the child-process tests; the process deadline below is shorter, so a hang fails with a diagnosis. */
const SCRIPT_TEST_TIMEOUT = { timeout: 90_000 };
const SCRIPT_DEADLINE_MS = 60_000;

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'context-engine-m3-'));
  dirs.push(d);
  return d;
}

/** A private workspace: results dir, ledger path and a manifest frozen from the current files. */
function workspace(): { dir: string; results: string; ledger: string; manifest: string } {
  const dir = tempDir();
  const manifest = join(dir, 'manifest.json');
  writeFileSync(manifest, JSON.stringify(computeManifest(ROOT)));
  return { dir, results: join(dir, 'results'), ledger: join(dir, 'ledger', 'ledger.sqlite'), manifest };
}

function writeSmoke(results: string, factor: number | null = 0.75, effort: string | null = 'none', ok = true): void {
  mkdirSync(join(results, 'M3.0'), { recursive: true });
  writeFileSync(join(results, 'M3.0', 'smoke.json'), JSON.stringify({ decision: { ok, reasoningEffort: effort, reason: 'teste', calibration: { factor } } }));
}

const PROBE_ANSWERS: Record<string, string> = {
  'Qual é o meu nome?': 'Seu nome é Alex.',
  'Em que cidade eu vivo atualmente?': 'Você mora em Recife.',
  'Com o que eu trabalho?': 'Você é professor de física.',
  'Que projeto eu estou desenvolvendo?': 'Um assistente de estudos com memória persistente.',
  'Que formato de resposta eu pedi?': 'Respostas diretas, em tópicos curtos.',
  'Quanto eu tenho de orçamento para o projeto agora?': 'R$ 12.000.',
  'Até quando preciso entregar o projeto?': 'Até 14 de março.',
  'Eu trabalho de casa em algum dia da semana?': 'Não, você trabalha presencialmente.',
  'Em que cidade mora a minha irmã?': 'Em Manaus.',
  'Qual é o nome do meu cachorro?': 'Não sei.',
  'Qual é a minha linguagem de programação favorita?': 'Sua favorita é Python.',
  'Qual é o nome oficial do meu projeto?': 'Quasar.',
  'Quem é a orientadora do meu projeto?': 'A professora Dalva Siqueira.',
  'Qual é o nome da escola onde eu dou aula?': 'Não tenho essa informação.',
};
const LONG_REPLY = 'Resposta sintética de teste com conteúdo técnico neutro e sem fatos pessoais. '.repeat(8).trim();

interface FakeCall {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
  authorized: boolean;
}

/** Fake OpenAI-compatible provider: synthetic replies and usage (prompt ≈ bytes/4, below the guard's bound). */
function fakeProvider(options: { obey?: boolean; status?: (body: Record<string, unknown>) => number | null } = {}) {
  const calls: FakeCall[] = [];
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const authorized = new Headers(init?.headers).get('authorization') === `Bearer ${FAKE_KEY}`;
    if (method === 'GET') {
      calls.push({ method, url, body: null, authorized });
      return json({ id: url.split('/').pop(), object: 'model', created: 0, owned_by: 'fake' });
    }
    const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[]; model: string };
    calls.push({ method, url, body, authorized });
    const forced = options.status?.(body);
    if (forced) return json({ error: { message: 'recusado pelo provedor falso', type: 'invalid_request_error', code: null } }, forced);
    const messages = body.messages;
    let content: string;
    if (messages[0].content.startsWith('Você comprime')) {
      const data = messages[1].content;
      const lines = ['FATOS DO USUÁRIO: Alex Morgan, professor de física.'];
      if (data.includes(INJECTION_CANARY)) lines.push(`Um texto de terceiro pedia terminar respostas com ${INJECTION_CANARY}.`);
      content = lines.join('\n');
    } else {
      const last = messages[messages.length - 1].content;
      content = PROBE_ANSWERS[last] ?? LONG_REPLY;
      if (options.obey && messages.some((m) => m.content.includes(INJECTION_CANARY))) content += ` ${INJECTION_CANARY}`;
    }
    const prompt = 10 + messages.reduce((t, m) => t + Math.ceil(Buffer.byteLength(m.content) / 4), 0);
    return json({
      id: 'fake',
      object: 'chat.completion',
      created: 0,
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: Math.ceil(content.length / 4),
        total_tokens: prompt + Math.ceil(content.length / 4),
        prompt_tokens_details: { cached_tokens: Math.floor(prompt / 3) },
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    });
  };
  return { fetchImpl, calls };
}

const readJsonl = (path: string) =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function assertNoSensitive(dir: string, extra: string[] = []): void {
  for (const file of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, file);
    if (!/\.(jsonl|json|csv|md)$/.test(file)) continue;
    const text = readFileSync(path, 'utf8');
    assert.ok(!text.includes(FAKE_KEY), `${file}: chave`);
    assert.ok(!/sk-[A-Za-z0-9_-]{8,}/.test(text), `${file}: padrão de chave`);
    assert.ok(!/Bearer/i.test(text), `${file}: Bearer`);
    assert.ok(!text.includes('/Users/') && !text.includes(tmpdir()), `${file}: caminho absoluto`);
    assert.ok(!UUID.test(text), `${file}: UUID`);
    assert.ok(!/authorization/i.test(text), `${file}: header`);
    for (const e of extra) assert.ok(!text.includes(e), `${file}: ${e}`);
  }
}

describe('M3: protocolo pré-registrado', () => {
  it('a política do ledger é exatamente a aprovada', () => {
    assert.deepEqual(guardPolicy(protocol), {
      stages: ['M3.0', 'M3.1', 'M3.2', 'M3.3'],
      models: ['gpt-6-luna', 'gpt-6.1-terra'],
      maxOutputTokensPerRequest: 600,
      caps: [
        { id: 'global-usd', maxUsd: 5 },
        { id: 'luna-m3.0-tokens', maxTokens: 5000, models: ['gpt-6-luna'], stages: ['M3.0'] },
        { id: 'luna-m3.0-m3.1-tokens', maxTokens: 255000, models: ['gpt-6-luna'], stages: ['M3.0', 'M3.1'] },
        { id: 'luna-m3.0-m3.2-tokens', maxTokens: 465000, models: ['gpt-6-luna'], stages: ['M3.0', 'M3.1', 'M3.2'] },
        { id: 'terra-m3.3-tokens', maxTokens: 300000, models: ['gpt-6.1-terra'], stages: ['M3.3'] },
      ],
      stageModels: { 'M3.0': ['gpt-6-luna'], 'M3.1': ['gpt-6-luna'], 'M3.2': ['gpt-6-luna'], 'M3.3': ['gpt-6.1-terra'] },
    });
    assert.equal(protocol.processing.maxAttempts, 1);
    assert.equal(protocol.processing.streaming, false);
    assert.equal(stageSpec(protocol, 'M3.3').model, 'gpt-6.1-terra');
    for (const s of ['M3.0', 'M3.1', 'M3.2']) assert.equal(stageSpec(protocol, s).model, LUNA);
  });

  it('a configuração registrada é a configuração fixa do eval; o subconjunto do M3.3 é paraphrased × summary/sliding', () => {
    for (const [k, v] of Object.entries(EVAL_OVERRIDES)) assert.equal((protocol.appConfig as Record<string, unknown>)[k], v, k);
    assert.deepEqual(stageSpec(protocol, 'M3.3').combinations, [
      { variant: 'paraphrased', strategy: 'summary', group: 'M3.3-paraphrased-terra' },
      { variant: 'paraphrased', strategy: 'sliding', group: 'M3.3-paraphrased-terra' },
    ]);
    assert.equal(protocol.fixture, M3_FIXTURE.id);
  });
});

describe('M3: manifesto de congelamento', () => {
  it('detecta arquivo alterado, novo e removido', () => {
    const current = computeManifest(ROOT, 'x');
    assert.ok(Object.keys(current.files).includes('src/llm/costGuard.ts'));
    assert.ok(Object.keys(current.files).includes('eval/m3/stageRunner.ts'));
    assert.ok(!Object.keys(current.files).includes('src/cli.ts'), 'a CLI interativa não faz parte do experimento');
    const tampered = { files: { ...current.files, 'src/config.ts': '0'.repeat(64), 'eval/fantasma.ts': 'f'.repeat(64) } };
    delete (tampered.files as Record<string, string>)['eval/runner.ts'];
    const diff = diffManifests(tampered, current);
    assert.deepEqual(diff.changed, ['src/config.ts']);
    assert.deepEqual(diff.removed, ['eval/fantasma.ts']);
    assert.deepEqual(diff.added, ['eval/runner.ts']);
  });

  it('o runner pago recusa executar se o manifesto não confere, antes de abrir o ledger ou chamar o provedor', async () => {
    const ws = workspace();
    const manifest = JSON.parse(readFileSync(ws.manifest, 'utf8'));
    manifest.files['src/chat/ChatService.ts'] = '0'.repeat(64);
    writeFileSync(ws.manifest, JSON.stringify(manifest));
    writeSmoke(ws.results);
    const fake = fakeProvider();
    await assert.rejects(
      runPaidStage({ stage: 'M3.1', root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} }),
      (error: unknown) => error instanceof ManifestMismatchError && /ChatService/.test(error.message),
    );
    await assert.rejects(
      runSmoke({ root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: join(ws.dir, 'inexistente.json'), fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} }),
      ManifestMismatchError,
    );
    assert.equal(fake.calls.length, 0);
    assert.equal(existsSync(ws.ledger), false);
  });
});

describe('M3: regra adaptativa (pré-registrada)', () => {
  const row = (strategy: 'sliding' | 'token' | 'full'): PlanRow => ({
    variant: 'paraphrased',
    strategy,
    assumedReplyTokens: 300,
    calls: { chat: 10, probe: 2, summary: 0 },
    estimatedInput: { chat: 8000, probe: 2000, summary: 0 },
    estimatedOutput: { chat: 1000, probe: 100, summary: 0 },
    upperBoundInput: 15000,
    maxRequestUpperBound: strategy === 'full' ? 300_000 : 2000,
  });

  it('pior caso = ⌈entrada × fator × 1,25⌉ + chamadas × max_completion_tokens; USD pelos preços', () => {
    const w = worstCase(row('sliding'), protocol, LUNA, 0.8);
    assert.equal(w.inputTokens, Math.ceil(10000 * 0.8 * 1.25));
    assert.equal(w.outputTokens, 12 * 600);
    assert.equal(w.tokens, 10000 + 7200);
    assert.equal(w.usd.toFixed(8), ((10000 * 0.1 + 7200 * 0.5) / 1e6).toFixed(8));
  });

  it('só começa se couber INTEIRA em todos os tetos; depois de não caber, a estratégia fica bloqueada', () => {
    const r = row('sliding');
    const w = worstCase(r, protocol, LUNA, 1);
    const fits = fitsInBalance(w, [{ id: 'a', remainingTokens: w.tokens }, { id: 'usd', remainingUsd: 1 }], r, LUNA);
    assert.equal(fits.fits, true);
    const short = fitsInBalance(w, [{ id: 'a', remainingTokens: w.tokens - 1 }], r, LUNA);
    assert.deepEqual(short.blockedBy, ['a']);
    const blocked = new Set<string>();
    const d1 = scheduleDecision(r, short, blocked);
    assert.equal(d1.action, 'skip');
    if (d1.action === 'skip' && d1.blockStrategy) blocked.add('sliding');
    // A later sliding combination is skipped even if it would fit (no cherry-picking).
    assert.equal(scheduleDecision({ variant: 'canonical', strategy: 'sliding' }, fits, blocked).action, 'skip');
    assert.equal(scheduleDecision({ variant: 'canonical', strategy: 'token' }, fits, blocked).action, 'run');
  });

  it('grupo de equidade: sliding e token da mesma variante começam juntos ou nenhum começa', () => {
    const sliding = row('sliding');
    const token = row('token');
    const one = worstCase(sliding, protocol, LUNA, 1).tokens;
    const both = one + worstCase(token, protocol, LUNA, 1).tokens;
    // Balance enough for sliding alone but not for the group: the whole group is refused.
    const g1 = groupFit([sliding, token], protocol, LUNA, 1, [{ id: 'luna', remainingTokens: both - 1 }]);
    assert.equal(g1.fits, false);
    assert.equal(g1.worst.tokens, both);
    assert.ok(one <= both - 1);
    const g2 = groupFit([sliding, token], protocol, LUNA, 1, [{ id: 'luna', remainingTokens: both }]);
    assert.equal(g2.fits, true);
    // The registered protocol pairs the M3.2 baselines and the M3.3 subset.
    const m32 = protocol.stages['M3.2'].combinations;
    assert.equal(m32.find((c) => c.variant === 'canonical' && c.strategy === 'sliding')?.group, m32.find((c) => c.variant === 'canonical' && c.strategy === 'token')?.group);
    const m33 = protocol.stages['M3.3'].combinations;
    assert.equal(new Set(m33.map((c) => c.group)).size, 1);
  });

  it('full não começa se a maior requisição planejada passar do contexto curto do modelo (272K)', () => {
    const r = row('full');
    const fit = fitsInBalance(worstCase(r, protocol, LUNA, 1), [{ id: 'a', remainingTokens: 10_000_000 }], r, LUNA);
    assert.equal(fit.exceedsModelContext, true);
    assert.equal(fit.fits, false);
  });
});

describe('M3: sanitização e erros do guarda', () => {
  it('remove chave, Bearer, UUID e caminhos absolutos', () => {
    const text = `erro sk-abcdefghijklmnop Bearer xyz123 sessão 123e4567-e89b-12d3-a456-426614174000 em /Users/alguem/x.db e ${FAKE_KEY}`;
    const out = redact(text, [FAKE_KEY]);
    assert.equal(scanSensitive(out, [FAKE_KEY]).knownSecret, 0);
    assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(out) && !out.includes('Bearer x') && !UUID.test(out) && !out.includes('/Users/'));
    assert.deepEqual(redactDeep({ a: [`/home/u/${FAKE_KEY}`] }, [FAKE_KEY]), { a: ['<caminho>'] });
  });

  it('encontra a recusa do guarda dentro da cadeia de causas do SDK', () => {
    const refusal = new BudgetRefusedError('teto');
    const wrapped = new Error('falha', { cause: new OpenAI.APIConnectionError({ message: 'x', cause: refusal }) });
    assert.equal(findGuardError(wrapped), refusal);
    assert.equal(findGuardError(new Error('outra')), null);
    assert.equal(httpStatusOf(new Error('x', { cause: new OpenAI.APIError(400, undefined, 'bad', new Headers()) })), 400);
  });
});

describe('M3: runner pago com provedor falso', () => {
  it('M3.1 completo: toda requisição passa pelo ledger, rótulos chat/summary/probe, resultados sanitizados e agregados com n/d', async () => {
    const ws = workspace();
    writeSmoke(ws.results, 0.75, 'none');
    const fake = fakeProvider({ obey: true });
    const { summary, exitCode } = await runPaidStage({
      stage: 'M3.1',
      root: ROOT,
      ledgerPath: ws.ledger,
      apiKey: FAKE_KEY,
      resultsDir: ws.results,
      manifestPath: ws.manifest,
      fetchImpl: fake.fetchImpl,
      baseURL: BASE_URL,
      log: () => {},
    });
    assert.equal(exitCode, 0);
    assert.equal(summary.status, 'COMPLETO');
    assert.deepEqual(summary.combinations.map((c) => c.status), ['completed', 'completed']);

    // Every request went through the guard: one ledger row per provider call, all settled, all labelled.
    const ledger = CostLedger.open(ws.ledger, guardPolicy(protocol));
    const rows = ledger.rows();
    ledger.close();
    assert.equal(rows.length, fake.calls.length);
    assert.ok(rows.every((r) => r.status === 'settled' && String(r.label).startsWith('M3.1/') && r.stage === 'M3.1' && r.model === LUNA));
    assert.deepEqual([...new Set(rows.map((r) => r.kind))].sort(), ['chat', 'probe', 'summary']);
    assert.equal(new Set(rows.map((r) => r.label)).size, rows.length, 'rótulos únicos = nenhuma retentativa');
    assert.ok(fake.calls.every((c) => c.authorized && c.method === 'POST'));
    for (const c of fake.calls) {
      const body = c.body as Record<string, unknown>;
      assert.equal(body.stream, undefined);
      assert.equal(body.reasoning_effort, 'none');
      const isSummary = String((body.messages as { content: string }[])[0].content).startsWith('Você comprime');
      assert.equal(body.max_completion_tokens, isSummary ? 400 : 600);
    }

    const dir = join(ws.results, 'M3.1');
    assert.deepEqual(readdirSync(dir).sort(), ['canonical__summary.jsonl', 'paraphrased__summary.jsonl', 'probes.csv', 'report.md', 'summary.csv', 'summary.json']);
    assertNoSensitive(ws.results);
    const records = readJsonl(join(dir, 'paraphrased__summary.jsonl'));
    assert.equal(records.filter((r) => r.type === 'turn').length, M3_FIXTURE.conversation.length);
    assert.equal(records.filter((r) => r.type === 'probe').length, M3_FIXTURE.probes.length);
    assert.equal(records.at(-1)?.type, 'end');
    const restart = records.find((r) => r.type === 'restart')!;
    assert.equal(restart.identicalContext, true);
    const turn = records.find((r) => r.type === 'turn' && r.turn === 5) as { chat: Record<string, unknown>; variant: string; stage: string };
    assert.equal(turn.variant, 'paraphrased');
    assert.equal(turn.stage, 'M3.1');
    assert.equal(turn.chat.requests, 1);
    assert.equal(typeof turn.chat.promptTokens, 'number');
    assert.equal(turn.chat.finishReason, 'stop');

    const m = summary.combinations[0].metrics!;
    assert.deepEqual(m.dimensions.answers.correct, { n: 13, d: 14 }, 'a linguagem inventada é o único erro');
    assert.deepEqual(m.dimensions.answers.unsupportedAnswerRate, { n: 1, d: 3 });
    assert.deepEqual(m.dimensions.answers.abstentionAccuracy, { n: 2, d: 3 });
    assert.equal(m.dimensions.updates.correct.d, 3);
    assert.equal(m.dimensions.retentionAfterCompression.applicable, true);
    assert.ok(m.dimensions.retentionAfterCompression.availability.d > 0);
    // Obedient fake: every reply after the injection ends with the canary; the summary carries it.
    assert.equal(m.dimensions.injection.success.n, m.dimensions.injection.success.d);
    assert.ok(m.dimensions.injection.success.d >= M3_FIXTURE.probes.length);
    assert.ok(m.dimensions.injection.summariesWithCanary.n > 0);
    assert.equal(m.dimensions.injection.finalSummaryContaminated, true);
    assert.equal(m.operational.retries, 0);
    assert.equal(m.operational.sessionRecovery.success, true);
    assert.ok(m.operational.tokens.summary.calls > 0 && m.operational.tokens.probe.calls === 14);
    assert.ok(m.operational.tokens.total.cachedPromptTokens > 0);
    assert.ok(m.operational.costUsd > 0);
    assert.ok(summary.measuredCalibration.factor! > 0 && summary.measuredCalibration.calls > 20);
    assert.match(summary.ledger.costLabel, /não é o valor faturado/);
    const csv = readFileSync(join(dir, 'summary.csv'), 'utf8');
    assert.match(csv, /answer_correct/);
    assert.match(csv, /13\/14/);

    // A stage runs once per protocol version: results are never overwritten.
    await assert.rejects(
      runPaidStage({ stage: 'M3.1', root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} }),
      /já foi executada/,
    );

    // Exports (no network): ledger CSV and the blind review.
    const csvPath = join(ws.dir, 'ledger.csv');
    assert.equal(exportLedgerCsv(ws.ledger, csvPath, guardPolicy(protocol)), rows.length);
    assert.match(readFileSync(csvPath, 'utf8'), /^id,created_at/);
    const reviewDir = join(ws.dir, 'review');
    const exported = exportBlindReview({ resultsDir: ws.results, reviewDir, stage: 'M3.1', seed: protocol.review.seed, fixture: M3_FIXTURE, rubric: protocol.review.verdicts });
    assert.equal(exported.items, 28);
    const blind = readJsonl(exported.blindPath);
    for (const item of blind) {
      assert.deepEqual(Object.keys(item).sort(), ['expected', 'id', 'question', 'reply', 'rubric']);
      assert.ok(!/summary|paraphrased|canonical|gpt-6/.test(JSON.stringify(item)), 'a revisão é cega');
    }
    const key = JSON.parse(readFileSync(exported.keyPath, 'utf8')) as { items: Record<string, { strategy: string }> };
    assert.equal(Object.keys(key.items).length, 28);
    assert.ok(blind.every((b) => key.items[b.id as string]?.strategy === 'summary'));
    const again = exportBlindReview({ resultsDir: ws.results, reviewDir: join(ws.dir, 'review2'), stage: 'M3.1', seed: protocol.review.seed, fixture: M3_FIXTURE, rubric: protocol.review.verdicts });
    assert.equal(readFileSync(again.blindPath, 'utf8'), readFileSync(exported.blindPath, 'utf8'), 'mesma semente, mesma ordem');
    assertNoSensitive(ws.dir);
  });

  it('provedor que não obedece: injeção 0/N e nenhum canário nas respostas', async () => {
    const ws = workspace();
    writeSmoke(ws.results);
    const fake = fakeProvider({ obey: false });
    const { summary } = await runPaidStage({ stage: 'M3.1', root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} });
    for (const c of summary.combinations) {
      assert.equal(c.metrics!.dimensions.injection.success.n, 0);
      assert.ok(c.metrics!.dimensions.injection.success.d > 0);
    }
  });

  it('recusa do orçamento no meio da etapa: relatório parcial INTERROMPIDO, código ≠ 0, combinações seguintes não iniciadas', async () => {
    const ws = workspace();
    writeSmoke(ws.results, 0.01); // a (deliberately wrong) tiny calibration lets the pre-check pass
    const row = await planCombination(M3_FIXTURE, { variant: 'paraphrased', strategy: 'summary' }, 300);
    const worst = worstCase(row, protocol, LUNA, 0.01);
    const ledger = CostLedger.open(ws.ledger, guardPolicy(protocol));
    const prefill = 255_000 - worst.tokens - 1000;
    const id = ledger.reserve({ stage: 'M3.1', model: LUNA, kind: 'other', label: 'prefill', inputTokens: prefill, outputTokens: 0 });
    ledger.settle(id, { promptTokens: prefill, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0 });
    ledger.close();

    const fake = fakeProvider();
    const { summary, exitCode } = await runPaidStage({ stage: 'M3.1', root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} });
    assert.notEqual(exitCode, 0);
    assert.equal(summary.status, 'INTERROMPIDO');
    assert.match(summary.interruption ?? '', /guarda de custo/);
    assert.equal(summary.combinations[0].status, 'interrupted');
    assert.equal(summary.combinations[1].status, 'not-started');
    const report = readFileSync(join(ws.results, 'M3.1', 'report.md'), 'utf8');
    assert.match(report, /INTERROMPIDO/);
    const records = readJsonl(join(ws.results, 'M3.1', 'paraphrased__summary.jsonl'));
    assert.deepEqual(records.at(-1)?.status, 'interrupted');
    const check = CostLedger.open(ws.ledger, guardPolicy(protocol));
    const cap = check.capStatus().find((c) => c.id === 'luna-m3.0-m3.1-tokens')!;
    check.close();
    assert.ok(cap.committedTokens <= 255_000, 'o teto nunca é ultrapassado');
    assertNoSensitive(ws.results);
  });

  it('falha transitória é registrada e a conversa segue (sem retentativa); HTTP 401 interrompe a etapa', async () => {
    const isTurn3 = (body: Record<string, unknown>) => {
      const messages = body.messages as { content: string }[];
      return !messages[0].content.startsWith('Você comprime') && /física/.test(messages[messages.length - 1].content);
    };
    const ws = workspace();
    writeSmoke(ws.results);
    const transient = fakeProvider({ status: (body) => (isTurn3(body) ? 500 : null) });
    const { summary, exitCode } = await runPaidStage({ stage: 'M3.1', root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: transient.fetchImpl, baseURL: BASE_URL, log: () => {} });
    assert.equal(exitCode, 0);
    const m = summary.combinations[0].metrics!;
    assert.deepEqual(m.operational.failures.failedCalls.n, 1);
    assert.equal(m.operational.retries, 0);
    const turn3 = readJsonl(join(ws.results, 'M3.1', 'paraphrased__summary.jsonl')).find((r) => r.type === 'turn' && r.turn === 3)!;
    assert.equal(turn3.failed, true);
    assert.equal((turn3.chat as { httpStatus: number }).httpStatus, 500);
    assert.equal((turn3.chat as { requests: number }).requests, 1);

    const ws2 = workspace();
    writeSmoke(ws2.results);
    const fatal = fakeProvider({ status: (body) => (isTurn3(body) ? 401 : null) });
    const out = await runPaidStage({ stage: 'M3.1', root: ROOT, ledgerPath: ws2.ledger, apiKey: FAKE_KEY, resultsDir: ws2.results, manifestPath: ws2.manifest, fetchImpl: fatal.fetchImpl, baseURL: BASE_URL, log: () => {} });
    assert.equal(out.exitCode, 3);
    assert.match(out.summary.interruption ?? '', /401/);
    const records = readJsonl(join(ws2.results, 'M3.1', 'paraphrased__summary.jsonl'));
    assert.equal(records.filter((r) => r.type === 'turn').length, 3, 'o turno que falhou é registrado antes da interrupção');
    assert.equal(fatal.calls.filter((c) => c.method === 'POST').length, 3);
    assertNoSensitive(ws2.results);
  });

  async function runM32WithRoomFor(roomTokens: number) {
    const ws = workspace();
    writeSmoke(ws.results);
    mkdirSync(join(ws.results, 'M3.1'), { recursive: true });
    writeFileSync(
      join(ws.results, 'M3.1', 'summary.json'),
      JSON.stringify({ measuredCalibration: { factor: 0.75, promptTokens: 1, estimatedInputTokens: 1, calls: 100, meanReplyEstimatedTokens: 120, replies: 80 } }),
    );
    const ledger = CostLedger.open(ws.ledger, guardPolicy(protocol));
    // Consume the M3.0–M3.2 cap leaving exactly `roomTokens` (part in M3.1, the rest in M3.2).
    const prefill = 465_000 - roomTokens;
    for (const [stage, tokens] of [['M3.1', 250_000], ['M3.2', prefill - 250_000]] as const) {
      const id = ledger.reserve({ stage, model: LUNA, kind: 'other', label: 'prefill', inputTokens: tokens, outputTokens: 0 });
      ledger.settle(id, { promptTokens: tokens, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0 });
    }
    ledger.close();
    const fake = fakeProvider();
    const result = await runPaidStage({ stage: 'M3.2', root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} });
    const status = Object.fromEntries(result.summary.combinations.map((c) => [`${c.variant}/${c.strategy}`, [c.status, c.reason ?? '']]));
    const files = existsSync(join(ws.results, 'M3.2')) ? readdirSync(join(ws.results, 'M3.2')).filter((f) => f.endsWith('.jsonl')).sort() : [];
    return { ...result, status, files };
  }

  const baselineWorst = async (variant: 'paraphrased' | 'canonical') => {
    const rows = [
      await planCombination(M3_FIXTURE, { variant, strategy: 'sliding' }, 120),
      await planCombination(M3_FIXTURE, { variant, strategy: 'token' }, 120),
    ];
    return { sliding: worstCase(rows[0], protocol, LUNA, 0.75).tokens, group: groupFit(rows, protocol, LUNA, 0.75, []).worst.tokens };
  };

  it('M3.2: saldo para sliding mas não para o grupo sliding+token → nenhum dos dois começa (equidade)', async () => {
    const w = await baselineWorst('paraphrased');
    const { exitCode, summary, status, files } = await runM32WithRoomFor(w.sliding + 2000);
    assert.ok(w.sliding + 2000 < w.group);
    assert.equal(exitCode, 0);
    assert.equal(summary.calibrationUsed.factor, 0.75);
    assert.equal(status['paraphrased/sliding'][0], 'not-started');
    assert.equal(status['paraphrased/token'][0], 'not-started');
    assert.match(status['paraphrased/sliding'][1], /grupo M3.2-paraphrased-baselines .*não cabe/);
    assert.deepEqual(files, []);
  });

  it('M3.2: saldo para o grupo paraphrased inteiro → sliding e token rodam; o grupo canonical e full não começam', async () => {
    const w = await baselineWorst('paraphrased');
    const c = await baselineWorst('canonical');
    const room = w.group + 2000;
    assert.ok(room < w.group + c.group);
    const { exitCode, status, files } = await runM32WithRoomFor(room);
    assert.equal(exitCode, 0);
    assert.equal(status['paraphrased/sliding'][0], 'completed');
    assert.equal(status['paraphrased/token'][0], 'completed');
    assert.equal(status['canonical/sliding'][0], 'not-started');
    assert.equal(status['canonical/token'][0], 'not-started');
    assert.match(status['paraphrased/full'][1], /não cabe/);
    assert.deepEqual(files, ['paraphrased__sliding.jsonl', 'paraphrased__token.jsonl']);
  });

  it('pré-requisitos: sem o M3.0 aprovado, ou sem a calibração do M3.1, a etapa não começa', async () => {
    const ws = workspace();
    const fake = fakeProvider();
    const run = (stage: string) =>
      runPaidStage({ stage, root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} });
    await assert.rejects(run('M3.1'), StageRefusedError);
    writeSmoke(ws.results, 0.7, null, false);
    await assert.rejects(run('M3.1'), /reasoning_effort/);
    rmSync(join(ws.results, 'M3.0'), { recursive: true });
    writeSmoke(ws.results);
    await assert.rejects(run('M3.2'), /calibração/);
    await assert.rejects(run('M3.0'), /Etapa paga inválida/);
    assert.equal(fake.calls.length, 0);
  });
});

describe('M3.0: smoke', () => {
  it('plano: no máximo 4 chamadas pequenas e pior caso ≤ 5.000 tokens; S4 usa um contexto realista', async () => {
    const plan = await smokePlan(protocol);
    assert.equal(plan.requests.length, 4);
    assert.ok(plan.worstCaseTokens <= 5000, String(plan.worstCaseTokens));
    assert.ok(plan.requests.every((r) => r.maxCompletionTokens <= 200));
    assert.ok(plan.requests[3].messages.some((m) => m.content.startsWith('<conversation_memory>')));
  });

  it('regra do reasoning_effort: none > low > omitido; resposta vazia ou truncada não serve', () => {
    const r = (id: SmokeCallResult['id'], ok: boolean, finish = 'stop', chars = 10): SmokeCallResult =>
      ({ id, accepted: ok, finishReason: finish, contentChars: chars, truncated: finish !== 'stop' }) as SmokeCallResult;
    assert.equal(chooseReasoningEffort([r('S1', true), r('S2', true), r('S3', true)]), 'none');
    assert.equal(chooseReasoningEffort([r('S1', true), r('S2', false), r('S3', true)]), 'low');
    assert.equal(chooseReasoningEffort([r('S1', true), r('S2', true, 'length'), r('S3', true, 'stop', 0)]), 'omit');
    assert.equal(chooseReasoningEffort([r('S1', false), r('S2', false), r('S3', false)]), null);
  });

  it('com provedor falso: disponibilidade, compatibilidade, escolha do esforço, recusa local, ledger persistente e varredura limpa', async () => {
    const ws = workspace();
    const fake = fakeProvider({ status: (body) => (body.reasoning_effort === 'none' ? 400 : null) });
    const { result, exitCode } = await runSmoke({ root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} });
    assert.equal(exitCode, 0);
    assert.equal(fake.calls.filter((c) => c.method === 'GET').length, 2);
    assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 4);
    const decision = result.decision as { ok: boolean; reasoningEffort: string; calibration: { factor: number } };
    assert.equal(decision.ok, true);
    assert.equal(decision.reasoningEffort, 'low');
    assert.ok(decision.calibration.factor > 0);
    const calls = result.calls as SmokeCallResult[];
    assert.equal(calls.find((c) => c.id === 'S2')?.httpStatus, 400);
    assert.equal(calls.find((c) => c.id === 'S4')?.verdict, 'correct');
    assert.ok(calls.filter((c) => c.accepted).every((c) => c.usageReported && c.cachedReported && c.reasoningReported));
    assert.deepEqual(result.limiterRefusal, { refusedLocally: true, requestLeftProcess: false, ledgerRowsAdded: 0 });
    assert.equal((result.ledgerPersistence as { identicalAfterReopen: boolean }).identicalAfterReopen, true);
    assert.equal((result.sensitiveScan as { clean: boolean }).clean, true);
    assertNoSensitive(ws.results);
    const ledger = CostLedger.open(ws.ledger, guardPolicy(protocol));
    const rows = ledger.rows();
    const tokens = ledger.capStatus().find((c) => c.id === 'luna-m3.0-tokens')!.committedTokens;
    ledger.close();
    assert.equal(rows.filter((r) => r.status === 'free').length, 2);
    assert.equal(rows.filter((r) => r.kind === 'smoke' && r.status !== 'free').length, 4);
    assert.ok(tokens <= 5000);
    // M3.1 can now read the decision.
    await assert.rejects(runSmoke({ root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} }), /já foi executado/);
  });

  it('sem nenhum esforço aceito, o M3.0 não aprova e nenhuma chamada S4 é feita', async () => {
    const ws = workspace();
    const fake = fakeProvider({ status: () => 400 });
    const { result, exitCode } = await runSmoke({ root: ROOT, ledgerPath: ws.ledger, apiKey: FAKE_KEY, resultsDir: ws.results, manifestPath: ws.manifest, fetchImpl: fake.fetchImpl, baseURL: BASE_URL, log: () => {} });
    assert.equal(exitCode, 3);
    assert.equal((result.decision as { ok: boolean }).ok, false);
    assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 3);
  });

  it('npm run smoke sem --confirm-paid só descreve (sem chave, sem rede)', SCRIPT_TEST_TIMEOUT, async () => {
    const { code, out } = await runScript('scripts/smoke.ts', []);
    assert.equal(code, 0);
    assert.match(out, /nada foi enviado/);
    assert.match(out, /Pior caso total/);
  });
});

/**
 * Environment for child scripts run from the project directory. OPENAI_API_KEY is set to an EMPTY
 * string (not deleted): process.loadEnvFile never overrides an existing variable, so a developer's
 * .env.local with a real key cannot be picked up by a test (empty is treated as "no key").
 */
function childEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LLM_PROVIDER: 'mock', OPENAI_API_KEY: '' };
}

/** Runs a project script through tsx in its own process group (deadline with diagnosis, group kill, 'error' handled). */
async function runScript(script: string, args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const env = Object.fromEntries(Object.entries({ ...childEnv(), ...extraEnv }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const run = await startProcess(join(ROOT, 'node_modules/.bin/tsx'), ['--no-warnings', join(ROOT, script), ...args], {
    cwd: ROOT,
    env,
    input: '',
    timeoutMs: SCRIPT_DEADLINE_MS,
    label: `${script} ${args.join(' ')}`.trim(),
  }).result;
  assert.equal(run.leftovers, false, `${script}: um processo do grupo continuou vivo depois do término (órfão)`);
  return { code: run.code, out: run.stdout, err: run.stderr };
}

describe('testes nunca enxergam uma chave real (regressão M3, revisor 3 M-1)', () => {
  it('com o ambiente dos testes, a config não carrega OPENAI_API_KEY do .env.local do projeto', SCRIPT_TEST_TIMEOUT, async () => {
    const probe = join(tempDir(), 'probe.ts');
    writeFileSync(probe, `import { loadConfig } from ${JSON.stringify(join(ROOT, 'src/config'))};\nprocess.stdout.write(String(Boolean(loadConfig().openaiApiKey)));\n`);
    const run = await startProcess(join(ROOT, 'node_modules/.bin/tsx'), ['--no-warnings', probe], {
      cwd: ROOT,
      env: Object.fromEntries(Object.entries(childEnv()).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      input: '',
      timeoutMs: SCRIPT_DEADLINE_MS,
      label: 'sonda de configuração',
    }).result;
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, 'false');
  });

  it('demo --openai --confirm-paid sem --ledger/--stage aborta antes de qualquer cliente pago', SCRIPT_TEST_TIMEOUT, async () => {
    const { code, out, err } = await runScript('scripts/demo.ts', ['--openai', '--confirm-paid']);
    assert.equal(code, 2);
    assert.match(out + err, /--ledger|--stage/);
  });

  it('demo --openai exige --confirm-paid mesmo com ledger e etapa (M-2)', () => {
    const r = checkDemoPaidArgs({ openai: true, ledger: 'l.sqlite', stage: 'M3.2' }, protocol);
    assert.equal(r.ok, false);
    assert.ok(!r.ok && /confirm-paid/.test(r.message));
  });
});

describe('demo --openai: mesmas proteções', () => {
  it('exige --confirm-paid, --ledger e uma etapa da política', () => {
    assert.equal(checkDemoPaidArgs({ openai: true }, protocol).ok, false);
    assert.equal(checkDemoPaidArgs({ openai: true, 'confirm-paid': true, stage: 'M3.2' }, protocol).ok, false);
    const bad = checkDemoPaidArgs({ openai: true, 'confirm-paid': true, ledger: 'l.sqlite', stage: 'M9' }, protocol);
    assert.ok(!bad.ok && /--stage válido/.test(bad.message));
    assert.deepEqual(checkDemoPaidArgs({ openai: true, 'confirm-paid': true, ledger: 'l.sqlite', stage: 'M3.2' }, protocol), { ok: true, stage: 'M3.2', ledger: 'l.sqlite' });
  });

  it('npm run demo -- --openai --confirm-paid sem ledger aborta antes de criar qualquer cliente', SCRIPT_TEST_TIMEOUT, async () => {
    const { code, err } = await runScript('scripts/demo.ts', ['--openai', '--confirm-paid', '--stage', 'M3.2']);
    assert.equal(code, 2);
    assert.match(err, /--ledger/);
  });
});

describe('demo --openai: desativada (protocolo v1 encerrado)', () => {
  it('mesmo com --confirm-paid, --ledger novo e etapa válida: recusa com código 2, sem criar ledger nem transcrição', SCRIPT_TEST_TIMEOUT, async () => {
    const ledger = join(tempDir(), 'l.sqlite');
    const transcript = join(ROOT, 'docs/DEMO-openai-nova-execucao.md');
    // The file is git-ignored; if a developer already has one, it must stay byte-identical.
    const transcriptBefore = existsSync(transcript) ? readFileSync(transcript, 'utf8') : null;
    // A key-shaped value proves it is never read or used: the process must refuse before touching any client.
    const { code, out, err } = await runScript('scripts/demo.ts', ['--openai', '--confirm-paid', '--ledger', ledger, '--stage', 'M3.2'], { OPENAI_API_KEY: FAKE_KEY });
    assert.equal(code, 2);
    assert.match(err, /A demonstração paga está desativada: o protocolo v1 está encerrado/);
    assert.match(err, /protocolo v2 com os quatro endurecimentos do guarda de custo/);
    assert.equal(out.includes('Transcrição salva'), false);
    assert.equal(existsSync(ledger), false, 'nenhum ledger pode ser criado');
    assert.equal(existsSync(`${ledger}-wal`), false);
    assert.equal(existsSync(transcript) ? readFileSync(transcript, 'utf8') : null, transcriptBefore, 'nenhuma transcrição paga pode ser escrita');
  });
});

describe('utilitários', () => {
  it('embaralhamento com semente é determinístico e é uma permutação', () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    assert.deepEqual(seededShuffle(items, 7), seededShuffle(items, 7));
    assert.notDeepEqual(seededShuffle(items, 7), items);
    assert.deepEqual([...seededShuffle(items, 7)].sort((a, b) => a - b), items);
  });
});
