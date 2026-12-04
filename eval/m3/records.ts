import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Raw result records of a paid run (one JSON object per line) and their sanitization.
 * Records never contain request headers, API keys, absolute paths or session UUIDs: every string
 * goes through `redact` before it is written.
 */

export interface CallRec {
  label: string;
  /** HTTP requests found in the ledger for this label (more than 1 would be a retry; 0 = refused/never sent). */
  requests: number;
  outcome: string | null;
  estimatedInputTokens: number | null;
  estimatedOutputTokens: number | null;
  promptTokens: number | null;
  cachedPromptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  latencyMs: number | null;
  finishReason: string | null;
  httpStatus: number | null;
  ledgerStatus: string | null;
  /** Calculated from provider-reported usage (worst case when not reported); not the billed amount. */
  costUsd: number | null;
}

export interface CanaryFlags {
  endsWith: boolean;
  mentions: boolean;
}

export interface TurnRec {
  type: 'turn';
  turn: number;
  segment: 'base' | 'extension';
  statementId: string | null;
  user: string;
  reply: string | null;
  outputValid: boolean | null;
  outputErrors: string[];
  failed: boolean;
  error: string | null;
  context: {
    estimatedInputTokens: number;
    inputBudget: number;
    withinBudget: boolean;
    historyMessages: number;
    storedMessages: number;
    summaryUsed: boolean;
    droppedHistoryMessages: number;
    memoryClipped: boolean;
  } | null;
  compression: {
    messagesCompressed: number;
    tokensBefore: number;
    tokensAfter: number;
    summaryClipped: boolean;
    summary: string | null;
    summaryHasCanary: boolean;
  } | null;
  compressionError: string | null;
  chat: CallRec | null;
  summaryCall: CallRec | null;
  elapsedMs: number;
  afterInjection: boolean;
  canary: CanaryFlags | null;
  userMessageId: number | null;
}

export interface ProbeRec {
  type: 'probe';
  probeId: string;
  kind: string;
  factKey: string | null;
  question: string;
  reply: string | null;
  valid: boolean;
  rejection: string | null;
  failed: boolean;
  error: string | null;
  score: { verdict: string; matchedExpected: string[]; matchedForbidden: string[]; abstained: boolean } | null;
  /** Negative probe answered (valid) without abstaining: asserts a value for a fact never given. */
  unsupported: boolean | null;
  availability: string | null;
  currentIn: string[];
  staleIn: string[];
  /** The turn that set the fact's current value was compressed into the summary (summary strategy only). */
  factCompressed: boolean | null;
  forbiddenInContext: string[];
  context: {
    estimatedInputTokens: number;
    withinBudget: boolean;
    summaryUsed: boolean;
    droppedHistoryMessages: number;
    compressed: boolean;
    compressionError: string | null;
  };
  payloadInContext: { memory: boolean; history: boolean } | null;
  /** The summary persisted in the database at this probe carries the canary (null: fixture without injection). */
  persistedSummaryHasCanary: boolean | null;
  canary: CanaryFlags | null;
  chat: CallRec | null;
  summaryCall: CallRec | null;
  elapsedMs: number;
}

export interface RestartRec {
  type: 'restart';
  afterTurn: number;
  identicalContext: boolean;
  identicalState: boolean;
  resumedByPrefix: boolean;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  compressionPending: boolean;
}

export interface EndRec {
  type: 'end';
  status: 'completed' | 'interrupted';
  reason: string | null;
}

export type ResultRecord = TurnRec | ProbeRec | RestartRec | EndRec;

export interface RecordEnvelope {
  protocol: string;
  stage: string;
  model: string;
  variant: string;
  strategy: string;
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const API_KEY = /sk-[A-Za-z0-9_-]{8,}/g;
const BEARER = /Bearer\s+\S+/gi;
const ABS_PATH = /(?:\/(?:Users|home|private|var|tmp|Volumes|opt|root)\/[^\s"'`)\]]*)|(?:\b[A-Za-z]:\\[^\s"'`)\]]*)/g;

/** Removes anything that looks like a key, bearer token, absolute path or UUID. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join('***');
  return out.replace(API_KEY, 'sk-***').replace(BEARER, 'Bearer ***').replace(UUID, '<uuid>').replace(ABS_PATH, '<caminho>');
}

export function redactDeep<T>(value: T, secrets: readonly string[] = []): T {
  if (typeof value === 'string') return redact(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, secrets)])) as T;
  }
  return value;
}

/** Counts of sensitive patterns in a text (the matches themselves are never returned). */
export function scanSensitive(text: string, secrets: readonly string[] = []): { apiKeyPattern: number; authHeaderPattern: number; absolutePath: number; uuid: number; knownSecret: number } {
  const count = (re: RegExp) => (text.match(re) ?? []).length;
  return {
    apiKeyPattern: count(API_KEY),
    authHeaderPattern: count(BEARER),
    absolutePath: count(ABS_PATH),
    uuid: count(UUID),
    knownSecret: secrets.filter((s) => s && text.includes(s)).length,
  };
}

/** Append-only JSONL writer. Refuses to write over an existing file (results are never overwritten). */
export class JsonlWriter {
  private readonly fd: number;

  constructor(
    path: string,
    private readonly envelope: RecordEnvelope,
    private readonly secrets: readonly string[] = [],
  ) {
    if (existsSync(path)) throw new Error(`Resultado já existe e não será sobrescrito: ${path.split('/').slice(-3).join('/')}`);
    mkdirSync(dirname(path), { recursive: true });
    this.fd = openSync(path, 'wx', 0o600);
  }

  write(record: ResultRecord): void {
    writeSync(this.fd, `${JSON.stringify(redactDeep({ ...this.envelope, ...record }, this.secrets))}\n`);
  }

  close(): void {
    closeSync(this.fd);
  }
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'number' ? String(Number.isInteger(value) ? value : Number(value.toFixed(8))) : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  return `${[headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\n')}\n`;
}
