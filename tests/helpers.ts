import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { ChatService } from '../src/chat/ChatService';
import { type AppConfig, loadConfig } from '../src/config';
import type { ChatCompletion, LLMClient, OnDelta, SummaryResult } from '../src/llm/LLMClient';
import { MockLLMClient } from '../src/llm/MockLLMClient';
import type { ChatMessage } from '../src/types';

/** Small, valid configuration (validated like any other) so tests exercise compression and budgets quickly. */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return loadConfig(
    {},
    {
      provider: 'mock',
      dbPath: ':memory:',
      maxContextTokens: 800,
      responseReserveTokens: 200,
      compressThresholdTokens: 300,
      keepRecentMessages: 4,
      slidingWindowSize: 4,
      summaryMaxTokens: 120,
      ...overrides,
    },
  );
}

const tempDirs: string[] = [];
const openServices: ChatService[] = [];
after(() => {
  killTrackedProcesses();
  for (const service of openServices.splice(0)) {
    try {
      service.close();
    } catch {
      // Already closed by the test itself.
    }
  }
  removeTempDirs();
});

function removeTempDirs(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Creates a temporary directory that is removed when the test file finishes or the runner is terminated by SIGINT/SIGTERM. */
export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Temporary on-disk database path; the directory is removed when the test file finishes. */
export function tempDbPath(): string {
  return join(makeTempDir('context-engine-test-'), 'test.db');
}

/** Test service; its database handle is closed when the test file finishes (even if the test failed). */
export function createService(overrides: Partial<AppConfig> = {}, llm: LLMClient = new MockLLMClient()): ChatService {
  const service = ChatService.create(testConfig(overrides), llm);
  openServices.push(service);
  return service;
}

/**
 * Awaits `promise` for at most `ms`. On expiry it rejects with `label` plus `diagnostics()` (what the code
 * under test had produced so far), so a hang fails fast with a diagnosis instead of a bare runner timeout.
 * `onTimeout` runs first (e.g. to destroy the streams that keep the work pending). The timer is always cleared.
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number, label: string, diagnostics: () => string, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.();
      } finally {
        reject(new Error(`${label}: sem resposta em ${ms} ms.\n${diagnostics()}`));
      }
    }, ms);
  });
  try {
    return await Promise.race([promise, expired]);
  } finally {
    clearTimeout(timer);
  }
}

// --- Child processes -------------------------------------------------------------------------------

export interface ProcessResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  /** True when something in the process group was still alive after the main process exited (and was killed). */
  leftovers: boolean;
}

export interface StartOptions {
  cwd: string;
  env: Record<string, string>;
  /** Written to stdin followed by EOF. Leave undefined to drive stdin with `proc.stdin`. */
  input?: string;
  /** Hard limit for the whole process; on expiry the process GROUP is killed and the error carries a diagnosis. */
  timeoutMs: number;
  /** Shown in diagnoses. */
  label: string;
}

export interface TrackedProcess {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  /** Resolves once `pattern` appears in stdout; rejects (with a diagnosis) on timeout or if the process ends first. */
  waitForStdout(pattern: string | RegExp, timeoutMs: number): Promise<void>;
  /** Signals only the main process (what a plain `kill` does). */
  signal(signal: NodeJS.Signals): void;
  /** Resolves on `close` (exit AND stdio drained). Rejects on spawn errors and timeouts. */
  readonly result: Promise<ProcessResult>;
}

const live = new Set<number>();

/** Kills every process group started here that is still alive. Idempotent. */
export function killTrackedProcesses(): void {
  for (const pid of live) killGroup(pid);
  live.clear();
}
process.on('exit', killTrackedProcesses);

/*
 * Interrupting the runner (Ctrl+C, `kill`, a CI cancellation). Children are detached (own process group), so the
 * terminal's SIGINT does not reach them, and `after()` / 'exit' hooks do not run when a signal ends the process.
 * Without a handler a hung child (the case this harness exists for) would survive, reparented to PID 1, and the
 * temporary directories would stay behind. On SIGINT/SIGTERM we kill every tracked group, remove the temporary
 * directories and then terminate the way the signal would have (default action, i.e. the conventional 128+n
 * status), so the runner still ends.
 *
 * Limit: SIGKILL (and a crash of the machine) cannot be handled. After a SIGKILL of the runner, children only end
 * if they notice stdin EOF (the CLI does; a hung child does not) and temp dirs remain in the OS temp directory.
 */
const exitCleanups: (() => void)[] = [];
/** Registers extra cleanup (for example removing a test file's own temp directory) to run when the runner is signaled. */
export function onRunnerSignal(cleanup: () => void): void {
  exitCleanups.push(cleanup);
}

/** Runs the signal cleanup. Exported so the behavior can be exercised without terminating the runner. */
export function runSignalCleanup(): void {
  killTrackedProcesses();
  for (const cleanup of [removeTempDirs, ...exitCleanups]) {
    try {
      cleanup();
    } catch {
      // Best effort: the process is going away.
    }
  }
}

for (const [name, number] of [['SIGINT', 2], ['SIGTERM', 15]] as const) {
  process.once(name, () => {
    runSignalCleanup();
    // Our listener is gone (once): re-raising applies the default action. If another listener keeps the process
    // alive, exit anyway with the conventional status.
    process.kill(process.pid, name);
    setTimeout(() => process.exit(128 + number), 200);
  });
}

function killGroup(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is already gone.
  }
}

const tail = (text: string, max = 1500) => (text.length > max ? `...${text.slice(-max)}` : text) || '(vazio)';

/** Best-effort process table of the group (macOS and Linux `ps`). */
function groupTable(pgid: number): string {
  try {
    const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,command='], { encoding: 'utf8', timeout: 3000 });
    // A failing `ps` (missing binary, timeout, non-zero status) must not read as "nothing is alive".
    if (ps.error || ps.status !== 0 || typeof ps.stdout !== 'string') return '    (ps indisponível ou falhou: não foi possível listar o grupo)';
    const rows = ps.stdout.split('\n').filter((row) => row.trim().split(/\s+/)[2] === String(pgid));
    return rows.length ? rows.map((r) => `    ${r.trim().slice(0, 160)}`).join('\n') : '    (nenhum processo vivo no grupo)';
  } catch {
    return '    (ps indisponível ou falhou)';
  }
}

/**
 * Starts a child as the leader of its own process group, so a timeout (or the end of the test run) can
 * kill the whole tree: `tsx` is a wrapper that starts the real node process, and killing only the wrapper
 * leaves an orphan that keeps running and holds the stdio pipes open.
 */
export function startProcess(command: string, args: string[], options: StartOptions): TrackedProcess {
  const startedAt = Date.now();
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const pid = child.pid;
  if (pid !== undefined) live.add(pid);

  let stdout = '';
  let stderr = '';
  let phase = 'iniciando';
  let exited: string | null = null;
  const watchers = new Set<() => void>();

  child.stdout!.setEncoding('utf8').on('data', (d: string) => {
    stdout += d;
    for (const check of [...watchers]) check();
  });
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (stderr += d));
  // EPIPE when the child dies before reading its input is reported through the exit code and output instead.
  child.stdin!.on('error', () => undefined);
  child.on('spawn', () => {
    if (phase === 'iniciando') phase = 'em execução';
  });
  child.on('exit', (code, signal) => (exited = `código ${code}, sinal ${signal}`));

  const diagnosis = (reason: string) =>
    [
      `${options.label}: ${reason}`,
      `  fase: ${phase}; pid ${pid}; decorrido ${Date.now() - startedAt} ms; processo principal: ${exited ?? 'ainda vivo'}`,
      `  processos do grupo:\n${groupTable(pid ?? -1)}`,
      `  stdout (final):\n${tail(stdout)}`,
      `  stderr (final):\n${tail(stderr)}`,
    ].join('\n');

  const result = new Promise<ProcessResult>((resolve, reject) => {
    let settled = false;
    let graceTimer: NodeJS.Timeout | undefined;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      if (pid !== undefined) live.delete(pid);
      action();
    };

    let timedOut: string | null = null;
    const timer = setTimeout(() => {
      timedOut = diagnosis(`não terminou em ${options.timeoutMs} ms`);
      if (pid !== undefined) killGroup(pid);
      // 'close' normally follows the kill at once; if it does not, report anyway.
      setTimeout(() => finish(() => reject(new Error(timedOut!))), 2000).unref();
    }, options.timeoutMs);

    child.on('error', (error) => {
      if (pid !== undefined) killGroup(pid);
      finish(() => reject(new Error(diagnosis(`falha ao iniciar/comunicar: ${error.message}`))));
    });

    let leftovers = false;
    child.on('exit', () => {
      // 'close' also needs the stdio pipes to end. If a descendant still holds them, it is an orphan: kill it.
      graceTimer = setTimeout(() => {
        leftovers = true;
        phase = 'processo principal terminou, mas o grupo continua vivo';
        if (pid !== undefined) killGroup(pid);
      }, 3000);
    });
    child.on('close', (code, signal) => {
      if (timedOut) return finish(() => reject(new Error(timedOut!)));
      finish(() => resolve({ stdout, stderr, code, signal, durationMs: Date.now() - startedAt, leftovers }));
    });
  });
  // The caller may await `result` late (or never, if an earlier assertion fails): never an unhandled rejection.
  result.catch(() => undefined);

  if (options.input !== undefined) {
    phase = 'stdin enviado';
    child.stdin!.end(options.input);
  }

  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    signal: (sig) => child.kill(sig),
    result,
    waitForStdout(pattern, timeoutMs) {
      const matches = () => (typeof pattern === 'string' ? stdout.includes(pattern) : pattern.test(stdout));
      return new Promise<void>((resolve, reject) => {
        if (matches()) return resolve();
        const timer = setTimeout(() => done(new Error(diagnosis(`stdout não mostrou ${String(pattern)} em ${timeoutMs} ms`))), timeoutMs);
        const check = () => matches() && done();
        const onEnd = () => done(new Error(diagnosis(`o processo terminou antes de mostrar ${String(pattern)}`)));
        function done(error?: Error) {
          clearTimeout(timer);
          watchers.delete(check);
          child.off('close', onEnd);
          if (error) reject(error);
          else resolve();
        }
        watchers.add(check);
        child.once('close', onEnd);
      });
    },
  };
}

type ChatImpl = (messages: ChatMessage[], onDelta?: OnDelta) => Promise<ChatCompletion>;
type SummarizeImpl = (previous: string | null, messages: ChatMessage[], maxTokens: number) => Promise<SummaryResult>;

/** Records every request; chat and summarize can be replaced to simulate provider behaviour and failures. */
export class SpyLLM implements LLMClient {
  readonly name = 'spy';
  readonly offline = true;
  readonly calls: ChatMessage[][] = [];
  readonly summarizeCalls: { previous: string | null; messages: ChatMessage[] }[] = [];
  private readonly inner = new MockLLMClient();

  constructor(
    private readonly reply?: ChatImpl,
    private readonly summarizeImpl?: SummarizeImpl,
  ) {}

  async chat(messages: ChatMessage[], onDelta?: OnDelta): Promise<ChatCompletion> {
    this.calls.push(messages);
    return this.reply ? this.reply(messages, onDelta) : this.inner.chat(messages, onDelta);
  }

  summarize(previous: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult> {
    this.summarizeCalls.push({ previous, messages });
    return this.summarizeImpl ? this.summarizeImpl(previous, messages, maxTokens) : this.inner.summarize(previous, messages, maxTokens);
  }

  get lastCall(): ChatMessage[] {
    return this.calls[this.calls.length - 1];
  }
}

export const longText = (n: number) => `Mensagem longa de teste ${'conteúdo '.repeat(n)}`.trim();

/** Conversation messages actually sent (excludes the trusted system message and the memory block). */
export const conversationOf = (messages: ChatMessage[]) =>
  messages.filter((m) => m.role !== 'system' && !m.content.startsWith('<conversation_memory>'));

export const memoryBlockOf = (messages: ChatMessage[]) =>
  messages.find((m) => m.role === 'user' && m.content.startsWith('<conversation_memory>'))?.content ?? null;
