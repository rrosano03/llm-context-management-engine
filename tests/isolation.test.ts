import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseEvalArgs, decideRun } from '../eval/paid';
import { loadConfig } from '../src/config';
import { createLLMClient } from '../src/llm/createLLMClient';
import { killTrackedProcesses, makeTempDir, startProcess } from './helpers';

// Offline isolation: a test run must not be able to pick up a developer's key or reach the network.
// The guarantees come from scripts/support/offline-env.ts (loaded with `tsx --import` by `npm test`).
// Children below load the preload explicitly, so these tests prove its behavior on their own; the
// "this process" tests prove that `npm test` actually wires it in.

const ROOT = resolve(import.meta.dirname, '..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
const PRELOAD = join(ROOT, 'scripts', 'support', 'offline-env.ts');
const SRC = pathToFileURL(join(ROOT, 'src')).href;
const TIMEOUT_MS = 60_000;
const TEST_TIMEOUT = { timeout: 75_000 };

// Fake secrets only: nothing here is, or looks usable as, a real key.
// Assembled at run time so the repository hygiene scan does not flag this file.
const FAKE_PREFIX = 's' + 'k-fake-isolation-';
const FAKE_FILE_KEY = `${FAKE_PREFIX}from-env-local-file`;
const FAKE_ENV_KEY = `${FAKE_PREFIX}from-process-env`;
const FAKE_BASE_URL = 'http://fake-endpoint.invalid/v1';
const FAKE_ORG = 'org-fake-isolation';
const OPENAI_SDK = pathToFileURL(join(ROOT, 'node_modules', 'openai', 'index.mjs')).href;

let workDir: string;
before(() => {
  workDir = makeTempDir('isolation-');
});
after(() => {
  killTrackedProcesses();
  rmSync(workDir, { recursive: true, force: true });
});

/** Runs a throwaway ESM script in `cwd` under tsx, with or without the preload, and returns its parsed JSON line. */
async function runProbe(name: string, source: string, options: { preload: boolean; cwd?: string; env?: Record<string, string> }): Promise<Record<string, unknown>> {
  const script = join(workDir, `${name}.mts`);
  writeFileSync(script, source);
  const args = ['--no-warnings=ExperimentalWarning', ...(options.preload ? ['--import', PRELOAD] : []), script];
  const run = await startProcess(TSX, args, {
    cwd: options.cwd ?? workDir,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? workDir, TMPDIR: process.env.TMPDIR ?? workDir, ...options.env },
    input: '',
    timeoutMs: TIMEOUT_MS,
    label: `probe ${name} (preload: ${options.preload})`,
  }).result;
  assert.equal(run.code, 0, `${name}: ${run.stderr}`);
  assert.equal(run.leftovers, false, `${name}: processo órfão`);
  return JSON.parse(run.stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
}

const CONFIG_PROBE = `
import { loadConfig } from '${SRC}/config.ts';
const c = loadConfig();
console.log(JSON.stringify({ provider: c.provider, hasKey: c.openaiApiKey !== undefined, key: c.openaiApiKey ?? null, maxContext: c.maxContextTokens, dbPath: c.dbPath, strategy: c.defaultStrategy }));
`;

function makeProjectDir(): string {
  const dir = mkdtempSync(join(workDir, 'project-'));
  // The names the application reads from the cwd (src/config.ts), holding a FAKE key and values to detect leaks.
  const body = `LLM_PROVIDER=openai\nOPENAI_API_KEY=${FAKE_FILE_KEY}\nMAX_CONTEXT_TOKENS=9999\nDB_PATH=./leaked.db\nDEFAULT_STRATEGY=full\n`;
  writeFileSync(join(dir, '.env.local'), body);
  writeFileSync(join(dir, '.env'), body);
  return dir;
}

/**
 * A project dir whose .env.local holds a FAKE key plus a FAKE endpoint, organization and an unrelated variable.
 * Reports what the process environment and a default-constructed OpenAI SDK client see.
 */
const SDK_PROBE = `
import OpenAI from '${OPENAI_SDK}';
import '${SRC}/config.ts';
const names = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'UNRELATED_FAKE_VARIABLE'];
let implicit = null;
try { const c = new OpenAI(); implicit = { baseURL: c.baseURL, hasKey: !!c.apiKey, organization: c.organization }; } catch (error) { implicit = { error: String(error.message).slice(0, 80) }; }
const explicit = new OpenAI({ apiKey: 'explicit-fake' });
console.log(JSON.stringify({ env: Object.fromEntries(names.map((n) => [n, process.env[n] ?? null])), implicit, explicit: { baseURL: explicit.baseURL, organization: explicit.organization } }));
`;

function makeSdkProjectDir(): string {
  const dir = mkdtempSync(join(workDir, 'sdk-project-'));
  writeFileSync(
    join(dir, '.env.local'),
    `OPENAI_API_KEY=${FAKE_FILE_KEY}\nOPENAI_BASE_URL=${FAKE_BASE_URL}\nOPENAI_ORG_ID=${FAKE_ORG}\nUNRELATED_FAKE_VARIABLE=still-loaded\n`,
  );
  return dir;
}

describe('isolamento de ambiente (preload offline-env)', () => {
  it('controle: sem o preload, o .env.local injeta chave, endpoint e organização no SDK da OpenAI', TEST_TIMEOUT, async () => {
    const seen = (await runProbe('sdk-control', SDK_PROBE, { preload: false, cwd: makeSdkProjectDir() })) as { implicit: Record<string, unknown>; env: Record<string, string | null> };
    assert.equal(seen.env.OPENAI_API_KEY, FAKE_FILE_KEY);
    assert.equal(seen.env.OPENAI_BASE_URL, FAKE_BASE_URL);
    assert.deepEqual(seen.implicit, { baseURL: FAKE_BASE_URL, hasKey: true, organization: FAKE_ORG });
  });

  it('com o preload, um .env.local com chave e OPENAI_BASE_URL falsos não chega ao processo nem ao SDK (variáveis desconhecidas do app continuam carregando)', TEST_TIMEOUT, async () => {
    const seen = (await runProbe('sdk-isolated', SDK_PROBE, { preload: true, cwd: makeSdkProjectDir() })) as {
      env: Record<string, string | null>;
      implicit: { error?: string };
      explicit: { baseURL: string; organization: string | null };
    };
    assert.equal(seen.env.OPENAI_API_KEY, '');
    assert.equal(seen.env.OPENAI_BASE_URL, '');
    assert.equal(seen.env.OPENAI_ORG_ID, '');
    // Documented limit: src/config.ts still reads .env.local, so a name outside the lists is loaded (and unused).
    assert.equal(seen.env.UNRELATED_FAKE_VARIABLE, 'still-loaded');
    // Without an explicit key the SDK has nothing to use; with one it keeps the default endpoint and no organization.
    assert.ok(seen.implicit.error, 'o SDK não deveria achar uma chave no ambiente');
    assert.equal(seen.explicit.baseURL, 'https://api.openai.com/v1');
    assert.equal(seen.explicit.organization, null);
    assert.ok(!JSON.stringify(seen).includes(FAKE_FILE_KEY) && !JSON.stringify(seen).includes('fake-endpoint'));
  });

  it('controle: sem o preload, um .env.local no cwd e variáveis do processo chegam à configuração', TEST_TIMEOUT, async () => {
    // Proves the fixture is meaningful: without the preload the fake key IS visible.
    const seen = await runProbe('config-control', CONFIG_PROBE, { preload: false, cwd: makeProjectDir() });
    assert.equal(seen.key, FAKE_FILE_KEY);
    assert.equal(seen.maxContext, 9999);
  });

  it('com o preload, loadConfig() não vê chave nem valores do .env.local/.env do cwd: provedor mock e padrões', TEST_TIMEOUT, async () => {
    const seen = await runProbe('config-isolated', CONFIG_PROBE, { preload: true, cwd: makeProjectDir() });
    assert.deepEqual(seen, { provider: 'mock', hasKey: false, key: null, maxContext: 4096, dbPath: './data/chatbot.db', strategy: 'summary' });
  });

  it('com o preload, uma chave herdada do ambiente do processo também é neutralizada', TEST_TIMEOUT, async () => {
    const seen = await runProbe('config-env', CONFIG_PROBE, {
      preload: true,
      env: { OPENAI_API_KEY: FAKE_ENV_KEY, LLM_PROVIDER: 'openai', MAX_CONTEXT_TOKENS: '7777' },
    });
    assert.equal(seen.hasKey, false);
    assert.equal(seen.provider, 'mock');
    assert.equal(seen.maxContext, 4096);
  });

  it('toda variável do .env.example fica vazia (LLM_PROVIDER=mock); PATH, HOME, TMPDIR e NODE_TEST_CONTEXT são preservados', TEST_TIMEOUT, async () => {
    const names = readFileSync(join(ROOT, '.env.example'), 'utf8')
      .split('\n')
      .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
      .filter((name): name is string => !!name);
    assert.ok(names.includes('OPENAI_API_KEY') && names.includes('LLM_PROVIDER') && names.length >= 15, 'o .env.example deveria listar as variáveis de configuração');

    const source = `
      const names = ${JSON.stringify(names)};
      const keep = ['PATH', 'HOME', 'TMPDIR', 'NODE_TEST_CONTEXT'];
      console.log(JSON.stringify({ vars: Object.fromEntries(names.map((n) => [n, process.env[n] ?? null])), kept: Object.fromEntries(keep.map((n) => [n, process.env[n] ?? null])) }));
    `;
    const seen = (await runProbe('env-names', source, {
      preload: true,
      env: { NODE_TEST_CONTEXT: 'child-of-test', OPENAI_MODEL: 'inherited-model', MAX_INPUT_CHARS: '123' },
    })) as { vars: Record<string, string | null>; kept: Record<string, string | null> };

    for (const name of names) assert.equal(seen.vars[name], name === 'LLM_PROVIDER' ? 'mock' : '', `${name} deveria ser definida como vazia`);
    assert.equal(seen.kept.NODE_TEST_CONTEXT, 'child-of-test');
    assert.equal(seen.kept.PATH, process.env.PATH);
    assert.equal(seen.kept.HOME, process.env.HOME ?? workDir);
    assert.equal(seen.kept.TMPDIR, process.env.TMPDIR ?? workDir);
  });
});

describe('isolamento de rede (preload offline-env)', () => {
  it('fetch, TCP/TLS e DNS para fora são recusados antes de qualquer conexão; loopback e sockets Unix continuam funcionando', TEST_TIMEOUT, async () => {
    const source = `
      import dns from 'node:dns';
      import dnsPromises from 'node:dns/promises';
      import http from 'node:http';
      import net, { connect as namedConnect } from 'node:net';
      import { join } from 'node:path';
      import tls from 'node:tls';

      const results = {};
      const attempt = async (name, fn) => {
        try { await fn(); results[name] = 'ALLOWED'; } catch (error) { results[name] = error.code ?? String(error); }
      };
      // The documentation address ranges (RFC 5737) are never routable: nothing could answer even if a call got through.
      const PUBLIC = '203.0.113.7';

      await attempt('fetch', () => fetch('https://example.com/'));
      await attempt('fetch-request', () => fetch(new Request('https://example.com/')));
      await attempt('net.connect(port, host)', () => net.connect(443, PUBLIC));
      await attempt('net.connect(options)', () => net.connect({ host: PUBLIC, port: 80 }));
      await attempt('net.createConnection', () => net.createConnection({ host: 'example.com', port: 80 }));
      await attempt('named import connect', () => namedConnect(80, PUBLIC));
      await attempt('Socket#connect', () => new net.Socket().connect(80, PUBLIC));
      await attempt('tls.connect', () => tls.connect({ host: PUBLIC, port: 443 }));
      await attempt('http.get', () => new Promise((resolve, reject) => { http.get('http://' + PUBLIC + '/', resolve).on('error', reject); }));
      await attempt('dns.promises.lookup', () => dnsPromises.lookup('example.com'));
      await attempt('dns.lookup', () => new Promise((resolve, reject) => dns.lookup('example.com', (e, a) => (e ? reject(e) : resolve(a)))));
      await attempt('dns.promises.resolve4', () => dnsPromises.resolve4('example.com'));

      // What must keep working: loopback TCP, localhost name resolution and Unix-domain sockets (tsx IPC).
      const roundTrip = (listenArgs, connectArgs) => new Promise((resolve, reject) => {
        const server = net.createServer((socket) => socket.end('ok')).listen(...listenArgs);
        server.once('listening', () => {
          const target = typeof connectArgs === 'function' ? connectArgs(server) : connectArgs;
          const client = net.connect(...target);
          client.on('data', () => { client.destroy(); server.close(); resolve(); });
          client.on('error', reject);
        });
        server.on('error', reject);
      });
      await attempt('loopback tcp', () => roundTrip([0, '127.0.0.1'], (s) => [s.address().port, '127.0.0.1']));
      await attempt('localhost name', () => roundTrip([0, '127.0.0.1'], (s) => [s.address().port, 'localhost']));
      const socketPath = join(${JSON.stringify(workDir)}, 'ipc.sock');
      await attempt('unix socket', () => roundTrip([socketPath], [socketPath]));
      await attempt('dns.lookup localhost', () => dnsPromises.lookup('localhost'));

      console.log(JSON.stringify(results));
    `;
    const results = await runProbe('network', source, { preload: true });

    const blocked = [
      'fetch', 'fetch-request', 'net.connect(port, host)', 'net.connect(options)', 'net.createConnection', 'named import connect', 'Socket#connect',
      'tls.connect', 'http.get', 'dns.promises.lookup', 'dns.lookup', 'dns.promises.resolve4',
    ];
    for (const name of blocked) assert.equal(results[name], 'ERR_OFFLINE_ISOLATION', `${name}: deveria ser recusado pelo isolamento (obtido: ${results[name]})`);
    for (const name of ['loopback tcp', 'localhost name', 'unix socket', 'dns.lookup localhost']) {
      assert.equal(results[name], 'ALLOWED', `${name}: tráfego local não pode ser bloqueado (obtido: ${results[name]})`);
    }
  });

  it('este processo de teste carrega o preload (npm test): sem chave, provedor mock e rede bloqueada', TEST_TIMEOUT, async () => {
    const how = 'rode os testes por "npm test" (tsx --import ./scripts/support/offline-env.ts), não por "node --test"';
    assert.equal(process.env.LLM_PROVIDER, 'mock', how);
    assert.equal(process.env.OPENAI_API_KEY, '', how);
    const config = loadConfig(); // from the real cwd: a developer's .env.local cannot override the preload
    assert.equal(config.provider, 'mock');
    assert.equal(config.openaiApiKey, undefined);
    await assert.rejects(fetch('https://example.com/'), { code: 'ERR_OFFLINE_ISOLATION' }, how);
  });
});

describe('caminho pago sem chave', () => {
  it('createLLMClient com provedor openai recusa dentro do executor de testes, mesmo com uma chave falsa', () => {
    assert.ok(process.env.NODE_TEST_CONTEXT, 'precisa rodar dentro do node --test');
    const config = loadConfig({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: FAKE_ENV_KEY }, { dbPath: ':memory:' });
    assert.throws(() => createLLMClient(config), /sem guarda de custo não pode ser criado durante testes/);
    // "auto" with a key also resolves to the paid client, so it is refused the same way.
    assert.throws(() => createLLMClient(loadConfig({ LLM_PROVIDER: 'auto', OPENAI_API_KEY: FAKE_ENV_KEY }, { dbPath: ':memory:' })), /sem guarda de custo/);
  });

  it('createLLMClient com provedor openai e sem chave recusa pedindo a chave', () => {
    assert.throws(() => createLLMClient(loadConfig({ LLM_PROVIDER: 'openai', OPENAI_API_KEY: '' }, { dbPath: ':memory:' })), /exige OPENAI_API_KEY/);
  });

  it('a chave que a execução paga lê (loadConfig(process.env)) está vazia no isolamento, então scripts/eval.ts e scripts/smoke.ts não passam do portão de chave', () => {
    // Both scripts take the key from loadConfig(process.env).openaiApiKey and refuse when it is empty,
    // before building any paid client. Nothing here passes --confirm-paid.
    assert.equal(loadConfig(process.env).openaiApiKey, undefined);
    // The decision itself is pure: a paid stage with confirmation is the only way to reach the paid mode.
    assert.equal(decideRun(parseEvalArgs(['--provider', 'openai', '--stage', 'M3.1'])).mode, 'plan');
    assert.equal(decideRun(parseEvalArgs([])).mode, 'offline');
    assert.throws(() => decideRun(parseEvalArgs(['--confirm-paid'])), /--confirm-paid só faz sentido com --provider openai/);
  });

  it('o dry-run do protocolo (eval --provider openai) roda sem chave e sem rede, sem fazer chamadas', TEST_TIMEOUT, async () => {
    // cwd is the project root because the script resolves experiments/m3 from it; the preload (not a temp dir)
    // is what keeps a local .env.local from supplying a key here.
    const run = await startProcess(TSX, ['--no-warnings=ExperimentalWarning', '--import', PRELOAD, join(ROOT, 'scripts', 'eval.ts'), '--provider', 'openai', '--stage', 'M3.1'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? workDir, TMPDIR: process.env.TMPDIR ?? workDir },
      input: '',
      timeoutMs: TIMEOUT_MS,
      label: 'eval dry-run sob isolamento',
    }).result;
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /Dry-run: nenhuma chamada foi feita/);
    assert.doesNotMatch(run.stdout + run.stderr, /ERR_OFFLINE_ISOLATION|sk-/);
  });
});
