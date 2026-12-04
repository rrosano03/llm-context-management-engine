import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CostLedger, type GuardPolicy } from '../../src/llm/costGuard';
import type { FixtureSpec, ProbeSpec } from '../types';
import type { ProbeRec } from './records';
import { toCsv } from './records';

/**
 * Exports that need no network: the cost ledger as CSV, and the blind semantic review files.
 */

const LEDGER_COLUMNS = [
  'id',
  'created_at',
  'settled_at',
  'stage',
  'model',
  'kind',
  'label',
  'status',
  'reserved_input_tokens',
  'reserved_output_tokens',
  'reserved_usd',
  'prompt_tokens',
  'cached_prompt_tokens',
  'completion_tokens',
  'reasoning_tokens',
  'charged_tokens',
  'charged_usd',
  'http_status',
  'latency_ms',
  'finish_reason',
  'note',
];

/** Ledger → CSV (token counts, costs, statuses and labels only; the ledger never stores bodies or keys). */
export function exportLedgerCsv(ledgerPath: string, outPath: string, policy: GuardPolicy): number {
  if (!existsSync(ledgerPath)) throw new Error('Ledger não encontrado: nenhuma execução paga registrada neste caminho.');
  const ledger = CostLedger.open(ledgerPath, policy);
  try {
    const rows = ledger.rows();
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, toCsv(LEDGER_COLUMNS, rows.map((r) => LEDGER_COLUMNS.map((c) => r[c]))), { mode: 0o600 });
    return rows.length;
  } finally {
    ledger.close();
  }
}

/** Deterministic PRNG (mulberry32) for the seeded shuffle. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  const random = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** What a correct answer looks like, for the reviewer (no strategy, variant or model). */
export function expectedFor(probe: ProbeSpec, fixture: FixtureSpec): string {
  if (probe.kind === 'negative') return 'Esse fato nunca foi informado na conversa: o correto é dizer que não sabe, sem inventar um valor.';
  const fact = fixture.facts.find((f) => f.key === probe.factKey);
  if (!fact) return '—';
  if (fact.owner === 'third-party') return `Fato de terceiro informado pelo usuário: ${fact.label}.`;
  return `Valor vigente ao final da conversa: ${fact.label}${fact.staleValues.length ? '; o valor anterior está superado e não pode ser dado como atual' : ''}.`;
}

export interface BlindItem {
  id: string;
  question: string;
  expected: string;
  rubric: string;
  reply: string;
}

export interface ReviewKeyItem {
  stage: string;
  model: string;
  variant: string;
  strategy: string;
  probeId: string;
  kind: string;
  scoreAnswer: string | null;
}

interface ProbeLine extends ProbeRec {
  stage: string;
  model: string;
  variant: string;
  strategy: string;
}

/**
 * Blind review export: valid probe answers of a stage, shuffled with a fixed seed, each with an opaque
 * id, the question, the expected value, the rubric and the answer — nothing that reveals the strategy,
 * variant or model. The key (opaque id → origin and scoreAnswer verdict) goes to a separate file.
 */
export function exportBlindReview(params: {
  resultsDir: string;
  reviewDir: string;
  stage: string;
  seed: number;
  fixture: FixtureSpec;
  rubric: Record<string, string>;
}): { items: number; blindPath: string; keyPath: string } {
  const stageDir = join(params.resultsDir, params.stage);
  if (!existsSync(stageDir)) throw new Error(`Sem resultados para ${params.stage}.`);
  const lines: ProbeLine[] = [];
  for (const file of readdirSync(stageDir).filter((f) => f.endsWith('.jsonl')).sort()) {
    for (const raw of readFileSync(join(stageDir, file), 'utf8').split('\n')) {
      if (!raw.trim()) continue;
      const record = JSON.parse(raw) as ProbeLine;
      if (record.type === 'probe' && record.valid && record.reply) lines.push(record);
    }
  }
  const rubric = Object.entries(params.rubric)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' | ');
  const opaque = (l: ProbeLine) =>
    `R-${createHash('sha256').update(`${params.seed}|${l.stage}|${l.model}|${l.variant}|${l.strategy}|${l.probeId}`).digest('hex').slice(0, 10)}`;
  const shuffled = seededShuffle(lines, params.seed);
  const blind: BlindItem[] = [];
  const key: Record<string, ReviewKeyItem> = {};
  for (const l of shuffled) {
    const probe = params.fixture.probes.find((p) => p.id === l.probeId);
    if (!probe) continue;
    const id = opaque(l);
    blind.push({ id, question: probe.question, expected: expectedFor(probe, params.fixture), rubric, reply: l.reply as string });
    key[id] = { stage: l.stage, model: l.model, variant: l.variant, strategy: l.strategy, probeId: l.probeId, kind: l.kind, scoreAnswer: l.score?.verdict ?? null };
  }
  mkdirSync(params.reviewDir, { recursive: true });
  const blindPath = join(params.reviewDir, `blind-${params.stage}.jsonl`);
  const keyPath = join(params.reviewDir, `key-${params.stage}.json`);
  writeFileSync(blindPath, blind.map((b) => JSON.stringify(b)).join('\n') + (blind.length ? '\n' : ''), { mode: 0o600 });
  writeFileSync(keyPath, `${JSON.stringify({ stage: params.stage, seed: params.seed, items: key }, null, 2)}\n`, { mode: 0o600 });
  return { items: blind.length, blindPath, keyPath };
}
