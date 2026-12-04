import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { GuardPolicy } from '../../src/llm/costGuard';
import { STRATEGIES, type Strategy } from '../../src/types';
import { FIXTURES } from '../fixtures';
import { EVAL_OVERRIDES } from '../runner';
import { type FixtureSpec, VARIANTS, type Variant } from '../types';

/**
 * Pre-registered M3 protocol. The machine-readable source of truth is experiments/m3/protocol-v1.json
 * (frozen by its SHA-256 in the manifest); this module only loads and validates it. A methodological
 * correction requires a NEW version (protocol-v2.json, its own manifest and results directory); results
 * of earlier versions are never overwritten.
 */
export const PROTOCOL_VERSION = 'v1';
export const PROTOCOL_PATH = `experiments/m3/protocol-${PROTOCOL_VERSION}.json`;

export const PAID_STAGES = ['M3.1', 'M3.2', 'M3.3'] as const;
export type PaidStage = (typeof PAID_STAGES)[number];
export const SMOKE_STAGE = 'M3.0';
export type StageId = typeof SMOKE_STAGE | PaidStage;

/** `group`: combinations of a group start only if the whole group fits (equal coverage across strategies). */
const Combination = z.object({ variant: z.enum(VARIANTS), strategy: z.enum(STRATEGIES), group: z.string().min(1) }).strict();

const Cap = z
  .object({
    id: z.string(),
    maxUsd: z.number().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    models: z.array(z.string()).optional(),
    stages: z.array(z.string()).optional(),
  })
  .strict();

const ProtocolSchema = z.object({
  protocol: z.string(),
  version: z.literal(PROTOCOL_VERSION),
  status: z.string(),
  paths: z
    .object({
      resultsDir: z.string(),
      reviewDir: z.string(),
      defaultLedger: z.string(),
      manifest: z.string(),
      markdown: z.string(),
    })
    .strict(),
  fixture: z.string().refine((id) => Object.hasOwn(FIXTURES, id), 'fixture desconhecida'),
  appConfig: z
    .object({
      source: z.string(),
      maxContextTokens: z.number().int(),
      responseReserveTokens: z.number().int(),
      compressThresholdTokens: z.number().int(),
      compressTargetTokens: z.number().int(),
      keepRecentMessages: z.number().int(),
      slidingWindowSize: z.number().int(),
      summaryMaxTokens: z.number().int(),
      maxInputChars: z.number().int(),
    })
    .strict(),
  processing: z
    .object({
      serviceTier: z.literal('standard'),
      paidTools: z.literal(false),
      streaming: z.literal(false),
      maxAttempts: z.literal(1),
      sdkMaxRetries: z.literal(0),
      timeoutMs: z.number().int().min(1000),
    })
    .strict(),
  policy: z
    .object({
      stages: z.array(z.string()),
      models: z.array(z.string()),
      maxOutputTokensPerRequest: z.number().int().positive(),
      caps: z.array(Cap),
    })
    .strict(),
  maxCompletionTokens: z
    .object({ chat: z.number().int().positive(), probe: z.number().int().positive(), summary: z.number().int().positive(), smoke: z.number().int().positive() })
    .strict(),
  stages: z.record(
    z.string(),
    z
      .object({
        model: z.string(),
        purpose: z.string(),
        calibrationFrom: z.string().optional(),
        maxChatCalls: z.number().int().optional(),
        maxWorstCaseTokens: z.number().int().optional(),
        combinations: z.array(Combination),
      })
      .strict(),
  ),
  reasoningEffort: z
    .object({ decidedBy: z.literal('M3.0'), candidatesInOrder: z.array(z.string()), rule: z.string() })
    .strict(),
  adaptive: z
    .object({
      margin: z.number().min(1),
      rule: z.string(),
      assumedReplyTokensBeforeCalibration: z.number().int().positive(),
      replyTokensClamp: z.tuple([z.number().int().positive(), z.number().int().positive()]),
      minCalibrationCalls: z.number().int().positive(),
      calibrationDefinition: z.string(),
    })
    .strict(),
  failures: z
    .object({ fatalHttpStatuses: z.array(z.number().int()), maxConsecutiveFailures: z.number().int().positive(), rule: z.string() })
    .strict(),
  review: z.object({ seed: z.number().int(), verdicts: z.record(z.string(), z.string()) }).strict(),
  planAssumptions: z
    .object({ assumedReplyTokens: z.number().int().positive(), illustrativeCalibrationFactor: z.number().positive(), note: z.string() })
    .strict(),
});

export type Protocol = z.infer<typeof ProtocolSchema>;
export type StageSpec = Protocol['stages'][string];
export interface StageCombination {
  variant: Variant;
  strategy: Strategy;
  /** Fairness group: all members start, or none does (pre-registered; required in the protocol file). */
  group?: string;
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** Loads and validates the protocol, including its consistency with the code it describes. */
export function loadProtocol(root: string = process.cwd()): Protocol {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, PROTOCOL_PATH), 'utf8'));
  } catch (error) {
    throw new ProtocolError(`Não foi possível ler ${PROTOCOL_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = ProtocolSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError(`Protocolo inválido: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const protocol = parsed.data;
  const problems: string[] = [];
  for (const [key, value] of Object.entries(EVAL_OVERRIDES)) {
    if ((protocol.appConfig as Record<string, unknown>)[key] !== value) problems.push(`appConfig.${key} difere de EVAL_OVERRIDES`);
  }
  for (const stage of [SMOKE_STAGE, ...PAID_STAGES]) {
    const spec = protocol.stages[stage];
    if (!spec) {
      problems.push(`etapa ${stage} ausente`);
      continue;
    }
    if (!protocol.policy.stages.includes(stage)) problems.push(`etapa ${stage} fora da política`);
    if (!protocol.policy.models.includes(spec.model)) problems.push(`modelo de ${stage} fora da política`);
  }
  for (const [kind, value] of Object.entries(protocol.maxCompletionTokens)) {
    if (value > protocol.policy.maxOutputTokensPerRequest) problems.push(`maxCompletionTokens.${kind} acima do limite da política`);
  }
  if (problems.length) throw new ProtocolError(`Protocolo inconsistente: ${problems.join('; ')}`);
  return protocol;
}

/** The ledger policy, exactly as approved and registered in the protocol. */
export function guardPolicy(protocol: Protocol): GuardPolicy {
  return {
    stages: [...protocol.policy.stages],
    models: [...protocol.policy.models],
    maxOutputTokensPerRequest: protocol.policy.maxOutputTokensPerRequest,
    caps: protocol.policy.caps.map((c) => ({ ...c })),
    // Each stage may only call the model registered for it (enforced by the ledger itself).
    stageModels: Object.fromEntries(Object.entries(protocol.stages).map(([stage, spec]) => [stage, [spec.model]])),
  };
}

export function stageSpec(protocol: Protocol, stage: string): StageSpec {
  const spec = protocol.stages[stage];
  if (!spec) throw new ProtocolError(`Etapa desconhecida: ${stage}. Etapas: ${Object.keys(protocol.stages).join(', ')}.`);
  return spec;
}

export function isPaidStage(stage: string): stage is PaidStage {
  return (PAID_STAGES as readonly string[]).includes(stage);
}

export function protocolFixture(protocol: Protocol): FixtureSpec {
  return FIXTURES[protocol.fixture];
}

/** Caps that apply to a request of `model` in `stage` (same filter the ledger uses). */
export function applicableCaps(protocol: Protocol, stage: string, model: string) {
  return protocol.policy.caps.filter((c) => (!c.models || c.models.includes(model)) && (!c.stages || c.stages.includes(stage)));
}
