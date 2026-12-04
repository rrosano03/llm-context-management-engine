import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type ModelPricing, PRICING_SOURCE, calculateCostUsd, pricingFor, worstCaseCostUsd } from './pricing';

/**
 * Preventive cost guard for paid runs.
 *
 * Every HTTP request the OpenAI SDK makes goes through `guardedFetch`. Before a request is sent, its
 * worst case is RESERVED in a persistent SQLite ledger, inside an exclusive transaction, and checked
 * against every applicable cap (USD and tokens). After the response, the reservation is settled with
 * the usage reported by the provider; missing usage, errors and unparseable responses keep the worst
 * case. Because the check and the reservation happen in one `BEGIN IMMEDIATE` transaction on a file
 * database, restarts do not reset the budget and concurrent processes cannot pass the caps together.
 *
 * Worst case of a request:
 *   input  = upper bound from the request body: ceil(UTF-8 bytes / 2) per message + overhead. For
 *            Portuguese/English text this is about 2× the real token count. If the provider ever
 *            reports more input tokens than reserved, the ledger halts permanently.
 *   output = max_completion_tokens, which is mandatory (reasoning tokens count against it).
 *   cost   = input at the uncached price + output at the output price.
 *
 * The ledger stores token counts, costs, statuses and labels only: never request bodies, headers or
 * API keys.
 */

export interface BudgetCap {
  id: string;
  maxUsd?: number;
  maxTokens?: number;
  /** Applies only to these models (all models when omitted). */
  models?: string[];
  /** Applies only to these stages (all stages when omitted). */
  stages?: string[];
}

export interface GuardPolicy {
  /** Every stage that may make calls. Requests from other stages are refused. */
  stages: string[];
  /** Models that may be called (must also have a price in PRICING). */
  models: string[];
  /** Largest max_completion_tokens a request may ask for. */
  maxOutputTokensPerRequest: number;
  caps: BudgetCap[];
  /** Optional binding of models to stages: a stage listed here may only call its models. */
  stageModels?: Record<string, string[]>;
}

export type CallKind = 'chat' | 'summary' | 'probe' | 'smoke' | 'judge' | 'other';

export interface CallLabel {
  kind: CallKind;
  /** Free-form, non-sensitive label (e.g. "paraphrased/summary/turn-12"). */
  label?: string;
}

const labels = new AsyncLocalStorage<CallLabel>();

/** Labels every request made inside `fn` (propagates through the SDK into guardedFetch). */
export function withCallLabel<T>(label: CallLabel, fn: () => Promise<T>): Promise<T> {
  return labels.run(label, fn);
}

export class BudgetRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetRefusedError';
  }
}

export class LedgerHaltedError extends Error {
  constructor(reason: string) {
    super(`Ledger travado; nenhuma chamada paga é permitida: ${reason}`);
    this.name = 'LedgerHaltedError';
  }
}

export class GuardPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardPolicyError';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at             TEXT NOT NULL,
  settled_at             TEXT,
  stage                  TEXT NOT NULL,
  model                  TEXT NOT NULL,
  kind                   TEXT NOT NULL,
  label                  TEXT,
  status                 TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'worst_case', 'free')),
  reserved_input_tokens  INTEGER NOT NULL,
  reserved_output_tokens INTEGER NOT NULL,
  reserved_usd           REAL NOT NULL,
  prompt_tokens          INTEGER,
  cached_prompt_tokens   INTEGER,
  completion_tokens      INTEGER,
  reasoning_tokens       INTEGER,
  charged_tokens         INTEGER,
  charged_usd            REAL,
  http_status            INTEGER,
  latency_ms             INTEGER,
  finish_reason          TEXT,
  note                   TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_stage ON requests (stage, model);
`;

/** Stable JSON (sorted keys) so the same policy always produces the same string. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function validatePolicy(policy: GuardPolicy): void {
  if (!policy.caps.some((c) => c.maxUsd !== undefined && !c.models && !c.stages)) {
    throw new GuardPolicyError('A política precisa de um teto global em USD (sem filtro de modelo ou etapa).');
  }
  for (const model of policy.models) {
    if (!pricingFor(model)) throw new GuardPolicyError(`Modelo sem preço registrado: ${model}`);
  }
  const ids = new Set<string>();
  for (const cap of policy.caps) {
    if (ids.has(cap.id)) throw new GuardPolicyError(`Teto duplicado: ${cap.id}`);
    ids.add(cap.id);
    if (cap.maxUsd === undefined && cap.maxTokens === undefined) throw new GuardPolicyError(`Teto sem limite: ${cap.id}`);
    for (const stage of cap.stages ?? []) {
      if (!policy.stages.includes(stage)) throw new GuardPolicyError(`Teto ${cap.id} cita etapa desconhecida: ${stage}`);
    }
  }
  for (const [stage, models] of Object.entries(policy.stageModels ?? {})) {
    if (!policy.stages.includes(stage)) throw new GuardPolicyError(`stageModels cita etapa desconhecida: ${stage}`);
    for (const model of models) {
      if (!policy.models.includes(model)) throw new GuardPolicyError(`stageModels cita modelo não autorizado: ${model}`);
    }
  }
  if (!Number.isInteger(policy.maxOutputTokensPerRequest) || policy.maxOutputTokensPerRequest < 1) {
    throw new GuardPolicyError('maxOutputTokensPerRequest inválido.');
  }
}

/**
 * A stored policy can only be TIGHTENED: same stages/models or fewer, every existing cap kept with an
 * equal or lower limit (new caps may be added). Anything else would let a later run relax the budget.
 */
function assertTightening(stored: GuardPolicy, next: GuardPolicy): void {
  const problems: string[] = [];
  for (const stage of next.stages) if (!stored.stages.includes(stage)) problems.push(`nova etapa ${stage}`);
  for (const model of next.models) if (!stored.models.includes(model)) problems.push(`novo modelo ${model}`);
  if (next.maxOutputTokensPerRequest > stored.maxOutputTokensPerRequest) problems.push('maxOutputTokensPerRequest maior');
  for (const [stage, models] of Object.entries(stored.stageModels ?? {})) {
    const nextModels = next.stageModels?.[stage];
    if (!nextModels) problems.push(`vínculo de modelos da etapa ${stage} removido`);
    else for (const model of nextModels) if (!models.includes(model)) problems.push(`modelo ${model} adicionado à etapa ${stage}`);
  }
  for (const old of stored.caps) {
    const cap = next.caps.find((c) => c.id === old.id);
    if (!cap) {
      problems.push(`teto ${old.id} removido`);
      continue;
    }
    if (stableJson(cap.models ?? null) !== stableJson(old.models ?? null) || stableJson(cap.stages ?? null) !== stableJson(old.stages ?? null)) {
      problems.push(`filtros do teto ${old.id} alterados`);
    }
    if (old.maxUsd !== undefined && (cap.maxUsd === undefined || cap.maxUsd > old.maxUsd)) problems.push(`teto ${old.id} (USD) relaxado`);
    if (old.maxTokens !== undefined && (cap.maxTokens === undefined || cap.maxTokens > old.maxTokens)) problems.push(`teto ${old.id} (tokens) relaxado`);
  }
  if (problems.length) throw new GuardPolicyError(`A política gravada no ledger não pode ser relaxada: ${problems.join('; ')}.`);
}

export interface Reservation {
  stage: string;
  model: string;
  kind: CallKind;
  label?: string;
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderUsage {
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export interface SettleInfo {
  httpStatus?: number;
  latencyMs?: number;
  finishReason?: string | null;
  note?: string;
}

export interface CapStatus {
  id: string;
  committedUsd: number;
  committedTokens: number;
  maxUsd?: number;
  maxTokens?: number;
}

export class CostLedger {
  private constructor(
    private readonly db: DatabaseSync,
    readonly policy: GuardPolicy,
  ) {}

  /**
   * Opens (or creates) the ledger file. The first open stores the policy; later opens must pass an
   * identical or tighter policy.
   */
  static open(path: string, policy: GuardPolicy): CostLedger {
    validatePolicy(policy);
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL;');
    db.exec(SCHEMA);
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(`SELECT value FROM meta WHERE key = 'policy'`).get() as { value: string } | undefined;
      if (row) {
        assertTightening(JSON.parse(row.value) as GuardPolicy, policy);
      } else {
        db.prepare(`INSERT INTO meta (key, value) VALUES ('created_at', ?)`).run(new Date().toISOString());
        db.prepare(`INSERT INTO meta (key, value) VALUES ('pricing_source', ?)`).run(PRICING_SOURCE);
      }
      db.prepare(`INSERT INTO meta (key, value) VALUES ('policy', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
        stableJson(policy),
      );
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      db.close();
      throw error;
    }
    return new CostLedger(db, policy);
  }

  close(): void {
    this.db.close();
  }

  haltedReason(): string | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'halted'`).get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  private halt(reason: string): void {
    this.db.prepare(`INSERT INTO meta (key, value) VALUES ('halted', ?) ON CONFLICT(key) DO NOTHING`).run(reason);
  }

  private capsFor(model: string, stage: string): BudgetCap[] {
    return this.policy.caps.filter((c) => (!c.models || c.models.includes(model)) && (!c.stages || c.stages.includes(stage)));
  }

  private committed(cap: BudgetCap): { usd: number; tokens: number } {
    const models = cap.models ?? null;
    const stages = cap.stages ?? null;
    const rows = this.db
      .prepare(
        `SELECT model, stage, status, reserved_usd, reserved_input_tokens + reserved_output_tokens AS reserved_tokens,
                charged_usd, charged_tokens
         FROM requests WHERE status != 'free'`,
      )
      .all() as {
      model: string;
      stage: string;
      status: string;
      reserved_usd: number;
      reserved_tokens: number;
      charged_usd: number | null;
      charged_tokens: number | null;
    }[];
    let usd = 0;
    let tokens = 0;
    for (const r of rows) {
      if (models && !models.includes(r.model)) continue;
      if (stages && !stages.includes(r.stage)) continue;
      // Pending reservations (including ones left by a crashed process) count at their worst case.
      usd += r.status === 'reserved' ? r.reserved_usd : (r.charged_usd ?? r.reserved_usd);
      tokens += r.status === 'reserved' ? r.reserved_tokens : (r.charged_tokens ?? r.reserved_tokens);
    }
    return { usd, tokens };
  }

  capStatus(): CapStatus[] {
    return this.policy.caps.map((cap) => {
      const c = this.committed(cap);
      return { id: cap.id, committedUsd: c.usd, committedTokens: c.tokens, maxUsd: cap.maxUsd, maxTokens: cap.maxTokens };
    });
  }

  /** Atomically checks every applicable cap and records the reservation. Returns its id. */
  reserve(r: Reservation): number {
    const pricing = this.requirePricing(r.model);
    if (!this.policy.stages.includes(r.stage)) throw new GuardPolicyError(`Etapa não autorizada: ${r.stage}`);
    if (!this.policy.models.includes(r.model)) throw new GuardPolicyError(`Modelo não autorizado: ${r.model}`);
    const bound = this.policy.stageModels?.[r.stage];
    if (bound && !bound.includes(r.model)) throw new GuardPolicyError(`Modelo ${r.model} não autorizado na etapa ${r.stage}.`);
    if (r.outputTokens > this.policy.maxOutputTokensPerRequest) {
      throw new GuardPolicyError(`max_completion_tokens ${r.outputTokens} acima do permitido (${this.policy.maxOutputTokensPerRequest}).`);
    }
    if (r.inputTokens > pricing.maxShortContextInputTokens) {
      throw new GuardPolicyError(`Entrada estimada (${r.inputTokens}) acima do contexto curto (${pricing.maxShortContextInputTokens}).`);
    }
    const usd = worstCaseCostUsd(pricing, r.inputTokens, r.outputTokens);
    const tokens = r.inputTokens + r.outputTokens;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const halted = this.haltedReason();
      if (halted) throw new LedgerHaltedError(halted);
      for (const cap of this.capsFor(r.model, r.stage)) {
        const c = this.committed(cap);
        if (cap.maxUsd !== undefined && c.usd + usd > cap.maxUsd + 1e-12) {
          throw new BudgetRefusedError(
            `Teto ${cap.id}: US$ ${c.usd.toFixed(6)} comprometidos + US$ ${usd.toFixed(6)} desta chamada > US$ ${cap.maxUsd}. Chamada não enviada.`,
          );
        }
        if (cap.maxTokens !== undefined && c.tokens + tokens > cap.maxTokens) {
          throw new BudgetRefusedError(
            `Teto ${cap.id}: ${c.tokens} tokens comprometidos + ${tokens} desta chamada > ${cap.maxTokens}. Chamada não enviada.`,
          );
        }
      }
      const result = this.db
        .prepare(
          `INSERT INTO requests (created_at, stage, model, kind, label, status, reserved_input_tokens, reserved_output_tokens, reserved_usd)
           VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
        )
        .run(new Date().toISOString(), r.stage, r.model, r.kind, r.label ?? null, r.inputTokens, r.outputTokens, usd);
      this.db.exec('COMMIT');
      return Number(result.lastInsertRowid);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Settles with provider-reported usage. Usage above the reservation halts the ledger permanently. */
  settle(id: number, usage: ProviderUsage, info: SettleInfo = {}): void {
    const row = this.reservation(id);
    const pricing = this.requirePricing(row.model);
    const usd = calculateCostUsd(pricing, usage);
    const tokens = usage.promptTokens + usage.completionTokens;
    this.db
      .prepare(
        `UPDATE requests SET status = 'settled', settled_at = ?, prompt_tokens = ?, cached_prompt_tokens = ?, completion_tokens = ?,
                reasoning_tokens = ?, charged_tokens = ?, charged_usd = ?, http_status = ?, latency_ms = ?, finish_reason = ?, note = ?
         WHERE id = ? AND status = 'reserved'`,
      )
      .run(
        new Date().toISOString(),
        usage.promptTokens,
        usage.cachedPromptTokens,
        usage.completionTokens,
        usage.reasoningTokens,
        tokens,
        usd,
        info.httpStatus ?? null,
        info.latencyMs ?? null,
        info.finishReason ?? null,
        info.note ?? null,
        id,
      );
    if (usage.promptTokens > row.reserved_input_tokens) {
      this.halt(`requisição ${id}: entrada real ${usage.promptTokens} > reservada ${row.reserved_input_tokens} (limite superior violado)`);
    }
    if (usage.completionTokens > row.reserved_output_tokens) {
      this.halt(`requisição ${id}: saída real ${usage.completionTokens} > reservada ${row.reserved_output_tokens}`);
    }
  }

  /** Keeps the worst case (no usage, error, unparseable or failed request). */
  settleWorstCase(id: number, info: SettleInfo = {}): void {
    const row = this.reservation(id);
    this.db
      .prepare(
        `UPDATE requests SET status = 'worst_case', settled_at = ?, charged_tokens = ?, charged_usd = ?, http_status = ?,
                latency_ms = ?, finish_reason = ?, note = ?
         WHERE id = ? AND status = 'reserved'`,
      )
      .run(
        new Date().toISOString(),
        row.reserved_input_tokens + row.reserved_output_tokens,
        row.reserved_usd,
        info.httpStatus ?? null,
        info.latencyMs ?? null,
        info.finishReason ?? null,
        info.note ?? null,
        id,
      );
  }

  /** Free requests (e.g. GET /models) are logged for the audit trail with zero cost. */
  recordFree(stage: string, kind: CallKind, label: string, info: SettleInfo = {}): void {
    this.db
      .prepare(
        `INSERT INTO requests (created_at, settled_at, stage, model, kind, label, status, reserved_input_tokens, reserved_output_tokens,
                               reserved_usd, charged_tokens, charged_usd, http_status, latency_ms, note)
         VALUES (?, ?, ?, '-', ?, ?, 'free', 0, 0, 0, 0, 0, ?, ?, ?)`,
      )
      .run(new Date().toISOString(), new Date().toISOString(), stage, kind, label, info.httpStatus ?? null, info.latencyMs ?? null, info.note ?? null);
  }

  /** All rows, for exports and reports (no bodies or credentials are ever stored). */
  rows(): Record<string, unknown>[] {
    return this.db.prepare('SELECT * FROM requests ORDER BY id').all() as Record<string, unknown>[];
  }

  private reservation(id: number): { model: string; reserved_input_tokens: number; reserved_output_tokens: number; reserved_usd: number } {
    const row = this.db
      .prepare(`SELECT model, reserved_input_tokens, reserved_output_tokens, reserved_usd FROM requests WHERE id = ? AND status = 'reserved'`)
      .get(id) as { model: string; reserved_input_tokens: number; reserved_output_tokens: number; reserved_usd: number } | undefined;
    if (!row) throw new GuardPolicyError(`Reserva ${id} inexistente ou já liquidada.`);
    return row;
  }

  private requirePricing(model: string): ModelPricing {
    const pricing = pricingFor(model);
    if (!pricing) throw new GuardPolicyError(`Modelo sem preço registrado: ${model}`);
    return pricing;
  }
}

/** Upper bound for the input tokens of a chat request body (see the header comment). */
export function inputTokenUpperBound(messages: unknown): number {
  if (!Array.isArray(messages)) throw new GuardPolicyError('Corpo da requisição sem "messages".');
  let bound = 16;
  for (const message of messages) {
    const content = (message as { content?: unknown })?.content;
    const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
    bound += Math.ceil(Buffer.byteLength(text, 'utf8') / 2) + 8;
  }
  return bound;
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function requestUrl(input: string | URL | Request): URL {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
}

function toProviderUsage(usage: unknown): ProviderUsage | null {
  const u = usage as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown } | null;
    completion_tokens_details?: { reasoning_tokens?: unknown } | null;
  } | null;
  if (!u || typeof u.prompt_tokens !== 'number' || typeof u.completion_tokens !== 'number') return null;
  const cached = u.prompt_tokens_details?.cached_tokens;
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  return {
    promptTokens: u.prompt_tokens,
    completionTokens: u.completion_tokens,
    cachedPromptTokens: typeof cached === 'number' ? cached : 0,
    reasoningTokens: typeof reasoning === 'number' ? reasoning : 0,
  };
}

/**
 * fetch replacement for the OpenAI SDK. Allowed: POST …/chat/completions (non-streaming, with
 * max_completion_tokens, n ≤ 1, authorized model) — reserved and settled in the ledger — and the free
 * GET …/models metadata endpoint. Everything else is refused before leaving the process.
 */
export function guardedFetch(ledger: CostLedger, stage: string, inner: FetchLike = globalThis.fetch): FetchLike {
  return async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const label = labels.getStore();

    if (method === 'GET' && /\/models(\/[^/]+)?$/.test(url.pathname)) {
      const started = performance.now();
      const response = await inner(input, init);
      ledger.recordFree(stage, label?.kind ?? 'other', `GET ${url.pathname}`, {
        httpStatus: response.status,
        latencyMs: Math.round(performance.now() - started),
      });
      return response;
    }
    if (method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      throw new GuardPolicyError(`Endpoint não autorizado pelo guarda de custo: ${method} ${url.pathname}`);
    }
    if (typeof init?.body !== 'string') throw new GuardPolicyError('Corpo da requisição não inspecionável; chamada recusada.');

    const body = JSON.parse(init.body) as {
      model?: unknown;
      messages?: unknown;
      stream?: unknown;
      n?: unknown;
      max_completion_tokens?: unknown;
      max_tokens?: unknown;
    };
    if (typeof body.model !== 'string') throw new GuardPolicyError('Requisição sem modelo.');
    if (body.stream === true) throw new GuardPolicyError('Streaming não é permitido em execuções pagas controladas.');
    if (body.n !== undefined && body.n !== 1) throw new GuardPolicyError('n > 1 não é permitido.');
    if (!Number.isInteger(body.max_completion_tokens) || (body.max_completion_tokens as number) < 1) {
      throw new GuardPolicyError('max_completion_tokens é obrigatório em execuções pagas controladas.');
    }
    if (body.max_tokens !== undefined) throw new GuardPolicyError('max_tokens (legado) não é permitido; use max_completion_tokens.');

    const id = ledger.reserve({
      stage,
      model: body.model,
      kind: label?.kind ?? 'other',
      label: label?.label,
      inputTokens: inputTokenUpperBound(body.messages),
      outputTokens: body.max_completion_tokens as number,
    });

    const started = performance.now();
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      ledger.settleWorstCase(id, { latencyMs: Math.round(performance.now() - started), note: 'erro de rede ou cancelamento' });
      throw error;
    }
    if (!response.ok) {
      ledger.settleWorstCase(id, { httpStatus: response.status, latencyMs: Math.round(performance.now() - started), note: 'resposta de erro' });
      return response;
    }
    type CompletionJson = { usage?: unknown; choices?: { finish_reason?: string | null }[] };
    let json: CompletionJson | null = null;
    try {
      json = (await response.clone().json()) as CompletionJson;
    } catch {
      // keep the worst case below
    }
    const latencyMs = Math.round(performance.now() - started);
    const usage = toProviderUsage(json?.usage);
    const finishReason = json?.choices?.[0]?.finish_reason ?? null;
    if (usage) ledger.settle(id, usage, { httpStatus: response.status, latencyMs, finishReason });
    else ledger.settleWorstCase(id, { httpStatus: response.status, latencyMs, finishReason, note: 'uso não informado' });
    return response;
  };
}
