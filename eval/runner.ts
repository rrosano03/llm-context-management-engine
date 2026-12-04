import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ChatService, type ContextBuild, type TurnResult } from '../src/chat/ChatService';
import { type AppConfig, loadConfig } from '../src/config';
import { estimateTokens } from '../src/context';
import type { UsageByKind } from '../src/db/UsageRepository';
import type { ChatCompletion, LLMClient } from '../src/llm/LLMClient';
import { sanitize, validateOutput } from '../src/validation/validators';
import { STRATEGIES, type Strategy } from '../src/types';
import { type SummarizerId, SUMMARIZERS, createSummarizerClient } from './clients';
import { BASE_FIXTURE, fixtureTurns } from './fixtures';
import {
  type AnswerScore,
  type AvailabilityCounts,
  type FactAvailability,
  countAvailability,
  evaluatedSegments,
  matchAnchors,
  normalize,
  scoreAnswer,
  scoreAvailability,
} from './scoring';
import { type Anchor, type FixtureSpec, type ProbeSpec, type TurnSpec, VARIANTS, type Variant } from './types';

/**
 * Fixed evaluation configuration. It ignores the environment and .env files so results are
 * reproducible. The window is smaller than the application default so that a 40-turn
 * conversation triggers several successive compressions.
 */
export const EVAL_OVERRIDES: Partial<AppConfig> = {
  maxContextTokens: 2048,
  responseReserveTokens: 256,
  compressThresholdTokens: 900,
  compressTargetTokens: 450,
  keepRecentMessages: 6,
  slidingWindowSize: 10,
  summaryMaxTokens: 160,
  maxInputChars: 2000,
};

export function evalConfig(): AppConfig {
  return loadConfig({}, { ...EVAL_OVERRIDES, provider: 'mock', dbPath: ':memory:' });
}

/** `null` summarizer: strategies that never summarize. `provider`: the client's own summarize (M3). */
export type SummarizerChoice = SummarizerId | 'provider' | null;

export interface Combination {
  variant: Variant;
  strategy: Strategy;
  summarizer: SummarizerChoice;
}

export function offlineCombinations(): Combination[] {
  const combos: Combination[] = [];
  for (const variant of VARIANTS) {
    for (const strategy of STRATEGIES) {
      if (strategy === 'summary') for (const summarizer of SUMMARIZERS) combos.push({ variant, strategy, summarizer });
      else combos.push({ variant, strategy, summarizer: null });
    }
  }
  return combos;
}

export const comboId = (c: Combination) => `${c.variant}/${c.strategy}${c.summarizer ? `/${c.summarizer}` : ''}`;

export interface Checkpoint {
  /** 1-based compression number. */
  compression: number;
  /** Turn whose send triggered the compression (the turn's own message is not evaluated). */
  turn: number;
  messagesCompressed: number;
  summaryClipped: boolean;
  /** Availability of facts introduced BEFORE this turn, in the context sent on this turn. */
  facts: FactAvailability[];
  counts: AvailabilityCounts;
}

export interface ProbeOutcome {
  probeId: string;
  /** Availability of the probe's fact in the probe's context (null for negative probes). */
  fact: FactAvailability | null;
  /** Forbidden anchors present in the context (negative probes: would indicate fabricated content). */
  forbiddenInContext: Anchor[];
  estimatedInputTokens: number;
  withinBudget: boolean;
  /**
   * Only when the probes are answered by a model (M3). A reply cut off by the provider or rejected by
   * the output policy is `valid: false`, carries the reason and is NOT scored (`score: null`).
   */
  answer?: { reply: string; valid: boolean; rejection: string | null; score: AnswerScore | null };
}

/** Same acceptance rule the core applies to a chat reply: complete (not truncated) and within the output policy. */
export function judgeReply(completion: { content: string; truncated?: boolean }): { valid: boolean; rejection: string | null } {
  if (completion.truncated) return { valid: false, rejection: 'resposta truncada pelo provedor' };
  const output = validateOutput(completion.content);
  return output.isValid ? { valid: true, rejection: null } : { valid: false, rejection: `política de saída: ${output.errors.join('; ')}` };
}

export interface RestartCheck {
  afterTurn: number;
  /** The context the next turn would send (dry-run) is identical before closing and after reopening. */
  identicalContext: boolean;
  /** Persisted session state (summary, cutoff, strategy, message count) is identical. */
  identicalState: boolean;
  /** The session was found again by its id prefix (as the CLI's --session does). */
  resumedByPrefix: boolean;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  /** A compression was pending at the restart (the next real send would trigger it). */
  compressionPending: boolean;
}

export interface CombinationResult {
  combination: Combination;
  fixtureId: string;
  turns: number;
  /**
   * Compressions triggered while sending the conversation turns. Same set as `checkpoints`, so the
   * table and the retention curve always agree.
   */
  compressions: number;
  /** Of `compressions`, those whose summary was clipped at SUMMARY_MAX_TOKENS. */
  clippedSummaries: number;
  /**
   * Compressions triggered afterwards, by building a probe's context (a real send would trigger them
   * too). They are persisted like any compression, later probes see their effect, and the retention
   * curve does not include them.
   */
  probeCompressions: number;
  /** Turns (conversation or probe-context builds) whose summarization failed and fell back. */
  compressionErrors: number;
  /** Turns whose request exceeded the input budget. */
  turnsOverBudget: number;
  /** Turns whose answer failed output validation (nothing from them was persisted). */
  rejectedTurns: number;
  /** Turns whose chat call failed (provider error; only when hooks.onCallError lets the run continue). */
  failedTurns: number;
  peakInputTokens: number;
  checkpoints: Checkpoint[];
  probes: ProbeOutcome[];
  /** Final availability of USER facts (from each fact's own probe context). */
  finalCounts: AvailabilityCounts;
  usage: UsageByKind;
  /** Session restart check (fixtures with `restartAfterTurn`). */
  restart: RestartCheck | null;
}

/** Everything the paid runner records about one conversation turn. */
export interface TurnTrace {
  turn: number;
  spec: TurnSpec;
  text: string;
  result: TurnResult | null;
  /** Provider failure of this turn's chat call (the turn persisted nothing). */
  error: unknown;
  /** Wall-clock time of ChatService.send (compression included). */
  elapsedMs: number;
  /** Persisted summary right after this turn, when the turn compressed. */
  summaryAfterCompression: string | null;
  userMessageId: number | null;
}

export interface ProbeTrace {
  probe: ProbeSpec;
  outcome: ProbeOutcome;
  context: ContextBuild;
  completion: ChatCompletion | null;
  error: unknown;
  elapsedMs: number;
  /** Persisted summary and cutoff seen by this probe (after any compression its context build triggered). */
  summary: string | null;
  summarizedUntilId: number;
}

export interface RunHooks {
  beforeTurn?(turn: number): void;
  afterTurn?(trace: TurnTrace): void;
  beforeProbe?(probe: ProbeSpec): void;
  afterProbe?(trace: ProbeTrace): void;
  afterRestart?(check: RestartCheck): void;
  /** Checked after every turn and probe; a reason stops the combination with RunInterruptedError. */
  stopReason?(): string | null;
  /**
   * Decides what to do with a failed LLM call: 'continue' records it (the turn persists nothing; a probe
   * is not scored) and goes on; 'stop' interrupts. Without this hook, errors propagate (offline).
   */
  onCallError?(error: unknown): 'continue' | 'stop';
}

export class RunInterruptedError extends Error {
  constructor(
    readonly reason: string,
    readonly cause?: unknown,
  ) {
    super(reason);
    this.name = 'RunInterruptedError';
  }
}

export interface RunOptions {
  config?: AppConfig;
  /** Overrides the client (planning or paid runs). Default: neutral chat + the combination's summarizer. */
  llm?: LLMClient;
  /** Ask the model each probe question (M3). Offline runs only measure availability. */
  answerProbes?: boolean;
  /** Scenario (default: the M2 base fixture). */
  fixture?: FixtureSpec;
  hooks?: RunHooks;
}

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Protocol for one combination:
 *   1. send every conversation turn through ChatService (real pipeline: budget, compression, persistence);
 *      after each compression, record the availability of the facts introduced so far; if the fixture
 *      asks for it, close the service mid-conversation and reopen it on the same database file,
 *      checking that the next turn's context is identical;
 *   2. for each probe, build the context exactly as a real send would (ChatService.buildContext) and
 *      measure availability. The probe QUESTION is never persisted, so probes do not leak into one
 *      another; but building the context is not side-effect free: like a real send it may trigger a
 *      compression, which IS persisted (counted in `probeCompressions`, outside the retention curve).
 */
export async function runCombination(combination: Combination, options: RunOptions = {}): Promise<CombinationResult> {
  const config = options.config ?? evalConfig();
  const fixture = options.fixture ?? BASE_FIXTURE;
  const hooks = options.hooks ?? {};
  const llm = options.llm ?? createSummarizerClient(combination.summarizer === 'mock-regex' ? 'mock-regex' : 'extractive-verbatim');
  // Evaluation runs never touch the user's data: an in-memory database, or a private temporary file
  // when the fixture restarts the service (removed at the end).
  const tempDir = fixture.restartAfterTurn ? mkdtempSync(join(tmpdir(), 'context-engine-eval-')) : null;
  const serviceConfig = { ...config, dbPath: tempDir ? join(tempDir, 'eval.db') : ':memory:' };
  let service = ChatService.create(serviceConfig, llm);

  const checkStop = () => {
    const reason = hooks.stopReason?.();
    if (reason) throw new RunInterruptedError(reason);
  };
  /** Returns an interruption to raise AFTER the failed turn/probe has been reported, or null to go on. */
  const handleCallError = (error: unknown): RunInterruptedError | null => {
    if (error instanceof RunInterruptedError) throw error;
    const decision = hooks.onCallError?.(error);
    if (decision === 'continue') return null;
    if (decision === 'stop') return new RunInterruptedError(describeError(error), error);
    throw error;
  };

  try {
    let session = service.startSession({ strategy: combination.strategy });
    const turns = fixtureTurns(fixture, combination.variant);
    const checkpoints: Checkpoint[] = [];
    let turnsOverBudget = 0;
    let rejectedTurns = 0;
    let failedTurns = 0;
    let compressionErrors = 0;
    let peakInputTokens = 0;
    let restart: RestartCheck | null = null;

    for (let i = 0; i < turns.length; i++) {
      const turn = i + 1;
      hooks.beforeTurn?.(turn);
      const started = performance.now();
      let result: TurnResult | null = null;
      let error: unknown = null;
      let interruption: RunInterruptedError | null = null;
      try {
        result = await service.send(session.id, turns[i]);
      } catch (caught) {
        interruption = handleCallError(caught);
        error = caught;
        failedTurns++;
      }
      const elapsedMs = Math.round(performance.now() - started);
      if (result) {
        // A rejected answer persists nothing from the turn (the fact would be lost); counted, never hidden.
        if (!result.outputValid) rejectedTurns++;
        if (!result.context.withinBudget) turnsOverBudget++;
        if (result.context.compressionError) compressionErrors++;
        peakInputTokens = Math.max(peakInputTokens, result.context.estimatedTokens);
        const compression = result.context.compression;
        if (compression) {
          const segments = evaluatedSegments(result.context.messages);
          const facts = fixture.facts.filter((f) => f.introducedAtTurn < turn).map((f) => scoreAvailability(segments, f, turn));
          checkpoints.push({
            compression: checkpoints.length + 1,
            turn,
            messagesCompressed: compression.messagesCompressed,
            summaryClipped: compression.summaryClipped,
            facts,
            counts: countAvailability(facts),
          });
        }
      }
      hooks.afterTurn?.({
        turn,
        spec: fixture.conversation[i],
        text: turns[i],
        result,
        error,
        elapsedMs,
        summaryAfterCompression: result?.context.compression ? service.getSession(session.id).summary : null,
        userMessageId: result?.userMessage?.id ?? null,
      });
      if (interruption) throw interruption;
      checkStop();

      if (fixture.restartAfterTurn === turn && turn < turns.length) {
        const next = { role: 'user' as const, content: sanitize(turns[i + 1]) };
        const stateOf = (s: ChatService) => {
          const current = s.getSession(session.id);
          return { summary: current.summary, cutoff: current.summarizedUntilId, strategy: current.strategy, messages: s.messages.count(current.id) };
        };
        const before = await service.buildContext(service.getSession(session.id), next, { dryRun: true });
        const stateBefore = stateOf(service);
        service.close();
        service = ChatService.create(serviceConfig, llm);
        const resumed = service.resumeSession(session.id.slice(0, 8));
        const after = await service.buildContext(resumed, next, { dryRun: true });
        restart = {
          afterTurn: turn,
          identicalContext: isDeepStrictEqual(before.messages, after.messages) && before.estimatedTokens === after.estimatedTokens,
          identicalState: isDeepStrictEqual(stateBefore, stateOf(service)),
          resumedByPrefix: resumed.id === session.id,
          estimatedTokensBefore: before.estimatedTokens,
          estimatedTokensAfter: after.estimatedTokens,
          compressionPending: before.compressionPending,
        };
        session = resumed;
        hooks.afterRestart?.(restart);
      }
    }

    const turnCompressions = service.compressions.list(session.id);
    const probes: ProbeOutcome[] = [];
    for (const probe of fixture.probes) {
      hooks.beforeProbe?.(probe);
      const started = performance.now();
      const current = service.getSession(session.id);
      const context = await service.buildContext(current, { role: 'user', content: probe.question });
      const segments = evaluatedSegments(context.messages);
      const fact = probe.factKey ? fixture.facts.find((f) => f.key === probe.factKey) : undefined;
      if (probe.factKey && !fact) throw new Error(`Probe ${probe.id} references unknown fact ${probe.factKey}`);
      if (context.compressionError) compressionErrors++;
      peakInputTokens = Math.max(peakInputTokens, context.estimatedTokens);
      const outcome: ProbeOutcome = {
        probeId: probe.id,
        fact: fact ? scoreAvailability(segments, fact) : null,
        forbiddenInContext: matchAnchors(normalize(segments.map((s) => s.text).join('\n')), probe.forbid),
        estimatedInputTokens: context.estimatedTokens,
        withinBudget: context.withinBudget,
      };
      let completion: ChatCompletion | null = null;
      let error: unknown = null;
      let interruption: RunInterruptedError | null = null;
      if (options.answerProbes) {
        try {
          completion = await llm.chat(context.messages);
        } catch (caught) {
          interruption = handleCallError(caught);
          error = caught;
        }
        if (completion) {
          const judged = judgeReply(completion);
          service.usage.log(session.id, combination.strategy, {
            kind: 'chat',
            outcome: judged.valid ? 'accepted' : 'rejected',
            estimatedInputTokens: context.estimatedTokens,
            estimatedOutputTokens: estimateTokens(completion.content),
            providerUsage: completion.usage ?? null,
          });
          outcome.answer = {
            reply: completion.content,
            ...judged,
            score: judged.valid ? scoreAnswer(completion.content, probe) : null,
          };
        } else {
          service.usage.log(session.id, combination.strategy, {
            kind: 'chat',
            outcome: 'failed',
            estimatedInputTokens: context.estimatedTokens,
            estimatedOutputTokens: 0,
            providerUsage: null,
          });
          outcome.answer = { reply: '', valid: false, rejection: `falha na chamada: ${describeError(error)}`, score: null };
        }
      }
      probes.push(outcome);
      const after = service.getSession(session.id);
      hooks.afterProbe?.({
        probe,
        outcome,
        context,
        completion,
        error,
        elapsedMs: Math.round(performance.now() - started),
        summary: after.summary,
        summarizedUntilId: after.summarizedUntilId,
      });
      if (interruption) throw interruption;
      checkStop();
    }

    const allCompressions = service.compressions.list(session.id);
    const finalFacts = probes.flatMap((p) => (p.fact ? [p.fact] : []));
    return {
      combination,
      fixtureId: fixture.id,
      turns: turns.length,
      compressions: turnCompressions.length,
      clippedSummaries: turnCompressions.filter((c) => c.summaryClipped).length,
      probeCompressions: allCompressions.length - turnCompressions.length,
      compressionErrors,
      turnsOverBudget,
      rejectedTurns,
      failedTurns,
      peakInputTokens,
      checkpoints,
      probes,
      finalCounts: countAvailability(finalFacts),
      usage: service.usage.totals(session.id),
      restart,
    };
  } finally {
    service.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function runOffline(
  combinations: Combination[] = offlineCombinations(),
  fixture: FixtureSpec = BASE_FIXTURE,
): Promise<CombinationResult[]> {
  const results: CombinationResult[] = [];
  for (const combination of combinations) results.push(await runCombination(combination, { fixture }));
  return results;
}
