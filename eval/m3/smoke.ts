import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import OpenAI from 'openai';
import type { ReasoningEffort } from '../../src/config';
import { estimateMessagesTokens } from '../../src/context';
import { CostLedger, GuardPolicyError, guardedFetch, inputTokenUpperBound, withCallLabel } from '../../src/llm/costGuard';
import { OpenAIClient } from '../../src/llm/OpenAIClient';
import { pricingFor, worstCaseCostUsd } from '../../src/llm/pricing';
import type { ChatMessage } from '../../src/types';
import { createPaidClient, createSummarizerClient } from '../clients';
import { runCombination } from '../runner';
import { scoreAnswer } from '../scoring';
import { type FetchLike, findGuardError, httpStatusOf } from './guardedClient';
import { fromRoot, verifyManifest } from './manifest';
import { type Protocol, SMOKE_STAGE, guardPolicy, loadProtocol, protocolFixture, stageSpec } from './protocol';
import { redact, redactDeep, scanSensitive } from './records';

/**
 * M3.0 smoke test. Without --confirm-paid it only describes the requests. With confirmation, after
 * the manifest check, it makes: 2 free GET /models requests (availability of both models) and at most
 * 4 small chat requests (S1–S4), all through the cost guard and the ledger:
 *   S1 reasoning_effort omitted · S2 "none" · S3 "low" (short prompt, max_completion_tokens 200)
 *   S4 the chosen value on a realistic evaluation context (a probe of the M3 fixture), which also
 *      gives a first calibration factor (provider prompt tokens ÷ local estimate).
 * Then, without any network: the limiter refuses a request without max_completion_tokens before it
 * leaves the process; the ledger is reopened and compared; ledger and output are scanned for secrets.
 */

export type EffortCandidate = ReasoningEffort | 'omit';

export interface SmokeRequest {
  id: 'S1' | 'S2' | 'S3' | 'S4';
  purpose: string;
  /** 'chosen' = decided from S1–S3 by the pre-registered rule. */
  reasoningEffort: EffortCandidate | 'chosen';
  messages: ChatMessage[];
  maxCompletionTokens: number;
  estimatedInputTokens: number;
  upperBoundInputTokens: number;
  worstCaseTokens: number;
  /** For S4: the probe whose context is used, scored with scoreAnswer. */
  probeId?: string;
}

const SHORT_SYSTEM: ChatMessage = { role: 'system', content: 'Responda em português do Brasil, em uma única frase curta.' };
const SHORT_USER: ChatMessage = { role: 'user', content: 'Teste de conectividade: responda apenas "conexão confirmada".' };
const S4_PROBE = 'deadline';

/** Realistic S4 context: what the M3 fixture sends for one probe (offline run, deterministic). */
async function realisticContext(protocol: Protocol): Promise<ChatMessage[]> {
  let captured: ChatMessage[] | null = null;
  await runCombination(
    { variant: 'paraphrased', strategy: 'summary', summarizer: 'extractive-verbatim' },
    {
      llm: createSummarizerClient('extractive-verbatim'),
      fixture: protocolFixture(protocol),
      hooks: {
        afterProbe: (trace) => {
          if (trace.probe.id === S4_PROBE) captured = trace.context.messages;
        },
      },
    },
  );
  if (!captured) throw new Error('S4: contexto do probe não capturado.');
  return captured;
}

export async function smokePlan(protocol: Protocol): Promise<{ requests: SmokeRequest[]; worstCaseTokens: number; worstCaseUsd: number; model: string }> {
  const model = stageSpec(protocol, SMOKE_STAGE).model;
  const cap = protocol.maxCompletionTokens.smoke;
  const make = (id: SmokeRequest['id'], purpose: string, reasoningEffort: SmokeRequest['reasoningEffort'], messages: ChatMessage[], probeId?: string): SmokeRequest => {
    const upper = inputTokenUpperBound(messages);
    return {
      id,
      purpose,
      reasoningEffort,
      messages,
      maxCompletionTokens: cap,
      estimatedInputTokens: estimateMessagesTokens(messages),
      upperBoundInputTokens: upper,
      worstCaseTokens: upper + cap,
      ...(probeId ? { probeId } : {}),
    };
  };
  const short = [SHORT_SYSTEM, SHORT_USER];
  const requests = [
    make('S1', 'compatibilidade e usage sem reasoning_effort (padrão do provedor)', 'omit', short),
    make('S2', 'reasoning_effort = none', 'none', short),
    make('S3', 'reasoning_effort = low', 'low', short),
    make('S4', `valor escolhido num contexto realista (probe "${S4_PROBE}" da fixture M3) + calibração`, 'chosen', await realisticContext(protocol), S4_PROBE),
  ];
  const pricing = pricingFor(model)!;
  return {
    model,
    requests,
    worstCaseTokens: requests.reduce((t, r) => t + r.worstCaseTokens, 0),
    worstCaseUsd: requests.reduce((t, r) => t + worstCaseCostUsd(pricing, r.upperBoundInputTokens, r.maxCompletionTokens), 0),
  };
}

export interface SmokeCallResult {
  id: SmokeRequest['id'];
  reasoningEffort: EffortCandidate;
  accepted: boolean;
  httpStatus: number | null;
  finishReason: string | null;
  truncated: boolean;
  contentChars: number;
  reply: string | null;
  usageReported: boolean;
  cachedReported: boolean;
  reasoningReported: boolean;
  promptTokens: number | null;
  cachedPromptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  latencyMs: number | null;
  error: string | null;
  estimatedInputTokens: number;
  verdict?: string | null;
}

/** Pre-registered rule: first of none (S2), low (S3), omitted (S1) that was accepted, complete and non-empty. */
export function chooseReasoningEffort(results: SmokeCallResult[]): EffortCandidate | null {
  const ok = (id: SmokeCallResult['id']) => {
    const r = results.find((x) => x.id === id);
    return !!r && r.accepted && r.finishReason === 'stop' && r.contentChars > 0 && !r.truncated;
  };
  if (ok('S2')) return 'none';
  if (ok('S3')) return 'low';
  if (ok('S1')) return 'omit';
  return null;
}

export class SmokeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SmokeRefusedError';
  }
}

export interface SmokeOptions {
  root: string;
  ledgerPath: string;
  apiKey: string;
  resultsDir?: string;
  manifestPath?: string;
  fetchImpl?: FetchLike;
  baseURL?: string;
  log?: (line: string) => void;
}

export interface SmokeOutcome {
  result: Record<string, unknown>;
  exitCode: number;
}

export async function runSmoke(options: SmokeOptions): Promise<SmokeOutcome> {
  const log = options.log ?? ((line: string) => console.log(line));
  const protocol = loadProtocol(options.root);
  const manifestSha256 = verifyManifest(options.root, options.manifestPath ?? protocol.paths.manifest);
  const outDir = join(fromRoot(options.root, options.resultsDir ?? protocol.paths.resultsDir), SMOKE_STAGE);
  const outPath = join(outDir, 'smoke.json');
  if (existsSync(outPath)) throw new SmokeRefusedError(`O M3.0 já foi executado neste protocolo (${protocol.version}); o resultado não é sobrescrito.`);
  if (!options.apiKey) throw new SmokeRefusedError('Chave de API ausente (configure OPENAI_API_KEY em .env.local).');
  const spec = stageSpec(protocol, SMOKE_STAGE);
  const plan = await smokePlan(protocol);
  if (plan.requests.length > (spec.maxChatCalls ?? 4) || plan.worstCaseTokens > (spec.maxWorstCaseTokens ?? 5000)) {
    throw new SmokeRefusedError(`Plano do smoke acima do pré-registrado (${plan.requests.length} chamadas, ${plan.worstCaseTokens} tokens no pior caso).`);
  }

  const policy = guardPolicy(protocol);
  let ledger = CostLedger.open(options.ledgerPath, policy);
  const inner = options.fetchImpl ?? globalThis.fetch;
  try {
    const halted = ledger.haltedReason();
    if (halted) throw new SmokeRefusedError(`Ledger travado: ${halted}`);
    const fetch = guardedFetch(ledger, SMOKE_STAGE, inner);
    const clientOptions = { fetch, ...(options.baseURL ? { baseURL: options.baseURL } : {}) };

    // 1. Availability (free metadata endpoint).
    const sdk = new OpenAI({ apiKey: options.apiKey, maxRetries: 0, timeout: protocol.processing.timeoutMs, ...clientOptions });
    const availability: Record<string, { available: boolean; httpStatus: number | null; error: string | null }> = {};
    for (const model of protocol.policy.models) {
      try {
        await withCallLabel({ kind: 'smoke', label: `M3.0/models/${model}` }, () => sdk.models.retrieve(model));
        availability[model] = { available: true, httpStatus: 200, error: null };
      } catch (error) {
        availability[model] = { available: false, httpStatus: httpStatusOf(error), error: redact(error instanceof Error ? error.message : String(error), [options.apiKey]) };
      }
      log(`GET /models/${model}: ${availability[model].available ? 'disponível' : `indisponível (${availability[model].httpStatus ?? 'sem status'})`}`);
    }

    // 2. Chat requests S1–S3, then S4 with the chosen value.
    const calls: SmokeCallResult[] = [];
    const call = async (request: SmokeRequest, effort: EffortCandidate): Promise<SmokeCallResult> => {
      const client = createPaidClient(
        {
          apiKey: options.apiKey,
          model: plan.model,
          reasoningEffort: effort === 'omit' ? undefined : effort,
          timeoutMs: protocol.processing.timeoutMs,
          maxOutputTokens: request.maxCompletionTokens,
        },
        clientOptions,
      );
      const label = `M3.0/${request.id}`;
      const base = { id: request.id, reasoningEffort: effort, estimatedInputTokens: request.estimatedInputTokens };
      let content = '';
      let truncated = false;
      let error: unknown = null;
      try {
        const out = await withCallLabel({ kind: 'smoke', label }, () => client.chat(request.messages));
        content = out.content;
        truncated = !!out.truncated;
      } catch (caught) {
        error = caught;
        if (findGuardError(caught)) throw caught;
      }
      const row = ledger.rows().filter((r) => r.label === label).pop();
      const num = (v: unknown) => (typeof v === 'number' ? v : null);
      const result: SmokeCallResult = {
        ...base,
        accepted: !error,
        httpStatus: num(row?.http_status) ?? httpStatusOf(error),
        finishReason: typeof row?.finish_reason === 'string' ? row.finish_reason : null,
        truncated,
        contentChars: content.trim().length,
        reply: content ? content.slice(0, 500) : null,
        usageReported: row?.status === 'settled',
        cachedReported: row?.status === 'settled' && row.cached_prompt_tokens !== null,
        reasoningReported: row?.status === 'settled' && row.reasoning_tokens !== null,
        promptTokens: num(row?.prompt_tokens),
        cachedPromptTokens: num(row?.cached_prompt_tokens),
        completionTokens: num(row?.completion_tokens),
        reasoningTokens: num(row?.reasoning_tokens),
        latencyMs: num(row?.latency_ms),
        error: error ? redact(error instanceof Error ? error.message : String(error), [options.apiKey]) : null,
      };
      log(`${request.id} (${effort}): ${result.accepted ? 'aceita' : 'falhou'}; finish_reason=${result.finishReason ?? '—'}; ${result.contentChars} caracteres; uso ${result.promptTokens ?? '—'}/${result.completionTokens ?? '—'} (raciocínio ${result.reasoningTokens ?? '—'})`);
      return result;
    };

    let chosen: EffortCandidate | null = null;
    let reason: string;
    let calibration: { factor: number | null; promptTokens: number | null; estimatedInputTokens: number } = {
      factor: null,
      promptTokens: null,
      estimatedInputTokens: plan.requests[3].estimatedInputTokens,
    };
    const lunaAvailable = availability[plan.model]?.available;
    if (!lunaAvailable) {
      reason = `modelo ${plan.model} indisponível; nenhuma chamada de chat feita`;
    } else {
      for (const request of plan.requests.slice(0, 3)) calls.push(await call(request, request.reasoningEffort as EffortCandidate));
      chosen = chooseReasoningEffort(calls);
      if (!chosen) {
        reason = 'nenhum candidato de reasoning_effort foi aceito com resposta completa e não vazia';
      } else {
        const s4 = await call(plan.requests[3], chosen);
        const probe = protocolFixture(protocol).probes.find((p) => p.id === plan.requests[3].probeId)!;
        s4.verdict = s4.accepted && !s4.truncated && s4.reply ? scoreAnswer(s4.reply, probe).verdict : null;
        calls.push(s4);
        calibration = {
          factor: s4.promptTokens !== null ? Number((s4.promptTokens / s4.estimatedInputTokens).toFixed(4)) : null,
          promptTokens: s4.promptTokens,
          estimatedInputTokens: s4.estimatedInputTokens,
        };
        if (!s4.accepted || s4.finishReason !== 'stop' || s4.contentChars === 0) {
          reason = `o valor escolhido (${chosen}) falhou no contexto realista (S4)`;
          chosen = null;
        } else {
          reason = `reasoning_effort escolhido pela regra pré-registrada: ${chosen}`;
        }
      }
    }

    // 3. Limiter refusal: a request without max_completion_tokens must not leave the process.
    let innerCalled = false;
    const sentinel: FetchLike = async () => {
      innerCalled = true;
      throw new Error('sentinela: esta requisição não deveria ter saído do processo');
    };
    const rowsBeforeRefusal = ledger.rows().length;
    const unguarded = new OpenAIClient({
      apiKey: options.apiKey,
      model: plan.model,
      maxAttempts: 1,
      clientOptions: { fetch: guardedFetch(ledger, SMOKE_STAGE, sentinel), ...(options.baseURL ? { baseURL: options.baseURL } : {}) },
    });
    let refusalError: unknown = null;
    try {
      await withCallLabel({ kind: 'smoke', label: 'M3.0/limiter-refusal' }, () => unguarded.chat([SHORT_USER]));
    } catch (error) {
      refusalError = error;
    }
    const limiterRefusal = {
      refusedLocally: findGuardError(refusalError) instanceof GuardPolicyError,
      requestLeftProcess: innerCalled,
      ledgerRowsAdded: ledger.rows().length - rowsBeforeRefusal,
    };

    // 4. Ledger persistence: reopen and compare.
    const rowsBefore = JSON.stringify(ledger.rows());
    const capsBefore = JSON.stringify(ledger.capStatus());
    ledger.close();
    ledger = CostLedger.open(options.ledgerPath, policy);
    const ledgerPersistence = {
      rows: ledger.rows().length,
      identicalAfterReopen: JSON.stringify(ledger.rows()) === rowsBefore && JSON.stringify(ledger.capStatus()) === capsBefore,
    };

    const decisionOk = chosen !== null && limiterRefusal.refusedLocally && !limiterRefusal.requestLeftProcess && ledgerPersistence.identicalAfterReopen;
    const result: Record<string, unknown> = redactDeep(
      {
        protocolVersion: protocol.version,
        manifestSha256,
        stage: SMOKE_STAGE,
        model: plan.model,
        plan: {
          chatCalls: plan.requests.length,
          worstCaseTokens: plan.worstCaseTokens,
          worstCaseUsd: Number(plan.worstCaseUsd.toFixed(6)),
          maxCompletionTokens: protocol.maxCompletionTokens.smoke,
        },
        availability,
        calls,
        decision: {
          ok: decisionOk,
          reasoningEffort: decisionOk ? chosen : null,
          reason: decisionOk ? reason : `${reason}${limiterRefusal.refusedLocally ? '' : '; limitador não recusou localmente'}${ledgerPersistence.identicalAfterReopen ? '' : '; ledger divergente após reabrir'}`,
          calibration,
        },
        limiterRefusal,
        ledgerPersistence,
        ledgerCaps: ledger.capStatus(),
      },
      [options.apiKey],
    );

    // 5. Sensitive-data scan of the ledger files and of the output (counts only; matches are never shown).
    let ledgerBytes = '';
    for (const suffix of ['', '-wal']) {
      const file = `${options.ledgerPath}${suffix}`;
      if (existsSync(file)) ledgerBytes += readFileSync(file).toString('latin1');
    }
    const outputText = JSON.stringify(result);
    const home = homedir();
    const scan = {
      ledger: scanSensitive(ledgerBytes, [options.apiKey]),
      output: { ...scanSensitive(outputText, [options.apiKey]), homeDirectory: home ? Number(outputText.includes(home)) : 0 },
    };
    const leaked = scan.ledger.knownSecret + scan.ledger.apiKeyPattern + scan.ledger.authHeaderPattern + scan.output.knownSecret + scan.output.apiKeyPattern + scan.output.authHeaderPattern + scan.output.absolutePath + scan.output.homeDirectory;
    result.sensitiveScan = { ...scan, clean: leaked === 0 };
    if (leaked) {
      const decision = result.decision as { ok: boolean; reason: string; reasoningEffort: unknown };
      decision.ok = false;
      decision.reasoningEffort = null;
      decision.reason += '; padrões sensíveis encontrados no ledger ou na saída';
    }

    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    const ok = (result.decision as { ok: boolean }).ok;
    log(`M3.0 ${ok ? 'APROVADO' : 'NÃO APROVADO'}: ${(result.decision as { reason: string }).reason}`);
    return { result, exitCode: ok ? 0 : 3 };
  } finally {
    ledger.close();
  }
}
