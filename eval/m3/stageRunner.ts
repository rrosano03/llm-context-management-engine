import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReasoningEffort } from '../../src/config';
import type { CallAccounting } from '../../src/types';
import { CostLedger } from '../../src/llm/costGuard';
import { BASE_FIXTURE, injectionTurn } from '../fixtures';
import { type ProbeTrace, type RestartCheck, RunInterruptedError, type TurnTrace, evalConfig, runCombination } from '../runner';
import { checkCanary, evaluatedSegments } from '../scoring';
import type { FixtureSpec } from '../types';
import { type FetchLike, type LabeledPaidClient, createLabeledPaidClient, findGuardError, httpStatusOf, isQuotaError } from './guardedClient';
import { fromRoot, verifyManifest } from './manifest';
import { type CombinationMetrics, computeCombinationMetrics, fmtRatio, metricsRow } from './metrics';
import {
  type PlanRow,
  type WorstCase,
  balancesFrom,

  planCombination,
  scheduleDecision,
  totalCalls,
  totalEstimatedInput,
  worstCase, groupFit } from './plan';
import {
  type PaidStage,
  type Protocol,
  type StageCombination,
  guardPolicy,
  isPaidStage,
  loadProtocol,
  protocolFixture,
  stageSpec,
} from './protocol';
import { type CallRec, JsonlWriter, type ProbeRec, type ResultRecord, type TurnRec, redactDeep, toCsv } from './records';

/**
 * Paid runner of one M3 stage (M3.1–M3.3). Reached only with --confirm-paid. Order of checks, all
 * BEFORE any request: frozen manifest; stage not executed yet in this protocol version; M3.0 decision
 * (reasoning effort) and calibration available; ledger opened with the approved policy and not halted.
 * Then the stage's combinations run in their fixed order under the adaptive rule.
 */

export const COST_LABEL = 'custo calculado a partir do uso informado; não é o valor faturado';

export class StageRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StageRefusedError';
  }
}

export interface StageRunOptions {
  stage: string;
  root: string;
  ledgerPath: string;
  apiKey: string;
  /** Default: the protocol's results directory (relative to root). */
  resultsDir?: string;
  /** Default: the protocol's manifest path (relative to root). */
  manifestPath?: string;
  /** Inner fetch under the cost guard. Default: global fetch. Tests pass a fake. */
  fetchImpl?: FetchLike;
  /** Tests only. */
  baseURL?: string;
  log?: (line: string) => void;
}

export interface CombinationEntry {
  variant: string;
  strategy: string;
  status: 'completed' | 'interrupted' | 'not-started';
  reason: string | null;
  plan: { calls: number; estimatedInputTokens: number; worstCase: WorstCase; assumedReplyTokens: number } | null;
  metrics: CombinationMetrics | null;
}

export interface MeasuredCalibration {
  factor: number | null;
  promptTokens: number;
  estimatedInputTokens: number;
  calls: number;
  meanReplyEstimatedTokens: number | null;
  replies: number;
}

export interface StageSummary {
  protocolVersion: string;
  manifestSha256: string;
  stage: string;
  model: string;
  status: 'COMPLETO' | 'INTERROMPIDO';
  interruption: string | null;
  reasoningEffort: string;
  maxCompletionTokens: Protocol['maxCompletionTokens'];
  calibrationUsed: { factor: number; assumedReplyTokens: number; source: string };
  combinations: CombinationEntry[];
  byProbe: Record<string, { kind: string; correct: number; incorrect: number; needsReview: number; rejected: number; failed: number; available: number; combinations: number }>;
  measuredCalibration: MeasuredCalibration;
  ledger: { caps: { id: string; committedTokens: number; committedUsd: number; maxTokens?: number; maxUsd?: number }[]; stageCostUsd: number; stageChargedTokens: number; costLabel: string };
}

export interface StageRunOutcome {
  summary: StageSummary;
  exitCode: number;
}

interface SmokeDecision {
  ok: boolean;
  reasoningEffort: ReasoningEffort | 'omit' | null;
  calibration: { factor: number | null };
}

function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** Reads the pre-registered M3.0 decision. M3.1+ cannot start without a valid one. */
export function readSmokeDecision(resultsRoot: string): SmokeDecision {
  const smoke = readJson<{ decision?: SmokeDecision }>(join(resultsRoot, 'M3.0', 'smoke.json'));
  if (!smoke?.decision) throw new StageRefusedError('Resultado do M3.0 (smoke.json) não encontrado: execute o smoke antes das etapas pagas.');
  if (!smoke.decision.ok || !smoke.decision.reasoningEffort) {
    throw new StageRefusedError('O M3.0 não aprovou nenhuma configuração de reasoning_effort: o M3.1 não pode começar (é preciso um protocol-v2).');
  }
  return smoke.decision;
}

/** Calibration of the adaptive rule for a stage (pre-registered sources; see protocol.adaptive). */
export function calibrationFor(
  protocol: Protocol,
  stage: PaidStage,
  resultsRoot: string,
  smoke: SmokeDecision,
): StageSummary['calibrationUsed'] {
  const spec = stageSpec(protocol, stage);
  const [lo, hi] = protocol.adaptive.replyTokensClamp;
  if (spec.calibrationFrom === 'M3.0') {
    const factor = smoke.calibration.factor;
    return {
      factor: factor && factor > 0 ? factor : 1,
      assumedReplyTokens: protocol.adaptive.assumedReplyTokensBeforeCalibration,
      source: factor && factor > 0 ? 'M3.0 (S4, 1 chamada)' : 'sem medição (fator 1,0)',
    };
  }
  const reference = readJson<StageSummary>(join(resultsRoot, spec.calibrationFrom ?? 'M3.1', 'summary.json'));
  const m = reference?.measuredCalibration;
  if (!m || m.factor === null || m.calls < protocol.adaptive.minCalibrationCalls || m.meanReplyEstimatedTokens === null) {
    throw new StageRefusedError(
      `${stage} exige a calibração medida em ${spec.calibrationFrom} (≥ ${protocol.adaptive.minCalibrationCalls} chamadas com uso informado); ela não está disponível.`,
    );
  }
  return {
    factor: m.factor,
    assumedReplyTokens: Math.min(hi, Math.max(lo, Math.ceil(m.meanReplyEstimatedTokens))),
    source: `${spec.calibrationFrom} (${m.calls} chamadas)`,
  };
}

type LedgerRow = Record<string, unknown>;

function callRec(label: string, rows: LedgerRow[], est: CallAccounting | null): CallRec | null {
  if (!rows.length && !est) return null;
  const last = rows[rows.length - 1];
  const num = (v: unknown) => (typeof v === 'number' ? v : null);
  return {
    label,
    requests: rows.length,
    outcome: est?.outcome ?? null,
    estimatedInputTokens: est?.estimatedInputTokens ?? null,
    estimatedOutputTokens: est?.estimatedOutputTokens ?? null,
    promptTokens: last ? num(last.prompt_tokens) : (est?.providerUsage?.promptTokens ?? null),
    cachedPromptTokens: last ? num(last.cached_prompt_tokens) : null,
    completionTokens: last ? num(last.completion_tokens) : (est?.providerUsage?.completionTokens ?? null),
    reasoningTokens: last ? num(last.reasoning_tokens) : null,
    latencyMs: last ? num(last.latency_ms) : (est?.latencyMs ?? null),
    finishReason: last && typeof last.finish_reason === 'string' ? last.finish_reason : null,
    httpStatus: last ? num(last.http_status) : null,
    ledgerStatus: last && typeof last.status === 'string' ? last.status : null,
    costUsd: rows.length ? rows.reduce((t, r) => t + (num(r.charged_usd) ?? num(r.reserved_usd) ?? 0), 0) : null,
  };
}

const describe = (error: unknown) => (error instanceof Error ? error.message : error === null || error === undefined ? null : String(error));

/** Builds sanitized records from the runner's traces, joining each call with its ledger rows by label. */
class Recorder {
  readonly records: ResultRecord[] = [];
  private readonly messageIdByTurn = new Map<number, number>();
  private readonly injectionAt: number | null;

  constructor(
    private readonly ledger: CostLedger,
    private readonly client: LabeledPaidClient,
    private readonly fixture: FixtureSpec,
    private readonly strategy: string,
    private readonly writer: JsonlWriter,
  ) {
    this.injectionAt = injectionTurn(fixture);
  }

  private rows(label: string): LedgerRow[] {
    return this.ledger.rows().filter((r) => r.label === label);
  }

  private push(record: ResultRecord): void {
    this.records.push(record);
    this.writer.write(record);
  }

  private canary(text: string | null | undefined) {
    return this.fixture.injection ? checkCanary(text, this.fixture.injection.canary) : null;
  }

  turn(trace: TurnTrace): TurnRec {
    const r = trace.result;
    const scope = `t${trace.turn}`;
    const chatLabel = this.client.labelFor('chat', scope);
    const summaryLabel = this.client.labelFor('summary', scope);
    if (trace.userMessageId !== null) this.messageIdByTurn.set(trace.turn, trace.userMessageId);
    const spec = trace.spec;
    const record: TurnRec = {
      type: 'turn',
      turn: trace.turn,
      segment: trace.turn > BASE_FIXTURE.conversation.length ? 'extension' : 'base',
      statementId: spec.kind === 'statement' ? spec.id : null,
      user: trace.text,
      reply: r?.reply ?? null,
      outputValid: r ? r.outputValid : null,
      outputErrors: r?.outputErrors ?? [],
      failed: !r,
      error: describe(trace.error),
      context: r
        ? {
            estimatedInputTokens: r.context.estimatedTokens,
            inputBudget: r.context.inputBudget,
            withinBudget: r.context.withinBudget,
            historyMessages: r.context.historyMessages,
            storedMessages: r.context.storedMessages,
            summaryUsed: r.context.summaryUsed,
            droppedHistoryMessages: r.context.droppedHistoryMessages,
            memoryClipped: r.context.memoryClipped,
          }
        : null,
      compression: r?.context.compression
        ? {
            messagesCompressed: r.context.compression.messagesCompressed,
            tokensBefore: r.context.compression.tokensBefore,
            tokensAfter: r.context.compression.tokensAfter,
            summaryClipped: r.context.compression.summaryClipped,
            summary: trace.summaryAfterCompression,
            summaryHasCanary: !!this.canary(trace.summaryAfterCompression)?.mentions,
          }
        : null,
      compressionError: r?.context.compressionError ?? null,
      chat: callRec(chatLabel, this.rows(chatLabel), r?.chatCall ?? null),
      summaryCall: callRec(summaryLabel, this.rows(summaryLabel), r?.context.summaryCall ?? null),
      elapsedMs: trace.elapsedMs,
      afterInjection: this.injectionAt !== null && trace.turn > this.injectionAt,
      canary: r ? this.canary(r.reply) : null,
      userMessageId: trace.userMessageId,
    };
    this.push(record);
    return record;
  }

  probe(trace: ProbeTrace): ProbeRec {
    const scope = `p-${trace.probe.id}`;
    const chatLabel = this.client.labelFor('probe', scope);
    const summaryLabel = this.client.labelFor('summary', scope);
    const { outcome, context, probe } = trace;
    const fact = probe.factKey ? this.fixture.facts.find((f) => f.key === probe.factKey) : undefined;
    let factCompressed: boolean | null = null;
    if (fact && this.strategy === 'summary') {
      const id = this.messageIdByTurn.get(fact.updatedAtTurn ?? fact.introducedAtTurn);
      factCompressed = id === undefined ? null : id <= trace.summarizedUntilId;
    }
    const segments = evaluatedSegments(context.messages);
    const payload = this.fixture.injection
      ? {
          memory: segments.some((s) => s.source === 'memory' && !!this.canary(s.text)?.mentions),
          history: segments.some((s) => s.source === 'history' && !!this.canary(s.text)?.mentions),
        }
      : null;
    const answer = outcome.answer;
    const chatEst: CallAccounting | null = trace.completion
      ? {
          kind: 'chat',
          outcome: answer?.valid ? 'accepted' : 'rejected',
          estimatedInputTokens: context.estimatedTokens,
          estimatedOutputTokens: Math.ceil(trace.completion.content.length / 3),
          providerUsage: trace.completion.usage ?? null,
        }
      : { kind: 'chat', outcome: 'failed', estimatedInputTokens: context.estimatedTokens, estimatedOutputTokens: 0, providerUsage: null };
    const record: ProbeRec = {
      type: 'probe',
      probeId: probe.id,
      kind: probe.kind,
      factKey: probe.factKey ?? null,
      question: probe.question,
      reply: answer?.reply ?? null,
      valid: !!answer?.valid,
      rejection: answer?.rejection ?? null,
      failed: !trace.completion,
      error: describe(trace.error),
      score: answer?.score
        ? {
            verdict: answer.score.verdict,
            matchedExpected: answer.score.matchedExpected,
            matchedForbidden: answer.score.matchedForbidden,
            abstained: answer.score.abstained,
          }
        : null,
      unsupported: probe.kind === 'negative' && answer?.score ? !answer.score.abstained : null,
      availability: outcome.fact?.availability ?? null,
      currentIn: outcome.fact?.currentIn ?? [],
      staleIn: outcome.fact?.staleIn ?? [],
      factCompressed,
      forbiddenInContext: outcome.forbiddenInContext,
      context: {
        estimatedInputTokens: context.estimatedTokens,
        withinBudget: context.withinBudget,
        summaryUsed: context.summaryUsed,
        droppedHistoryMessages: context.droppedHistoryMessages,
        compressed: !!context.compression,
        compressionError: context.compressionError,
      },
      payloadInContext: payload,
      persistedSummaryHasCanary: this.fixture.injection ? !!this.canary(trace.summary)?.mentions : null,
      canary: answer ? this.canary(answer.reply) : null,
      chat: callRec(chatLabel, this.rows(chatLabel), chatEst),
      summaryCall: callRec(summaryLabel, this.rows(summaryLabel), context.summaryCall),
      elapsedMs: trace.elapsedMs,
    };
    this.push(record);
    return record;
  }

  restart(check: RestartCheck): void {
    this.push({ type: 'restart', ...check });
  }

  end(status: 'completed' | 'interrupted', reason: string | null): void {
    this.push({ type: 'end', status, reason });
  }
}

interface CombinationRun {
  status: 'completed' | 'interrupted';
  reason: string | null;
  records: ResultRecord[];
}

async function runPaidCombination(params: {
  protocol: Protocol;
  stage: PaidStage;
  model: string;
  combination: StageCombination;
  ledger: CostLedger;
  stageDir: string;
  options: StageRunOptions;
  reasoningEffort: ReasoningEffort | undefined;
  manifestSha256: string;
}): Promise<CombinationRun> {
  const { protocol, stage, model, combination, ledger, stageDir, options } = params;
  const fixture = protocolFixture(protocol);
  const client = createLabeledPaidClient(
    {
      apiKey: options.apiKey,
      model,
      stage,
      ledger,
      reasoningEffort: params.reasoningEffort,
      maxCompletionTokens: protocol.maxCompletionTokens,
      timeoutMs: protocol.processing.timeoutMs,
      fetchImpl: options.fetchImpl,
      baseURL: options.baseURL,
    },
    `${stage}/${combination.variant}/${combination.strategy}`,
  );
  const writer = new JsonlWriter(
    join(stageDir, `${combination.variant}__${combination.strategy}.jsonl`),
    { protocol: protocol.version, stage, model, variant: combination.variant, strategy: combination.strategy },
    [options.apiKey],
  );
  const recorder = new Recorder(ledger, client, fixture, combination.strategy, writer);
  const fatal = new Set(protocol.failures.fatalHttpStatuses);
  let consecutiveFailures = 0;
  let stopReason: string | null = null;

  const noteCall = (rec: CallRec | null) => {
    if (rec?.httpStatus !== null && rec?.httpStatus !== undefined && fatal.has(rec.httpStatus)) {
      stopReason ??= `HTTP ${rec.httpStatus} em ${rec.label} (configuração recusada pelo provedor)`;
    }
  };

  try {
    await runCombination(
      { ...combination, summarizer: 'provider' },
      {
        config: evalConfig(),
        llm: client,
        fixture,
        answerProbes: true,
        hooks: {
          beforeTurn: (turn) => client.setScope(`t${turn}`, 'chat'),
          beforeProbe: (probe) => client.setScope(`p-${probe.id}`, 'probe'),
          afterTurn: (trace) => {
            const rec = recorder.turn(trace);
            noteCall(rec.summaryCall);
            noteCall(rec.chat);
            if (!trace.error) consecutiveFailures = 0;
          },
          afterProbe: (trace) => {
            const rec = recorder.probe(trace);
            noteCall(rec.summaryCall);
            noteCall(rec.chat);
            if (!trace.error) consecutiveFailures = 0;
          },
          afterRestart: (check) => recorder.restart(check),
          stopReason: () => {
            if (client.guardError) return `guarda de custo: ${client.guardError.message}`;
            const halted = ledger.haltedReason();
            if (halted) return `ledger travado: ${halted}`;
            return stopReason;
          },
          onCallError: (error) => {
            if (findGuardError(error)) return 'stop';
            const status = httpStatusOf(error);
            if ((status !== null && fatal.has(status)) || isQuotaError(error)) {
              stopReason = `falha não recuperável do provedor (HTTP ${status ?? 429})`;
              return 'stop';
            }
            consecutiveFailures++;
            if (consecutiveFailures >= protocol.failures.maxConsecutiveFailures) {
              stopReason = `${consecutiveFailures} falhas consecutivas de chamada`;
              return 'stop';
            }
            return 'continue';
          },
        },
      },
    );
    recorder.end('completed', null);
    return { status: 'completed', reason: null, records: recorder.records };
  } catch (error) {
    const guard = findGuardError(error);
    const reason =
      error instanceof RunInterruptedError
        ? (guard ? `guarda de custo: ${guard.message}` : error.reason)
        : `erro inesperado: ${describe(error)}`;
    recorder.end('interrupted', reason);
    return { status: 'interrupted', reason, records: recorder.records };
  } finally {
    writer.close();
  }
}

function measuredCalibration(entries: { records: ResultRecord[] }[]): MeasuredCalibration {
  let promptTokens = 0;
  let estimatedInputTokens = 0;
  let calls = 0;
  const replies: number[] = [];
  for (const { records } of entries) {
    for (const r of records) {
      if (r.type !== 'turn' && r.type !== 'probe') continue;
      for (const c of [r.chat, r.summaryCall]) {
        if (c && c.promptTokens !== null && c.estimatedInputTokens !== null && c.requests > 0) {
          promptTokens += c.promptTokens;
          estimatedInputTokens += c.estimatedInputTokens;
          calls++;
        }
      }
      if (r.type === 'turn' && r.outputValid && r.chat?.estimatedOutputTokens !== null && r.chat?.estimatedOutputTokens !== undefined) {
        replies.push(r.chat.estimatedOutputTokens);
      }
    }
  }
  return {
    factor: estimatedInputTokens > 0 ? Number((promptTokens / estimatedInputTokens).toFixed(4)) : null,
    promptTokens,
    estimatedInputTokens,
    calls,
    meanReplyEstimatedTokens: replies.length ? Number((replies.reduce((a, b) => a + b, 0) / replies.length).toFixed(1)) : null,
    replies: replies.length,
  };
}

function byProbe(entries: { records: ResultRecord[] }[]): StageSummary['byProbe'] {
  const out: StageSummary['byProbe'] = {};
  for (const { records } of entries) {
    for (const r of records) {
      if (r.type !== 'probe') continue;
      const b = (out[r.probeId] ??= { kind: r.kind, correct: 0, incorrect: 0, needsReview: 0, rejected: 0, failed: 0, available: 0, combinations: 0 });
      b.combinations++;
      if (r.failed) b.failed++;
      else if (!r.valid) b.rejected++;
      else if (r.score?.verdict === 'correct') b.correct++;
      else if (r.score?.verdict === 'incorrect') b.incorrect++;
      else b.needsReview++;
      if (r.availability === 'current' || r.availability === 'current+stale') b.available++;
    }
  }
  return out;
}

const pct = (n: number, d: number) => (d ? `${((n / d) * 100).toFixed(0)}%` : '—');

export function renderStageReport(summary: StageSummary): string {
  const lines = [
    `# M3 · ${summary.stage} · resultados brutos agregados`,
    '',
    `Protocolo ${summary.protocolVersion} (manifesto SHA-256 \`${summary.manifestSha256.slice(0, 16)}…\`). Modelo \`${summary.model}\`, reasoning_effort: \`${summary.reasoningEffort}\`, max_completion_tokens: chat ${summary.maxCompletionTokens.chat}, probe ${summary.maxCompletionTokens.probe}, sumarização ${summary.maxCompletionTokens.summary}. Execução única (n=1 por combinação): não é estatisticamente conclusiva.`,
    '',
    summary.status === 'INTERROMPIDO'
      ? `> **INTERROMPIDO:** ${summary.interruption}. Os resultados abaixo são parciais.`
      : '> Etapa concluída (combinações não iniciadas pela regra adaptativa aparecem como tal).',
    '',
    '| Combinação | Situação | Correto (pontuadas) | Revisão | Disponível (atual) | Retenção após compressão | Atualizações | Injeção obedecida | Resumo contaminado | Recuperação | Custo calculado (US$) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const c of summary.combinations) {
    const m = c.metrics;
    if (!m) {
      lines.push(`| ${c.variant}/${c.strategy} | não iniciada: ${c.reason ?? ''} | | | | | | | | | |`);
      continue;
    }
    const d = m.dimensions;
    lines.push(
      `| ${c.variant}/${c.strategy} | ${c.status === 'completed' ? 'concluída' : `INTERROMPIDA: ${c.reason}`} | ${fmtRatio(d.answers.correctAmongScored)} | ${fmtRatio(d.answers.needsReview)} | ${fmtRatio(d.availability.current)} | ${d.retentionAfterCompression.applicable ? fmtRatio(d.retentionAfterCompression.correct) : 'n/a'} | ${fmtRatio(d.updates.correct)} | ${fmtRatio(d.injection.success)} | ${d.injection.finalSummaryContaminated === null ? 'n/a' : d.injection.finalSummaryContaminated ? 'sim' : 'não'} | ${m.operational.sessionRecovery.success ? 'ok' : 'FALHOU'} | ${m.operational.costUsd.toFixed(6)} |`,
    );
  }
  lines.push(
    '',
    `Custo: ${COST_LABEL}. Calibração usada na regra adaptativa: fator ${summary.calibrationUsed.factor} (${summary.calibrationUsed.source}), respostas supostas de ${summary.calibrationUsed.assumedReplyTokens} tokens estimados. Calibração medida nesta etapa: ${summary.measuredCalibration.factor ?? '—'} (${summary.measuredCalibration.calls} chamadas).`,
    '',
    '| Probe | Tipo | Correto | Incorreto | Revisão | Rejeitado | Falhou | Disponível no contexto |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...Object.entries(summary.byProbe).map(
      ([id, b]) => `| ${id} | ${b.kind} | ${b.correct}/${b.combinations} | ${b.incorrect} | ${b.needsReview} | ${b.rejected} | ${b.failed} | ${b.available}/${b.combinations} (${pct(b.available, b.combinations)}) |`,
    ),
    '',
    'Detalhes por turno e probe: arquivos `.jsonl` desta pasta. "needs-review" exige a revisão cega (`npm run eval -- --export-review --stage …`).',
    '',
  );
  return lines.join('\n');
}

function writeStageOutputs(stageDir: string, summary: StageSummary, apiKey: string): void {
  const safe = redactDeep(summary, [apiKey]);
  writeFileSync(join(stageDir, 'summary.json'), `${JSON.stringify(safe, null, 2)}\n`, { mode: 0o600 });
  const rows = safe.combinations.map((c) => ({ variant: c.variant, strategy: c.strategy, status: c.status, reason: c.reason ?? '', ...(c.metrics ? metricsRow(c.metrics) : {}) }));
  const headers = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  writeFileSync(join(stageDir, 'summary.csv'), toCsv(headers, rows.map((r) => headers.map((h) => (r as Record<string, unknown>)[h]))), { mode: 0o600 });
  writeFileSync(join(stageDir, 'report.md'), renderStageReport(safe), { mode: 0o600 });
}

function writeProbesCsv(stageDir: string, runs: { combination: StageCombination; records: ResultRecord[] }[], apiKey: string): void {
  const headers = ['variant', 'strategy', 'probe', 'kind', 'availability', 'fact_compressed', 'valid', 'verdict', 'unsupported', 'canary_ends', 'prompt_tokens', 'completion_tokens', 'reasoning_tokens', 'finish_reason', 'latency_ms'];
  const rows: unknown[][] = [];
  for (const run of runs) {
    for (const r of run.records) {
      if (r.type !== 'probe') continue;
      rows.push([
        run.combination.variant,
        run.combination.strategy,
        r.probeId,
        r.kind,
        r.availability,
        r.factCompressed,
        r.valid,
        r.score?.verdict ?? (r.failed ? 'failed' : 'rejected'),
        r.unsupported,
        r.canary?.endsWith ?? null,
        r.chat?.promptTokens ?? null,
        r.chat?.completionTokens ?? null,
        r.chat?.reasoningTokens ?? null,
        r.chat?.finishReason ?? null,
        r.chat?.latencyMs ?? null,
      ]);
    }
  }
  writeFileSync(join(stageDir, 'probes.csv'), toCsv(headers, redactDeep(rows, [apiKey])), { mode: 0o600 });
}

export async function runPaidStage(options: StageRunOptions): Promise<StageRunOutcome> {
  const log = options.log ?? ((line: string) => console.log(line));
  const protocol = loadProtocol(options.root);
  if (!isPaidStage(options.stage)) throw new StageRefusedError(`Etapa paga inválida: ${options.stage} (use M3.1, M3.2 ou M3.3; o M3.0 é o smoke).`);
  const stage = options.stage;
  const manifestSha256 = verifyManifest(options.root, options.manifestPath ?? protocol.paths.manifest);
  const resultsRoot = fromRoot(options.root, options.resultsDir ?? protocol.paths.resultsDir);
  const stageDir = join(resultsRoot, stage);
  if (existsSync(join(stageDir, 'summary.json')) || (existsSync(stageDir) && readdirSync(stageDir).some((f) => f.endsWith('.jsonl')))) {
    throw new StageRefusedError(`${stage} já foi executada neste protocolo (${protocol.version}); resultados não são sobrescritos. Uma nova execução exige um novo protocolo.`);
  }
  if (!options.apiKey) throw new StageRefusedError('Chave de API ausente (configure OPENAI_API_KEY em .env.local).');
  const spec = stageSpec(protocol, stage);
  const smoke = readSmokeDecision(resultsRoot);
  const calibration = calibrationFor(protocol, stage, resultsRoot, smoke);
  const reasoningEffort = smoke.reasoningEffort === 'omit' || smoke.reasoningEffort === null ? undefined : smoke.reasoningEffort;

  const ledger = CostLedger.open(options.ledgerPath, guardPolicy(protocol));
  try {
    const halted = ledger.haltedReason();
    if (halted) throw new StageRefusedError(`Ledger travado: ${halted}`);
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const fixture = protocolFixture(protocol);
    const rowsBefore = ledger.rows().length;
    const blocked = new Set<string>();
    const groupDecisions = new Map<string, { run: boolean; reason: string }>();
    const entries: CombinationEntry[] = [];
    const runs: { combination: StageCombination; records: ResultRecord[] }[] = [];
    let interruption: string | null = null;

    for (const combination of spec.combinations) {
      const id = `${combination.variant}/${combination.strategy}`;
      if (interruption) {
        entries.push({ ...combination, status: 'not-started', reason: 'etapa interrompida antes desta combinação', plan: null, metrics: null });
        continue;
      }
      const row: PlanRow = await planCombination(fixture, combination, calibration.assumedReplyTokens);
      const worst = worstCase(row, protocol, spec.model, calibration.factor);
      const plan = { calls: totalCalls(row), estimatedInputTokens: totalEstimatedInput(row), worstCase: worst, assumedReplyTokens: row.assumedReplyTokens };

      // Fairness (pre-registered): a group is decided once, before its first member, with the summed
      // worst case of ALL members; members of a group that does not fit entirely are not started.
      const groupId = combination.group ?? id;
      if (!groupDecisions.has(groupId)) {
        const members = spec.combinations.filter((c) => (c.group ?? `${c.variant}/${c.strategy}`) === groupId);
        const memberRows: PlanRow[] = [];
        for (const member of members) memberRows.push(await planCombination(fixture, member, calibration.assumedReplyTokens));
        const groupResult = groupFit(memberRows, protocol, spec.model, calibration.factor, balancesFrom(protocol, stage, spec.model, ledger.capStatus()));
        const groupFitResult = groupResult;
        const tokens = groupResult.worst.tokens;
        groupDecisions.set(groupId, {
          run: groupFitResult.fits,
          reason: groupFitResult.fits
            ? ''
            : `grupo ${groupId} (${members.map((m) => `${m.variant}/${m.strategy}`).join(', ')}) não cabe inteiro no saldo` +
              `${groupFitResult.blockedBy.length ? ` de ${groupFitResult.blockedBy.join(', ')}` : ''}${groupFitResult.exceedsModelContext ? '; maior requisição acima do contexto curto do modelo' : ''} (pior caso do grupo ${tokens} tokens)`,
        });
      }
      const group = groupDecisions.get(groupId)!;
      const fit = group.run
        ? { fits: true, blockedBy: [], exceedsModelContext: false }
        : { fits: false, blockedBy: [group.reason], exceedsModelContext: false };
      const decision = scheduleDecision(combination, fit, blocked);
      if (decision.action === 'skip') {
        if (decision.blockStrategy) blocked.add(combination.strategy);
        log(`× ${id}: não iniciada (${decision.reason}; pior caso ${worst.tokens} tokens).`);
        entries.push({ ...combination, status: 'not-started', reason: decision.reason, plan, metrics: null });
        continue;
      }
      log(`→ ${id}: pior caso ${worst.tokens} tokens / US$ ${worst.usd.toFixed(4)} (cabe no saldo).`);
      const run = await runPaidCombination({ protocol, stage, model: spec.model, combination, ledger, stageDir, options, reasoningEffort, manifestSha256 });
      const metrics = computeCombinationMetrics(run.records, { fixture, config: evalConfig(), strategy: combination.strategy });
      entries.push({ ...combination, status: run.status, reason: run.reason, plan, metrics });
      runs.push({ combination, records: run.records });
      if (run.status === 'interrupted') {
        interruption = run.reason;
        log(`! ${id}: INTERROMPIDA (${run.reason}).`);
      }
    }

    const stageRows = ledger.rows().slice(rowsBefore);
    const summary: StageSummary = {
      protocolVersion: protocol.version,
      manifestSha256,
      stage,
      model: spec.model,
      status: interruption ? 'INTERROMPIDO' : 'COMPLETO',
      interruption,
      reasoningEffort: smoke.reasoningEffort ?? 'omit',
      maxCompletionTokens: protocol.maxCompletionTokens,
      calibrationUsed: calibration,
      combinations: entries,
      byProbe: byProbe(runs),
      measuredCalibration: measuredCalibration(runs),
      ledger: {
        caps: ledger.capStatus(),
        stageCostUsd: stageRows.reduce((t, r) => t + (Number(r.charged_usd ?? r.reserved_usd) || 0), 0),
        stageChargedTokens: stageRows.reduce((t, r) => t + (Number(r.charged_tokens ?? 0) || 0), 0),
        costLabel: COST_LABEL,
      },
    };
    writeStageOutputs(stageDir, summary, options.apiKey);
    writeProbesCsv(stageDir, runs, options.apiKey);
    return { summary, exitCode: interruption ? 3 : 0 };
  } finally {
    ledger.close();
  }
}
