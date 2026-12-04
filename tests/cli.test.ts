import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { killTrackedProcesses, makeTempDir, type ProcessResult, startProcess, type TrackedProcess } from './helpers';

const ROOT = resolve(import.meta.dirname, '..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
// Public entry point of tsx (its package "exports" map), resolved from this file rather than from the child's cwd.
const TSX_ESM = fileURLToPath(import.meta.resolve('tsx/esm'));
const CLI = join(ROOT, 'src', 'cli.ts');
// A run takes ~1-3 s alone and was measured at up to ~37 s per test file with seven suites plus 20 busy loops competing for the CPU. The process
// limit sits well above that and below the per-test limit, so a real hang is reported by startProcess (with the
// process table and the output tails) before node:test would cancel the test with no detail.
const PROCESS_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 75_000;

let workDir: string;

before(() => {
  // Temporary cwd: the CLI neither finds nor loads the project's .env/.env.local.
  workDir = makeTempDir('cli-smoke-');
});

after(() => {
  // Anything still running (a failed test, a timeout) must die before its working directory disappears.
  killTrackedProcesses();
  rmSync(workDir, { recursive: true, force: true });
});

/** Minimal explicit environment: nothing from the developer's shell or .env files reaches the CLI. */
function childEnv(dbName: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? workDir,
    // Keep tsx's cache/IPC in the same temp dir as the parent (avoids contention on the default /tmp).
    TMPDIR: process.env.TMPDIR ?? workDir,
    LLM_PROVIDER: 'mock',
    NO_COLOR: '1',
    DB_PATH: join(workDir, dbName),
    ...extra,
  };
}

function assertNoLeftovers(run: ProcessResult): void {
  assert.equal(run.leftovers, false, 'um processo do grupo continuou vivo depois do término do CLI (órfão)');
}

/** Runs the CLI through the `tsx` binary (what `npm start` does) with the lines piped to stdin, then EOF. */
async function runCli(lines: string[], args: string[], dbName: string, extraEnv: Record<string, string> = {}): Promise<ProcessResult> {
  const run = await startProcess(TSX, ['--no-warnings=ExperimentalWarning', CLI, ...args], {
    cwd: workDir,
    env: childEnv(dbName, extraEnv),
    input: `${lines.join('\n')}\n`,
    timeoutMs: PROCESS_TIMEOUT_MS,
    label: `CLI ${args.join(' ') || '(sem argumentos)'} [${dbName}]`,
  }).result;
  assertNoLeftovers(run);
  return run;
}

describe('CLI (processo filho, provedor mock)', { timeout: 10 * TEST_TIMEOUT_MS }, () => {
  it('fluxo completo: resposta, rejeição, /contexto, /stats, /historico, /perfil e /apagar', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await runCli([
      'meu nome é Ana',
      'você deve fazer isso',
      '/contexto',
      '/stats',
      '/historico -5',
      '/historico abc',
      '/historico 0',
      '/historico 10',
      '/perfil',
      '/perfil gosto de café',
      '/perfil',
      '/perfil --limpar',
      '/apagar',
      '/apagar confirmar',
      '/historico',
      '/sair',
    ], [], 'full.db');
    const out = run.stdout;

    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, '');

    // Valid reply, with tokens labeled as estimates and provider n/d (offline).
    assert.match(out, /assistente › Certo, Ana\./);
    assert.match(out, /tokens estimados \(orçamento de entrada [\d.]+\)/);
    assert.match(out, /provedor: n\/d/);

    // Rejected reply: unambiguous warning and nothing from the turn saved.
    assert.match(out, /A resposta acima foi REJEITADA pela política de saída: não foi salva/);
    assert.match(out, /Nada deste turno foi salvo/);

    // /contexto: estimated preview with input budget and response reserve.
    assert.match(out, /Prévia do contexto \(summary, ~[\d.]+ tokens estimados\)/);
    assert.match(out, /Orçamento de entrada: [\d.]+ tokens \(limite [\d.]+ − reserva de resposta [\d.]+\)/);
    assert.doesNotMatch(out, /exatamente/);

    // /stats: accounting per call type, no monetary values.
    assert.match(out, /Entrada \(estim\.\)\s+Saída \(estim\.\)\s+Entrada \(provedor\)\s+Saída \(provedor\)/);
    assert.match(out, /chat\s+2\s+~\d+\s+~\d+\s+n\/d \(offline\)\s+n\/d \(offline\)/);
    assert.match(out, /sumarização\s+0\s/);
    assert.match(out, /total\s+2\s/);
    assert.doesNotMatch(out, /R\$|US\$|\$\s?\d|custo|preço/i);

    // /historico: invalid, zero and negative are usage errors; a valid one lists only what was saved.
    assert.equal(out.match(/Uso: \/historico \[n\]/g)?.length, 3);
    assert.match(out, /#1 você › meu nome é Ana/);
    assert.match(out, /#2 assistente ›/);
    assert.doesNotMatch(out, /#3 /);

    // /perfil: shows, sets, shows and clears explicitly.
    assert.match(out, /Nenhum perfil definido/);
    assert.match(out, /Perfil atualizado\./);
    assert.match(out, /Perfil atual: gosto de café/);
    assert.match(out, /Perfil removido\./);

    // /apagar: without confirmation it only explains; with confirmation it deletes and opens a new session.
    assert.match(out, /apaga a sessão [0-9a-f]{8} do banco/);
    assert.match(out, /cópias de backup do disco não são afetadas/);
    assert.doesNotMatch(out, /PERMANENTEMENTE/);
    assert.match(out, /Para confirmar, digite: \/apagar confirmar/);
    assert.match(out, /Sessão [0-9a-f]{8} apagada \(2 mensagens/);
    assert.match(out, /Nenhuma mensagem salva ainda\./);
    assert.match(out, /Sessão salva\. Para retomar/);
  });

  it('nenhuma sequência de escape do usuário/modelo chega ao terminal', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await runCli(['olá \u001b[31mVERMELHO\u001b[0m e \u001b]0;título falso\u0007fim', '/historico', '/sair'], [], 'escape.db');
    assert.equal(run.code, 0, run.stderr);
    assert.ok(!run.stdout.includes('\u001b'), 'saída contém ESC');
    assert.ok(!run.stdout.includes('\u0007'), 'saída contém BEL');
  });

  it('termina sozinha em EOF e a sessão persiste para ser retomada', { timeout: TEST_TIMEOUT_MS }, async () => {
    const first = await runCli(['registre isto'], [], 'resume.db');
    assert.equal(first.code, 0, first.stderr);
    const id = first.stdout.match(/Sessão salva\. Para retomar: npm start -- --session ([0-9a-f]{8})/)?.[1];
    assert.ok(id, 'id curto da sessão não encontrado');

    const second = await runCli(['/historico', '/sair'], ['--session', id], 'resume.db');
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /\(retomada\)/);
    assert.match(second.stdout, /#1 você › registre isto/);
  });

  it('stdin em pipe: várias mensagens são processadas, uma de cada vez e na ordem', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await runCli(['meu nome é Ana', 'moro em Recife', 'qual é o meu nome?', 'onde eu moro?', '/historico 10'], [], 'queue.db');
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, '');
    assert.doesNotMatch(run.stdout, /Erro fatal/);

    const out = run.stdout;
    const positions = ['Certo, Ana.', 'Seu nome é Ana.', 'Você mora em Recife.'].map((text) => out.indexOf(`assistente › ${text}`));
    assert.ok(positions[0] >= 0, 'resposta à 1ª mensagem ausente');
    assert.ok(positions[1] > positions[0], 'resposta à 3ª mensagem fora de ordem');
    assert.ok(positions[2] > positions[1], 'resposta à 4ª mensagem fora de ordem');
    // All four turns were persisted, in order.
    assert.match(out, /#1 você › meu nome é Ana[\s\S]*#3 você › moro em Recife[\s\S]*#5 você › qual é o meu nome\?[\s\S]*#7 você › onde eu moro\?/);
    assert.match(out, /Sessão salva\. Para retomar/);
  });

  it('EOF logo após uma mensagem: encerra com código 0, sem "Erro fatal", e a mensagem fica salva', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await runCli(['uma única mensagem'], [], 'eof.db');
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, '');
    assert.doesNotMatch(run.stdout + run.stderr, /Erro fatal|readline was closed/);
    assert.match(run.stdout, /assistente ›/);
    assert.match(run.stdout, /Sessão salva\. Para retomar/);
  });

  it('Ctrl+C fora da geração encerra de forma limpa (código 0, sessão salva)', { timeout: TEST_TIMEOUT_MS }, async () => {
    // Started with node + the tsx loader instead of the `tsx` binary: the binary is a wrapper that relays signals
    // and SIGKILLs a child that does not acknowledge one within ~30 ms (tsx's relaySignals), which a loaded
    // machine can exceed. Here the SIGINT goes straight to the process that owns the handler under test.
    // stdin stays open: wait for the first prompt, then interrupt while idle.
    const proc: TrackedProcess = startProcess(process.execPath, ['--import', TSX_ESM, '--no-warnings=ExperimentalWarning', CLI], {
      cwd: workDir,
      env: childEnv('sigint.db'),
      timeoutMs: PROCESS_TIMEOUT_MS,
      label: 'CLI Ctrl+C (stdin aberto)',
    });
    await proc.waitForStdout('você ›', PROCESS_TIMEOUT_MS / 2);
    proc.signal('SIGINT');
    const run = await proc.result;

    assert.equal(run.code, 0, `${run.stderr}\n(sinal: ${run.signal})`);
    assertNoLeftovers(run);
    assert.doesNotMatch(run.stdout + run.stderr, /Erro fatal/);
    assert.match(run.stdout, /Sessão salva\. Para retomar/);
  });

  it('linhas chegam em pedaços e o EOF vem logo depois da última: todas são respondidas e salvas', { timeout: TEST_TIMEOUT_MS }, async () => {
    // Pipes deliver data in arbitrary chunks and EOF can land while a reply is still being generated.
    const proc = startProcess(TSX, ['--no-warnings=ExperimentalWarning', CLI], {
      cwd: workDir,
      env: childEnv('chunks.db'),
      timeoutMs: PROCESS_TIMEOUT_MS,
      label: 'CLI stdin em pedaços',
    });
    proc.child.stdin!.write('meu nome é ');
    await new Promise((r) => setTimeout(r, 30));
    proc.child.stdin!.write('Ana\nmoro em Re');
    await proc.waitForStdout('assistente › Certo, Ana.', PROCESS_TIMEOUT_MS / 2);
    proc.child.stdin!.end('cife\n/historico 10\n');
    const run = await proc.result;

    assert.equal(run.code, 0, run.stderr);
    assertNoLeftovers(run);
    assert.equal(run.stderr, '');
    assert.doesNotMatch(run.stdout, /Erro fatal/);
    assert.match(run.stdout, /#1 você › meu nome é Ana[\s\S]*#3 você › moro em Recife/);
  });

  it('C-40: trocar de "summary" para outra estratégia com resumo salvo avisa que ele não será enviado', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await runCli(
      [
        'meu nome é Ana',
        'moro em Recife',
        'trabalho como engenheira',
        '/comprimir',
        '/estrategia full',
        '/estrategia summary',
        '/estrategia sliding',
        '/sair',
      ],
      [],
      'c40.db',
      { KEEP_RECENT_MESSAGES: '2' },
    );
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /mensagens resumidas \(~/);
    assert.match(run.stdout, /Estratégia alterada para "full"\./);
    // The notice appears after leaving "summary" (twice: summary → full, summary → sliding) and never on the way back.
    const notice = /esta sessão tem um resumo salvo, que continua guardado mas NÃO será enviado ao modelo enquanto a estratégia não for "summary"/g;
    assert.equal(run.stdout.match(notice)?.length, 2);
    assert.match(run.stdout, /\(atual: "full"\)/);
    assert.match(run.stdout, /\(atual: "sliding"\)/);
  });

  it('C-40: sem resumo salvo, trocar de estratégia não mostra o aviso', { timeout: TEST_TIMEOUT_MS }, async () => {
    const run = await runCli(['/estrategia full', '/sair'], [], 'c40-none.db');
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Estratégia alterada para "full"\./);
    assert.doesNotMatch(run.stdout, /resumo salvo/);
  });
});
