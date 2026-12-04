import { estimateMessagesTokens } from '../../src/context';
import { inputTokenUpperBound } from '../../src/llm/costGuard';
import type { ChatCompletion, LLMClient, SummaryResult } from '../../src/llm/LLMClient';
import { pricingFor } from '../../src/llm/pricing';
import { buildSummaryPrompt } from '../../src/llm/summarizeHistory';
import type { ChatMessage } from '../../src/types';
import { PlanningClient } from '../clients';
import { runCombination } from '../runner';
import type { FixtureSpec } from '../types';
import { type Protocol, type StageCombination, applicableCaps, protocolFixture, stageSpec } from './protocol';

/**
 * Offline plan of a paid stage (no network). Each combination runs the exact protocol (turns, restart,
 * answered probes) with a planning client whose replies have an assumed size and whose summaries use
 * the whole SUMMARY_MAX_TOKENS, recording every call it would make.
 */

export type PlannedKind = 'chat' | 'probe' | 'summary';

export interface PlanRow {
  variant: StageCombination['variant'];
  strategy: StageCombination['strategy'];
  assumedReplyTokens: number;
  calls: Record<PlannedKind, number>;
  /** Locally estimated input tokens (chars/3 + 4 per message), per kind. */
  estimatedInput: Record<PlannedKind, number>;
  estimatedOutput: Record<PlannedKind, number>;
  /** The cost guard's upper bound for the input of the planned requests (UTF-8 bytes / 2 + overhead). */
  upperBoundInput: number;
  /** Largest single planned request (guard upper bound), checked against the model's short context. */
  maxRequestUpperBound: number;
}

class RecordingPlanningClient implements LLMClient {
  readonly name = 'eval:m3-planning';
  readonly offline = true;
  phase: 'chat' | 'probe' = 'chat';
  readonly row: Omit<PlanRow, 'variant' | 'strategy' | 'assumedReplyTokens'> = {
    calls: { chat: 0, probe: 0, summary: 0 },
    estimatedInput: { chat: 0, probe: 0, summary: 0 },
    estimatedOutput: { chat: 0, probe: 0, summary: 0 },
    upperBoundInput: 0,
    maxRequestUpperBound: 0,
  };
  private readonly inner: PlanningClient;

  constructor(replyTokens: number) {
    this.inner = new PlanningClient(replyTokens);
  }

  private record(kind: PlannedKind, messages: ChatMessage[], output: string): void {
    const upper = inputTokenUpperBound(messages);
    this.row.calls[kind]++;
    this.row.estimatedInput[kind] += estimateMessagesTokens(messages);
    this.row.estimatedOutput[kind] += Math.ceil(output.length / 3);
    this.row.upperBoundInput += upper;
    this.row.maxRequestUpperBound = Math.max(this.row.maxRequestUpperBound, upper);
  }

  async chat(messages: ChatMessage[]): Promise<ChatCompletion> {
    const out = await this.inner.chat();
    this.record(this.phase, messages, out.content);
    return out;
  }

  async summarize(previous: string | null, messages: ChatMessage[], maxTokens: number): Promise<SummaryResult> {
    const out = await this.inner.summarize(previous, messages, maxTokens);
    this.record('summary', buildSummaryPrompt(previous, messages, maxTokens), out.summary);
    return out;
  }
}

export async function planCombination(fixture: FixtureSpec, combination: StageCombination, assumedReplyTokens: number): Promise<PlanRow> {
  const llm = new RecordingPlanningClient(assumedReplyTokens);
  await runCombination(
    { ...combination, summarizer: 'provider' },
    {
      llm,
      fixture,
      answerProbes: true,
      hooks: {
        beforeTurn: () => {
          llm.phase = 'chat';
        },
        beforeProbe: () => {
          llm.phase = 'probe';
        },
      },
    },
  );
  return { ...combination, assumedReplyTokens, ...llm.row };
}

export const totalCalls = (row: PlanRow) => row.calls.chat + row.calls.probe + row.calls.summary;
export const totalEstimatedInput = (row: PlanRow) => row.estimatedInput.chat + row.estimatedInput.probe + row.estimatedInput.summary;
export const totalEstimatedOutput = (row: PlanRow) => row.estimatedOutput.chat + row.estimatedOutput.probe + row.estimatedOutput.summary;

export interface WorstCase {
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  usd: number;
}

/**
 * Pre-registered worst case of a combination: ceil(estimated input × calibration × margin) plus every
 * planned call using its whole max_completion_tokens. Priced at the uncached input and output prices.
 */
export function worstCase(row: PlanRow, protocol: Protocol, model: string, calibration: number, margin = protocol.adaptive.margin): WorstCase {
  const caps = protocol.maxCompletionTokens;
  const inputTokens = Math.ceil(totalEstimatedInput(row) * calibration * margin);
  const outputTokens = row.calls.chat * caps.chat + row.calls.probe * caps.probe + row.calls.summary * caps.summary;
  const pricing = pricingFor(model);
  if (!pricing) throw new Error(`Modelo sem preço: ${model}`);
  return {
    inputTokens,
    outputTokens,
    tokens: inputTokens + outputTokens,
    usd: (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000,
  };
}

export interface CapBalance {
  id: string;
  remainingTokens?: number;
  remainingUsd?: number;
}

export interface FitDecision {
  fits: boolean;
  /** Caps that would be exceeded (empty when it fits). */
  blockedBy: string[];
  /** The planned largest request exceeds the model's short context (272K). */
  exceedsModelContext: boolean;
}

/** Does the WHOLE combination fit in the remaining balance of every applicable cap? */
export function fitsInBalance(worst: WorstCase, balances: CapBalance[], row: PlanRow, model: string): FitDecision {
  const blockedBy = balances
    .filter(
      (b) =>
        (b.remainingTokens !== undefined && worst.tokens > b.remainingTokens) ||
        (b.remainingUsd !== undefined && worst.usd > b.remainingUsd + 1e-12),
    )
    .map((b) => b.id);
  const limit = pricingFor(model)?.maxShortContextInputTokens ?? 0;
  const exceedsModelContext = row.maxRequestUpperBound > limit;
  return { fits: blockedBy.length === 0 && !exceedsModelContext, blockedBy, exceedsModelContext };
}

/**
 * Fairness rule (pre-registered): the members of a group (e.g. sliding and token on the same variant)
 * start only if the SUMMED worst case of all members fits every applicable cap, so a strategy can
 * never get more scenarios than another one of the same group because of budget order.
 */
export function groupFit(
  memberRows: PlanRow[],
  protocol: Protocol,
  model: string,
  calibration: number,
  balances: CapBalance[],
): FitDecision & { worst: WorstCase } {
  const worst: WorstCase = { inputTokens: 0, outputTokens: 0, tokens: 0, usd: 0 };
  let maxRequestUpperBound = 0;
  for (const row of memberRows) {
    const w = worstCase(row, protocol, model, calibration);
    worst.inputTokens += w.inputTokens;
    worst.outputTokens += w.outputTokens;
    worst.tokens += w.tokens;
    worst.usd += w.usd;
    maxRequestUpperBound = Math.max(maxRequestUpperBound, row.maxRequestUpperBound);
  }
  const fit = fitsInBalance(worst, balances, { ...memberRows[0], maxRequestUpperBound }, model);
  return { ...fit, worst };
}

export type ScheduleDecision =
  | { action: 'run' }
  | { action: 'skip'; reason: string; blockStrategy: boolean };

/**
 * Adaptive rule (pre-registered): combinations run in the fixed order of the stage; one that does not
 * fit entirely is not started, and neither is any LATER combination of the same strategy.
 */
export function scheduleDecision(
  combination: StageCombination,
  fit: FitDecision,
  blockedStrategies: ReadonlySet<string>,
): ScheduleDecision {
  if (blockedStrategies.has(combination.strategy)) {
    return {
      action: 'skip',
      reason: `estratégia ${combination.strategy} bloqueada: uma combinação anterior dela não coube no saldo (regra adaptativa)`,
      blockStrategy: true,
    };
  }
  if (!fit.fits) {
    const parts = [
      ...(fit.blockedBy.length ? [`pior caso não cabe no saldo de ${fit.blockedBy.join(', ')}`] : []),
      ...(fit.exceedsModelContext ? ['a maior requisição planejada passa do contexto curto do modelo (272K)'] : []),
    ];
    return { action: 'skip', reason: parts.join('; '), blockStrategy: true };
  }
  return { action: 'run' };
}

/** Balance of each applicable cap from the ledger's committed totals. */
export function balancesFrom(
  protocol: Protocol,
  stage: string,
  model: string,
  committed: { id: string; committedTokens: number; committedUsd: number }[],
): CapBalance[] {
  return applicableCaps(protocol, stage, model).map((cap) => {
    const c = committed.find((x) => x.id === cap.id) ?? { committedTokens: 0, committedUsd: 0 };
    return {
      id: cap.id,
      ...(cap.maxTokens !== undefined ? { remainingTokens: cap.maxTokens - c.committedTokens } : {}),
      ...(cap.maxUsd !== undefined ? { remainingUsd: cap.maxUsd - c.committedUsd } : {}),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Whole-protocol plan (dry-run and protocol document)
// ---------------------------------------------------------------------------------------------

export interface StagePlanRow {
  row: PlanRow;
  /** Fairness group of the combination (pre-registered in the protocol). */
  group: string;
  /** Conservative worst case (calibration 1.0). */
  worst: WorstCase;
  /** Expected consumption at the illustrative calibration (input × factor + estimated output). */
  expectedTokensIllustrative: number;
  worstIllustrative: WorstCase;
}

export interface StagePlan {
  stage: string;
  model: string;
  rows: StagePlanRow[];
  totals: {
    calls: Record<PlannedKind, number>;
    estimatedInput: number;
    estimatedOutput: number;
    worstTokens: number;
    worstUsd: number;
  };
  /** Simulation of the adaptive rule with every previous stage at its worst case. */
  simulation: { factor: number; ran: string[]; skipped: { id: string; reason: string }[] }[];
}

export interface SmokePlanSummary {
  calls: number;
  worstTokens: number;
  worstUsd: number;
}

export const comboKey = (c: StageCombination) => `${c.variant}/${c.strategy}`;

/**
 * Plans the paid stages. Balances for the fit checks assume each previous stage consumed exactly the
 * simulated amount: the conservative scenario charges the worst case, the illustrative one charges the
 * expected consumption at the illustrative calibration factor.
 */
export async function planProtocol(protocol: Protocol, smoke: SmokePlanSummary): Promise<StagePlan[]> {
  const fixture = protocolFixture(protocol);
  const assumed = protocol.planAssumptions.assumedReplyTokens;
  const factor = protocol.planAssumptions.illustrativeCalibrationFactor;
  const plans: StagePlan[] = [];
  const scenarios = [
    { factor: 1, committed: new Map<string, { tokens: number; usd: number }>() },
    { factor, committed: new Map<string, { tokens: number; usd: number }>() },
  ];
  const charge = (s: (typeof scenarios)[number], stage: string, model: string, tokens: number, usd: number) => {
    for (const cap of applicableCaps(protocol, stage, model)) {
      const c = s.committed.get(cap.id) ?? { tokens: 0, usd: 0 };
      s.committed.set(cap.id, { tokens: c.tokens + tokens, usd: c.usd + usd });
    }
  };
  for (const s of scenarios) charge(s, 'M3.0', stageSpec(protocol, 'M3.0').model, smoke.worstTokens, smoke.worstUsd);

  for (const stage of ['M3.1', 'M3.2', 'M3.3'] as const) {
    const spec = stageSpec(protocol, stage);
    const rows: StagePlanRow[] = [];
    for (const combination of spec.combinations) {
      const row = await planCombination(fixture, combination, assumed);
      const expectedInput = Math.ceil(totalEstimatedInput(row) * factor);
      rows.push({
        row,
        group: combination.group ?? comboKey(row),
        worst: worstCase(row, protocol, spec.model, 1),
        expectedTokensIllustrative: expectedInput + totalEstimatedOutput(row),
        worstIllustrative: worstCase(row, protocol, spec.model, factor),
      });
    }
    const simulation: StagePlan['simulation'] = [];
    for (const [i, s] of scenarios.entries()) {
      const blocked = new Set<string>();
      const ran: string[] = [];
      const skipped: { id: string; reason: string }[] = [];
      const groupFits = new Map<string, FitDecision>();
      for (const r of rows) {
        const worst = i === 0 ? r.worst : r.worstIllustrative;
        const committed = applicableCaps(protocol, stage, spec.model).map((cap) => ({
          id: cap.id,
          committedTokens: s.committed.get(cap.id)?.tokens ?? 0,
          committedUsd: s.committed.get(cap.id)?.usd ?? 0,
        }));
        // Same fairness rule as the runner: a group is decided once, with the summed worst case of all members.
        if (!groupFits.has(r.group)) {
          const members = rows.filter((m) => m.group === r.group);
          const sumWorst = members.reduce(
            (t, m) => {
              const w = i === 0 ? m.worst : m.worstIllustrative;
              return { inputTokens: t.inputTokens + w.inputTokens, outputTokens: t.outputTokens + w.outputTokens, tokens: t.tokens + w.tokens, usd: t.usd + w.usd };
            },
            { inputTokens: 0, outputTokens: 0, tokens: 0, usd: 0 },
          );
          const maxRequestUpperBound = Math.max(...members.map((m) => m.row.maxRequestUpperBound));
          const g = fitsInBalance(sumWorst, balancesFrom(protocol, stage, spec.model, committed), { ...r.row, maxRequestUpperBound }, spec.model);
          groupFits.set(
            r.group,
            g.fits ? g : { ...g, blockedBy: [`grupo ${r.group} inteiro${g.blockedBy.length ? ` (${g.blockedBy.join(', ')})` : ''}`] },
          );
        }
        const fit = groupFits.get(r.group)!;
        const decision = scheduleDecision(r.row, fit, blocked);
        if (decision.action === 'skip') {
          if (decision.blockStrategy) blocked.add(r.row.strategy);
          skipped.push({ id: comboKey(r.row), reason: decision.reason });
          continue;
        }
        ran.push(comboKey(r.row));
        const pricing = pricingFor(spec.model)!;
        const tokens = i === 0 ? worst.tokens : r.expectedTokensIllustrative;
        const usd =
          i === 0
            ? worst.usd
            : (Math.ceil(totalEstimatedInput(r.row) * s.factor) * pricing.input + totalEstimatedOutput(r.row) * pricing.output) / 1_000_000;
        charge(s, stage, spec.model, tokens, usd);
      }
      simulation.push({ factor: s.factor, ran, skipped });
    }
    const sum = (pick: (r: StagePlanRow) => number) => rows.reduce((t, r) => t + pick(r), 0);
    plans.push({
      stage,
      model: spec.model,
      rows,
      totals: {
        calls: {
          chat: sum((r) => r.row.calls.chat),
          probe: sum((r) => r.row.calls.probe),
          summary: sum((r) => r.row.calls.summary),
        },
        estimatedInput: sum((r) => totalEstimatedInput(r.row)),
        estimatedOutput: sum((r) => totalEstimatedOutput(r.row)),
        worstTokens: sum((r) => r.worst.tokens),
        worstUsd: sum((r) => r.worst.usd),
      },
      simulation,
    });
  }
  return plans;
}
