import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { BASE_FIXTURE, M3_FIXTURE } from '../eval/fixtures';
import { computeManifest, describeDiff, diffManifests, isEmptyDiff, type Manifest } from '../eval/m3/manifest';
import { planProtocol } from '../eval/m3/plan';
import { planMarkdown } from '../eval/m3/planReport';
import { loadProtocol } from '../eval/m3/protocol';
import { smokePlan } from '../eval/m3/smoke';
import { fmtInt, mdTable } from '../eval/markdown';
import { extensionTables } from '../eval/report';

/**
 * npm run protocol:freeze — refreshes the generated blocks of the protocol document (fixture tables and
 * offline plan) and writes the freeze manifest (SHA-256 of every experimental file).
 *
 * An existing manifest is never replaced silently: if the frozen files changed, the command refuses
 * unless --refreeze is given AND no result of this protocol version exists yet. After any result exists,
 * a change requires a new protocol version (protocol-v2), keeping v1 and its results untouched.
 */

const ROOT = process.cwd();
const BLOCKS = {
  fixture: ['<!-- gerado:fixture:inicio -->', '<!-- gerado:fixture:fim -->'],
  plan: ['<!-- gerado:plano:inicio -->', '<!-- gerado:plano:fim -->'],
} as const;

function replaceBlock(text: string, [start, end]: readonly [string, string], body: string): string {
  const i = text.indexOf(start);
  const j = text.indexOf(end);
  if (i < 0 || j < i) throw new Error(`Marcadores ${start} / ${end} ausentes no documento do protocolo.`);
  return `${text.slice(0, i + start.length)}\n${body}\n${text.slice(j)}`;
}

function fixtureBlock(): string {
  const probes = M3_FIXTURE.probes.map((p) => {
    const expect = p.expectAll?.length ? p.expectAll.map((g) => `(${g.join(', ')})`).join(' E ') : p.expect.join(', ') || '—';
    return [`\`${p.id}\``, p.kind, p.question, p.factKey ?? '— (negativo)', expect, p.forbid.slice(0, 6).join(', ') + (p.forbid.length > 6 ? ` e mais ${p.forbid.length - 6}` : '') || '—'];
  });
  return [
    `Fixture \`${M3_FIXTURE.id}\`: ${M3_FIXTURE.conversation.length} turnos (os ${BASE_FIXTURE.conversation.length} da fixture base \`${BASE_FIXTURE.id}\` sem alteração + ${M3_FIXTURE.conversation.length - BASE_FIXTURE.conversation.length} da extensão), reinício da sessão após o turno ${M3_FIXTURE.restartAfterTurn}, ${M3_FIXTURE.facts.filter((f) => f.owner === 'user').length} fatos do usuário, 1 distrator e ${M3_FIXTURE.probes.length} probes. Fatos e enunciados da parte base: \`docs/AVALIACAO.md\` §5.`,
    '',
    'Extensão (turnos 41–46):',
    '',
    ...extensionTables(),
    '',
    'Todos os probes (perguntas, respostas esperadas e valores proibidos usados por `scoreAnswer`):',
    '',
    mdTable(['Probe', 'Tipo', 'Pergunta', 'Fato', 'Esperado (âncoras)', 'Proibido (âncoras)'], probes),
  ].join('\n');
}

function resultsExist(resultsDir: string, ledgerPath: string): boolean {
  if (existsSync(ledgerPath)) return true;
  if (!existsSync(resultsDir)) return false;
  return readdirSync(resultsDir).some((d) => d.startsWith('M3.') && readdirSync(join(resultsDir, d)).length > 0);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ args: process.argv.slice(2), strict: true, options: { refreeze: { type: 'boolean' } } });
  const protocol = loadProtocol(ROOT);
  const smoke = await smokePlan(protocol);
  const view = { model: smoke.model, calls: smoke.requests.length, worstCaseTokens: smoke.worstCaseTokens, worstCaseUsd: smoke.worstCaseUsd };
  const plans = await planProtocol(protocol, { calls: view.calls, worstTokens: view.worstCaseTokens, worstUsd: view.worstCaseUsd });

  const mdPath = join(ROOT, protocol.paths.markdown);
  let md = readFileSync(mdPath, 'utf8');
  md = replaceBlock(md, BLOCKS.fixture, fixtureBlock());
  md = replaceBlock(md, BLOCKS.plan, planMarkdown(protocol, view, plans).join('\n'));

  const manifestPath = join(ROOT, protocol.paths.manifest);
  const previous = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest) : null;
  const original = readFileSync(mdPath, 'utf8');
  writeFileSync(mdPath, md);
  const next = computeManifest(ROOT);

  if (previous) {
    const diff = diffManifests(previous, next);
    if (isEmptyDiff(diff)) {
      console.log(`Protocolo ${protocol.version} já congelado e inalterado (${Object.keys(next.files).length} arquivos). Manifesto mantido.`);
      return;
    }
    const blocked = resultsExist(join(ROOT, protocol.paths.resultsDir), join(ROOT, protocol.paths.defaultLedger));
    if (!values.refreeze || blocked) {
      writeFileSync(mdPath, original);
      console.error(`Arquivos congelados mudaram desde o congelamento: ${describeDiff(diff)}.`);
      console.error(
        blocked
          ? `Já existem resultados ou ledger do protocolo ${protocol.version}: crie protocol-v2 (nova versão, novo manifesto e novo diretório de resultados) em vez de recongelar.`
          : 'Nenhum resultado existe ainda: para recongelar conscientemente, repita com --refreeze.',
      );
      process.exit(2);
    }
  }
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`Manifesto ${protocol.paths.manifest} gravado: ${fmtInt(Object.keys(next.files).length)} arquivos (SHA-256).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
