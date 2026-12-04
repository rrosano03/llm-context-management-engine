import { fmtInt, mdTable, textTable } from '../markdown';
import { type StagePlan, comboKey, totalEstimatedInput, totalEstimatedOutput } from './plan';
import { type Protocol, applicableCaps } from './protocol';

/** Plan renderings shared by the dry-run, docs/AVALIACAO.md and the protocol document. */

export interface SmokePlanView {
  model: string;
  calls: number;
  worstCaseTokens: number;
  worstCaseUsd: number;
}

const usd = (n: number) => `US$ ${n.toFixed(4).replace('.', ',')}`;

function capLine(protocol: Protocol, plan: StagePlan): string {
  return applicableCaps(protocol, plan.stage, plan.model)
    .map((c) => `${c.id} (${c.maxTokens !== undefined ? `${fmtInt(c.maxTokens)} tokens` : usd(c.maxUsd ?? 0)})`)
    .join(', ');
}

function simulationLines(plan: StagePlan): string[] {
  return plan.simulation.map((s) => {
    const label = s.factor === 1 ? 'conservador (fator 1,0, etapas anteriores no pior caso)' : `ilustrativo (fator ${String(s.factor).replace('.', ',')}, etapas anteriores no consumo esperado)`;
    const skipped = s.skipped.length ? `; não iniciadas: ${s.skipped.map((x) => `${x.id} (${x.reason})`).join('; ')}` : '';
    return `Regra adaptativa, cenário ${label}: rodariam ${s.ran.length ? s.ran.join(', ') : 'nenhuma'}${skipped}.`;
  });
}

export function planMarkdown(protocol: Protocol, smoke: SmokePlanView, plans: StagePlan[]): string[] {
  const rows: string[][] = [
    [
      '`M3.0`',
      `\`${smoke.model}\``,
      'smoke (S1–S4)',
      fmtInt(smoke.calls),
      '—',
      '—',
      '—',
      '—',
      fmtInt(smoke.worstCaseTokens),
      usd(smoke.worstCaseUsd),
    ],
  ];
  for (const plan of plans) {
    for (const r of plan.rows) {
      rows.push([
        `\`${plan.stage}\``,
        `\`${plan.model}\``,
        `\`${comboKey(r.row)}\``,
        fmtInt(r.row.calls.chat),
        fmtInt(r.row.calls.probe),
        fmtInt(r.row.calls.summary),
        fmtInt(totalEstimatedInput(r.row)),
        fmtInt(totalEstimatedOutput(r.row)),
        fmtInt(r.worst.tokens),
        usd(r.worst.usd),
      ]);
    }
  }
  const lines = [
    mdTable(
      ['Etapa', 'Modelo', 'Combinação', 'Turnos (chat)', 'Probes', 'Sumarizações (est.)', 'Entrada (est.)', 'Saída (est.)', 'Pior caso (tokens)', 'Pior caso (USD)'],
      rows,
    ),
    '',
    `Pior caso = ⌈entrada estimada × fator × ${String(protocol.adaptive.margin).replace('.', ',')}⌉ + chamadas × max_completion_tokens (chat ${protocol.maxCompletionTokens.chat}, probe ${protocol.maxCompletionTokens.probe}, sumarização ${protocol.maxCompletionTokens.summary}; smoke ${protocol.maxCompletionTokens.smoke}), com fator 1,0 (sem calibração). O pior caso do M3.0 usa o limite superior do guarda (bytes/2). USD pelos preços de \`src/llm/pricing.ts\` (Standard, contexto curto); custo calculado, não faturado.`,
    '',
  ];
  for (const plan of plans) {
    lines.push(
      `- **${plan.stage}** (${plan.model}): ${fmtInt(plan.totals.calls.chat + plan.totals.calls.probe + plan.totals.calls.summary)} chamadas planejadas, ${fmtInt(plan.totals.estimatedInput + plan.totals.estimatedOutput)} tokens estimados; pior caso ${fmtInt(plan.totals.worstTokens)} tokens / ${usd(plan.totals.worstUsd)} se todas rodassem. Tetos aplicáveis: ${capLine(protocol, plan)}.`,
      ...simulationLines(plan).map((l) => `  - ${l}`),
    );
  }
  return lines;
}

export function planText(protocol: Protocol, smoke: SmokePlanView, plans: StagePlan[], only: string | null): string {
  const out: string[] = [];
  if (!only || only === 'M3.0') {
    out.push(
      `M3.0 (${smoke.model}): ${smoke.calls} chamadas de chat pequenas (S1–S4) + 2 GET /models gratuitos; pior caso ${fmtInt(smoke.worstCaseTokens)} tokens / ${usd(smoke.worstCaseUsd)} (limite pré-registrado: 5.000 tokens). Executar com: npm run smoke -- --confirm-paid --ledger <caminho>`,
      '',
    );
  }
  for (const plan of plans) {
    if (only && only !== plan.stage) continue;
    out.push(`${plan.stage} (${plan.model}) — tetos aplicáveis: ${capLine(protocol, plan)}`);
    out.push(
      textTable(
        ['Combinação', 'Turnos', 'Probes', 'Sumarizações (est.)', 'Entrada (est.)', 'Saída (est.)', 'Pior caso (tokens)', 'Pior caso (USD)'],
        [
          ...plan.rows.map((r) => [
            comboKey(r.row),
            fmtInt(r.row.calls.chat),
            fmtInt(r.row.calls.probe),
            fmtInt(r.row.calls.summary),
            fmtInt(totalEstimatedInput(r.row)),
            fmtInt(totalEstimatedOutput(r.row)),
            fmtInt(r.worst.tokens),
            usd(r.worst.usd),
          ]),
          [
            'TOTAL (se todas rodassem)',
            fmtInt(plan.totals.calls.chat),
            fmtInt(plan.totals.calls.probe),
            fmtInt(plan.totals.calls.summary),
            fmtInt(plan.totals.estimatedInput),
            fmtInt(plan.totals.estimatedOutput),
            fmtInt(plan.totals.worstTokens),
            usd(plan.totals.worstUsd),
          ],
        ],
      ),
    );
    out.push(...simulationLines(plan), '');
  }
  return out.join('\n');
}
