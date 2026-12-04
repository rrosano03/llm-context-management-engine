/**
 * Offline isolation preload for the test suite.
 *
 *   tsx --import ./scripts/support/offline-env.ts --test "tests/**\/*.test.ts"
 *
 * It runs before any application module and guarantees that a test run cannot configure a paid
 * provider or reach the internet, whatever is on the developer's machine:
 *
 * 1. Environment. `src/config.ts` calls `process.loadEnvFile('.env.local')`, which never overrides a
 *    variable that already exists (even an empty one). So every configuration variable named in
 *    `.env.example`, and every variable the OpenAI SDK reads on its own (`OPENAI_BASE_URL`,
 *    `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET`, `OPENAI_LOG`, ...; the SDK trims and
 *    treats empty as unset), is defined here as an empty string, and the provider is forced to the mock.
 *    A developer's `.env.local` therefore cannot inject a key, an endpoint or an organization.
 *    `.env.local` is never read by this file.
 *
 *    Known limit: `src/config.ts` (frozen) still calls `process.loadEnvFile` in the test process, so
 *    `.env.local` IS read and any OTHER variable in it (names that are neither in `.env.example` nor
 *    SDK variables) is loaded into `process.env`. The application does not use such variables, and
 *    nothing here can stop that read without editing `src/config.ts`.
 * 2. Network. `fetch`, TCP/TLS connections and DNS lookups to anything that is not loopback fail with
 *    ERR_OFFLINE_ISOLATION. Unix-domain sockets stay allowed (tsx and node --test use them for IPC).
 *
 * Child processes started by tests with an explicit `env` do not inherit this file; they run the mock
 * provider in a temporary cwd and are covered by tests/isolation.test.ts.
 */
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import module from 'node:module';
import net from 'node:net';
import tls from 'node:tls';

// --- 1. Environment ------------------------------------------------------------------------------

const exampleFile = new URL('../../.env.example', import.meta.url);
for (const line of readFileSync(exampleFile, 'utf8').split('\n')) {
  const name = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1];
  if (name) process.env[name] = '';
}
// Variables the OpenAI SDK (node_modules/openai, via readEnv / process.env) reads without being asked, plus the
// Azure/Bedrock credential and endpoint variables of the same package. Not exhaustive for unrelated tooling.
const SDK_VARIABLES = [
  'OPENAI_API_KEY',
  'OPENAI_ADMIN_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'OPENAI_WEBHOOK_SECRET',
  'OPENAI_API_VERSION',
  'OPENAI_CUSTOM_HEADERS',
  'OPENAI_LOG',
  'AZURE_OPENAI_API_KEY',
  'AZURE_OPENAI_ENDPOINT',
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_BEDROCK_BASE_URL',
];
for (const name of SDK_VARIABLES) process.env[name] = '';
process.env.LLM_PROVIDER = 'mock';

// --- 2. Network ----------------------------------------------------------------------------------

export class OfflineIsolationError extends Error {
  readonly code = 'ERR_OFFLINE_ISOLATION';
  constructor(what: string) {
    super(`Rede bloqueada nos testes (isolamento offline): ${what}. Use o provedor mock ou um servidor em 127.0.0.1.`);
    this.name = 'OfflineIsolationError';
  }
}

/** Loopback only: localhost names, 127.0.0.0/8, ::1 and the IPv4-mapped form. Anything else is remote. */
function isLocalHost(host: unknown): boolean {
  if (host === undefined || host === null || host === '') return true; // Node defaults to localhost.
  if (typeof host !== 'string') return false;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h === '0.0.0.0' || h === '::') return true;
  return /^(::ffff:)?127(\.\d{1,3}){3}$/.test(h);
}

/** Host of the connect() overloads: (options), (port[, host]) or (path). Returns null for Unix sockets. */
function remoteTarget(args: unknown[]): string | null {
  const first = args[0];
  if (first !== null && typeof first === 'object') {
    const options = first as { path?: string; host?: string; port?: number };
    if (options.path) return null;
    return isLocalHost(options.host) ? null : `${options.host}:${options.port ?? ''}`;
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return null; // IPC path
  const host = typeof args[1] === 'string' ? args[1] : undefined;
  return isLocalHost(host) ? null : `${host}:${String(first)}`;
}

const guarded =
  <F extends (...args: never[]) => unknown>(original: F, label: string): F =>
  function (this: unknown, ...args: unknown[]) {
    const target = remoteTarget(args);
    if (target) throw new OfflineIsolationError(`${label} para ${target}`);
    return (original as unknown as (...a: unknown[]) => unknown).apply(this, args);
  } as unknown as F;

globalThis.fetch = (async (input: unknown) => {
  const url = input instanceof Request ? input.url : String(input);
  throw new OfflineIsolationError(`fetch(${url})`);
}) as typeof fetch;

net.Socket.prototype.connect = guarded(net.Socket.prototype.connect, 'net.Socket.connect');
net.connect = guarded(net.connect, 'net.connect');
net.createConnection = guarded(net.createConnection, 'net.createConnection');
tls.connect = guarded(tls.connect, 'tls.connect');

type LookupCallback = (error: NodeJS.ErrnoException | null, ...rest: unknown[]) => void;
const refusal = (name: string) => Object.assign(new OfflineIsolationError(`DNS ${name}`), { syscall: 'getaddrinfo', hostname: name });

const realLookup = dns.lookup;
dns.lookup = function (this: unknown, hostname: string, ...rest: unknown[]) {
  if (isLocalHost(hostname) || net.isIP(hostname)) return (realLookup as (...a: unknown[]) => unknown).call(this, hostname, ...rest);
  const callback = rest.at(-1) as LookupCallback;
  process.nextTick(callback, refusal(hostname));
  return {} as never;
} as typeof dns.lookup;

const realPromiseLookup = dns.promises.lookup;
dns.promises.lookup = ((hostname: string, ...rest: unknown[]) =>
  isLocalHost(hostname) || net.isIP(hostname)
    ? (realPromiseLookup as (...a: unknown[]) => unknown)(hostname, ...rest)
    : Promise.reject(refusal(hostname))) as typeof dns.promises.lookup;

// Plain resolver queries (c-ares) never take a local name, so they are refused outright.
for (const method of ['resolve', 'resolve4', 'resolve6'] as const) {
  (dns as Record<string, unknown>)[method] = (hostname: string) => {
    throw refusal(hostname);
  };
  (dns.promises as Record<string, unknown>)[method] = (hostname: string) => Promise.reject(refusal(hostname));
}

// Make `import { connect } from 'node:net'` and friends see the patched functions too.
module.syncBuiltinESMExports();
