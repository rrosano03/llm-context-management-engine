import { isAbsolute, join } from 'node:path';
import { CostLedger } from '../../src/llm/costGuard';
import { type LabeledPaidClient, createLabeledPaidClient } from './guardedClient';
import { type Protocol, guardPolicy, stageSpec } from './protocol';

/**
 * `npm run demo -- --openai` runs only under the same protections as the evaluation: explicit
 * confirmation, a ledger path, a stage of the approved policy (its caps apply), the cost guard on
 * every request, one request per call, max_completion_tokens and no streaming.
 */

export interface DemoArgs {
  openai?: boolean;
  'confirm-paid'?: boolean;
  ledger?: string;
  stage?: string;
}

export type DemoPaidCheck = { ok: true; stage: string; ledger: string } | { ok: false; message: string };

export function checkDemoPaidArgs(values: DemoArgs, protocol: Protocol): DemoPaidCheck {
  const problems: string[] = [];
  if (!values['confirm-paid']) problems.push('--confirm-paid (a demonstração com a OpenAI faz chamadas pagas)');
  if (!values.ledger?.trim()) problems.push('--ledger <caminho> (ledger persistente do guarda de custo)');
  if (!values.stage) problems.push(`--stage <etapa> (uma de ${protocol.policy.stages.join(', ')}; os tetos dela valem para a demonstração)`);
  else if (!protocol.policy.stages.includes(values.stage)) problems.push(`--stage válido (recebido "${values.stage}"; etapas: ${protocol.policy.stages.join(', ')})`);
  if (problems.length) {
    return {
      ok: false,
      message: `A demonstração com a OpenAI exige:\n${problems.map((p) => `  - ${p}`).join('\n')}\nExemplo: npm run demo -- --openai --confirm-paid --ledger experiments/m3/ledger/ledger.sqlite --stage M3.2`,
    };
  }
  return { ok: true, stage: values.stage as string, ledger: values.ledger as string };
}

/** Opens the ledger and builds the guarded, labelled client for the demo. The caller closes the ledger. */
export function createDemoPaidClient(
  protocol: Protocol,
  check: { stage: string; ledger: string },
  apiKey: string,
  root: string,
  reasoningEffort?: Parameters<typeof createLabeledPaidClient>[0]['reasoningEffort'],
): { client: LabeledPaidClient; ledger: CostLedger } {
  const ledger = CostLedger.open(isAbsolute(check.ledger) ? check.ledger : join(root, check.ledger), guardPolicy(protocol));
  const client = createLabeledPaidClient(
    {
      apiKey,
      model: stageSpec(protocol, check.stage).model,
      stage: check.stage,
      ledger,
      reasoningEffort,
      maxCompletionTokens: protocol.maxCompletionTokens,
      timeoutMs: protocol.processing.timeoutMs,
    },
    `demo/${check.stage}`,
  );
  return { client, ledger };
}
