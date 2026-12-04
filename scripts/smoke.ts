import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config';
import { ManifestMismatchError } from '../eval/m3/manifest';
import { ProtocolError, loadProtocol } from '../eval/m3/protocol';
import { SmokeRefusedError, runSmoke, smokePlan } from '../eval/m3/smoke';

/**
 * M3.0 smoke test. Without --confirm-paid it only describes the requests it would make.
 *   npm run smoke                                       (describe, no calls)
 *   npm run smoke -- --confirm-paid [--ledger PATH]     (run; key from .env.local via the configuration)
 */

const ROOT = process.cwd();

async function main(): Promise<void> {
  let values;
  try {
    ({ values } = parseArgs({ args: process.argv.slice(2), strict: true, options: { 'confirm-paid': { type: 'boolean' }, ledger: { type: 'string' } } }));
  } catch (error) {
    throw new SmokeRefusedError(error instanceof Error ? error.message : String(error));
  }
  const protocol = loadProtocol(ROOT);
  const plan = await smokePlan(protocol);

  if (!values['confirm-paid']) {
    console.log(`M3.0 (smoke) do protocolo ${protocol.version}, modelo ${plan.model}: nada foi enviado.\n`);
    console.log(`1. GET /models/${protocol.policy.models.join(' e GET /models/')} (gratuitos): disponibilidade dos modelos.`);
    for (const r of plan.requests) {
      console.log(
        `${r.id}. ${r.purpose}: reasoning_effort=${r.reasoningEffort}, max_completion_tokens=${r.maxCompletionTokens}, entrada estimada ${r.estimatedInputTokens} (limite superior do guarda ${r.upperBoundInputTokens}), pior caso ${r.worstCaseTokens} tokens.`,
      );
    }
    console.log(`Pior caso total: ${plan.worstCaseTokens} tokens / US$ ${plan.worstCaseUsd.toFixed(6)} (teto da etapa: 5.000 tokens).`);
    console.log('Sem rede: recusa local de requisição sem max_completion_tokens, reabertura do ledger e varredura de dados sensíveis.');
    console.log(`Regra do reasoning_effort: ${protocol.reasoningEffort.rule}`);
    console.log('\nPara executar: npm run smoke -- --confirm-paid [--ledger <caminho>] (chave em .env.local; manifesto congelado).');
    return;
  }

  const ledgerPath = values.ledger ?? protocol.paths.defaultLedger;
  const key = loadConfig(process.env).openaiApiKey;
  if (!key) throw new SmokeRefusedError('O smoke exige OPENAI_API_KEY em .env.local (lida pela configuração; nunca por argumento).');
  console.log(`M3.0: ledger ${ledgerPath}`);
  const { exitCode } = await runSmoke({ root: ROOT, ledgerPath: isAbsolute(ledgerPath) ? ledgerPath : join(ROOT, ledgerPath), apiKey: key });
  console.log(`Resultado em ${protocol.paths.resultsDir}/M3.0/smoke.json`);
  process.exitCode = exitCode;
}

main().catch((error) => {
  if (error instanceof SmokeRefusedError || error instanceof ManifestMismatchError || error instanceof ProtocolError) {
    console.error(error.message);
    process.exit(2);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
