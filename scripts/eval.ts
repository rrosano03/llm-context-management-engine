import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { loadConfig } from '../src/config';
import { exportBlindReview, exportLedgerCsv } from '../eval/m3/exports';
import { ManifestMismatchError } from '../eval/m3/manifest';
import { runExtendedOffline } from '../eval/m3/offlineExtended';
import { planProtocol } from '../eval/m3/plan';
import { type SmokePlanView, planText } from '../eval/m3/planReport';
import { ProtocolError, guardPolicy, loadProtocol, protocolFixture } from '../eval/m3/protocol';
import { smokePlan } from '../eval/m3/smoke';
import { StageRefusedError, runPaidStage } from '../eval/m3/stageRunner';
import { textTable } from '../eval/markdown';
import { EvalArgsError, PaidRunRefusedError, decideRun, parseEvalArgs } from '../eval/paid';
import { renderReport } from '../eval/report';
import { comboId, evalConfig, runOffline } from '../eval/runner';

const OUTPUT = 'docs/AVALIACAO.md';
const ROOT = process.cwd();

async function smokeView(): Promise<SmokePlanView> {
  const plan = await smokePlan(loadProtocol(ROOT));
  return { model: plan.model, calls: plan.requests.length, worstCaseTokens: plan.worstCaseTokens, worstCaseUsd: plan.worstCaseUsd };
}

async function runOfflineMode(): Promise<void> {
  const protocol = loadProtocol(ROOT);
  const results = await runOffline();
  const smoke = await smokeView();
  const plans = await planProtocol(protocol, { calls: smoke.calls, worstTokens: smoke.worstCaseTokens, worstUsd: smoke.worstCaseUsd });
  const extended = await runExtendedOffline();
  writeFileSync(OUTPUT, renderReport(results, evalConfig(), { protocol, smoke, plans, extended }));

  console.log(
    textTable(
      ['Combinação', 'Compressões', 'Recortes', 'Nos probes', 'Atual', 'Atual+obsoleto', 'Só obsoleto', 'Ausente'],
      results.map((r) => [
        comboId(r.combination),
        String(r.compressions),
        String(r.clippedSummaries),
        String(r.probeCompressions),
        `${r.finalCounts.current}/${r.finalCounts.facts}`,
        String(r.finalCounts['current+stale']),
        String(r.finalCounts['stale-only']),
        String(r.finalCounts.absent),
      ]),
    ),
  );
  console.log(`\nDisponibilidade no contexto (não mede respostas de um modelo). Relatório salvo em ${OUTPUT}`);
}

async function printPlan(stage: string | null): Promise<void> {
  const protocol = loadProtocol(ROOT);
  const smoke = await smokeView();
  const plans = await planProtocol(protocol, { calls: smoke.calls, worstTokens: smoke.worstCaseTokens, worstUsd: smoke.worstCaseUsd });
  console.log(`Plano do protocolo ${protocol.version} (calculado offline, sem chamadas):\n`);
  console.log(planText(protocol, smoke, plans, stage));
  console.log(
    'Dry-run: nenhuma chamada foi feita. Para executar uma etapa: npm run eval -- --provider openai --stage M3.x --confirm-paid [--ledger <caminho>] (exige o M3.0 aprovado e o manifesto congelado).',
  );
}

const resolveFromRoot = (path: string) => (isAbsolute(path) ? path : join(ROOT, path));

/** The key comes only from the application configuration (.env.local / environment); it is never printed or stored. */
function apiKeyFromConfig(): string {
  const key = loadConfig(process.env).openaiApiKey;
  if (!key) throw new StageRefusedError('A execução paga exige OPENAI_API_KEY em .env.local (lida pela configuração; nunca por argumento).');
  return key;
}

async function main(): Promise<void> {
  const decision = decideRun(parseEvalArgs(process.argv.slice(2)));
  switch (decision.mode) {
    case 'offline':
      await runOfflineMode();
      return;
    case 'plan':
      await printPlan(decision.stage);
      return;
    case 'export-ledger': {
      const protocol = loadProtocol(ROOT);
      const out = join(protocol.paths.resultsDir, 'ledger.csv');
      const rows = exportLedgerCsv(resolveFromRoot(decision.ledger ?? protocol.paths.defaultLedger), resolveFromRoot(out), guardPolicy(protocol));
      console.log(`${rows} linhas do ledger exportadas para ${out}`);
      return;
    }
    case 'export-review': {
      const protocol = loadProtocol(ROOT);
      const { items } = exportBlindReview({
        resultsDir: resolveFromRoot(protocol.paths.resultsDir),
        reviewDir: resolveFromRoot(protocol.paths.reviewDir),
        stage: decision.stage,
        seed: protocol.review.seed,
        fixture: protocolFixture(protocol),
        rubric: protocol.review.verdicts,
      });
      console.log(
        `${items} respostas exportadas para ${protocol.paths.reviewDir}/blind-${decision.stage}.jsonl (chave separada em key-${decision.stage}.json; não abra a chave antes de terminar a revisão).`,
      );
      return;
    }
    case 'paid': {
      const protocol = loadProtocol(ROOT);
      const ledgerPath = decision.ledger ?? protocol.paths.defaultLedger;
      console.log(`Etapa ${decision.stage} (protocolo ${protocol.version}); ledger: ${ledgerPath}`);
      const { summary, exitCode } = await runPaidStage({
        stage: decision.stage,
        root: ROOT,
        ledgerPath: resolveFromRoot(ledgerPath),
        apiKey: apiKeyFromConfig(),
      });
      console.log(`\n${decision.stage}: ${summary.status}. Resultados em ${protocol.paths.resultsDir}/${decision.stage}/ (custo calculado: US$ ${summary.ledger.stageCostUsd.toFixed(6)}; não é o valor faturado).`);
      if (summary.interruption) console.error(`Interrompida: ${summary.interruption}`);
      process.exitCode = exitCode;
      return;
    }
  }
}

main().catch((error) => {
  if (
    error instanceof PaidRunRefusedError ||
    error instanceof EvalArgsError ||
    error instanceof StageRefusedError ||
    error instanceof ManifestMismatchError ||
    error instanceof ProtocolError
  ) {
    console.error(error.message);
    process.exit(2);
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
