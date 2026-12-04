import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * npm run charts — renders docs/evaluation/charts.md from the M3 stage summaries.
 *
 * Reads ONLY experiments/m3/results/<stage>/summary.json (stages M3.1–M3.3). No network, no ledger,
 * no clock: the output depends only on those files, so two runs produce identical bytes.
 * Charts use Mermaid `xychart-beta` (one bar series per chart); every chart is followed by a table
 * with the same numbers, numerator/denominator and source file.
 */

export interface Ratio {
  n: number;
  d: number;
}

interface TokenBucket {
  calls: number;
  estimatedInput: number;
  estimatedOutput: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

interface Latency {
  n: number;
  mean: number | null;
  p50: number | null;
  p95: number | null;
  max: number | null;
}

interface CombinationJson {
  variant: string;
  strategy: string;
  group: string;
  status: string;
  reason: string | null;
  metrics?: {
    dimensions: {
      availability: { current: Ratio };
      answers: { correct: Ratio };
    };
    operational: {
      tokens: { chat: TokenBucket; probe: TokenBucket; summary: TokenBucket; total: TokenBucket };
      costUsd: number;
      latencyMs: { turn: Latency; summary: Latency; probe: Latency };
      compression: { turnCompressions: number; perTurn: Ratio; clipped: Ratio };
      failures: { rejectedTurns: Ratio; truncatedCalls: Ratio };
    };
  };
}

interface CapJson {
  id: string;
  committedUsd: number;
  committedTokens: number;
  maxUsd?: number;
  maxTokens?: number;
}

export interface StageSummaryJson {
  stage: string;
  model: string;
  status: string;
  combinations: CombinationJson[];
  ledger: { caps: CapJson[]; stageCostUsd: number; stageChargedTokens: number };
}

export interface LoadedStage {
  /** Path relative to the project root, POSIX separators (used in the "Source" column). */
  source: string;
  summary: StageSummaryJson;
}

/** One executed (completed) combination, flattened for charting. */
export interface CombinationView {
  stage: string;
  model: string;
  variant: string;
  strategy: string;
  source: string;
  availability: Ratio;
  correct: Ratio;
  rejectedTurns: Ratio;
  truncatedCalls: Ratio;
  compressions: Ratio;
  clipped: Ratio;
  tokens: { chat: TokenBucket; probe: TokenBucket; summary: TokenBucket; total: TokenBucket };
  providerTokens: number;
  costUsd: number;
  turnLatencyP50Ms: number;
  turnLatencyP95Ms: number;
}

const RESULTS_DIR = 'experiments/m3/results';
export const OUTPUT_PATH = 'docs/evaluation/charts.md';
const COMMON_VARIANT = 'paraphrased';

/** Reads every experiments/m3/results/M3.<n>/summary.json, in stage order. */
export function loadStageSummaries(root: string): LoadedStage[] {
  const dir = join(root, RESULTS_DIR);
  return readdirSync(dir)
    .filter((name) => /^M3\.\d+$/.test(name) && existsSync(join(dir, name, 'summary.json')))
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
    .map((name) => ({
      source: `${RESULTS_DIR}/${name}/summary.json`,
      summary: JSON.parse(readFileSync(join(dir, name, 'summary.json'), 'utf8')) as StageSummaryJson,
    }));
}

export function combinationViews(stages: LoadedStage[]): CombinationView[] {
  const views: CombinationView[] = [];
  for (const { source, summary } of stages) {
    for (const c of summary.combinations) {
      if (c.status !== 'completed' || !c.metrics) continue;
      const { dimensions: dim, operational: op } = c.metrics;
      views.push({
        stage: summary.stage,
        model: summary.model,
        variant: c.variant,
        strategy: c.strategy,
        source,
        availability: dim.availability.current,
        correct: dim.answers.correct,
        rejectedTurns: op.failures.rejectedTurns,
        truncatedCalls: op.failures.truncatedCalls,
        compressions: op.compression.perTurn,
        clipped: op.compression.clipped,
        tokens: op.tokens,
        providerTokens: op.tokens.total.promptTokens + op.tokens.total.completionTokens,
        costUsd: op.costUsd,
        turnLatencyP50Ms: op.latencyMs.turn.p50 ?? 0,
        turnLatencyP95Ms: op.latencyMs.turn.p95 ?? 0,
      });
    }
  }
  return views;
}

// ---------- formatting helpers (pure, locale-independent) ----------

const fmtInt = (n: number) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const fmtUsd = (n: number) => n.toFixed(4);
const ratio = (r: Ratio) => `${r.n}/${r.d}`;
/** Integer percentage n/d × 100, rounded half up; 0 when d = 0. */
export const clippedPercent = (r: Ratio) => (r.d === 0 ? 0 : Math.round((r.n / r.d) * 100));
const label = (v: CombinationView) => `${v.variant}/${v.strategy}`;

/** Smallest "nice" number (1, 2, 2.5, 5 × 10^k) that is ≥ value; used as the y-axis maximum. */
export function niceCeil(value: number): number {
  if (value <= 0) return 1;
  const exp = Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    const candidate = Number((step * 10 ** exp).toPrecision(12));
    if (candidate >= value) return candidate;
  }
  return Number((10 ** (exp + 1)).toPrecision(12));
}

const num = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(12))));

/** The default bar colour is nearly invisible on GitHub's light theme; this one contrasts on light and dark. */
const PALETTE = '%%{init: {"themeVariables": {"xyChart": {"plotColorPalette": "#2f81f7"}}}}%%';

/** `horizontal` puts the category labels on the left, so long labels neither overlap nor get clipped. */
function mermaidBar(title: string, xLabels: string[], yAxis: string, yMax: number, values: number[], horizontal = false): string {
  const xs = xLabels.map((x) => `"${x}"`).join(', ');
  return [
    '```mermaid',
    PALETTE,
    horizontal ? 'xychart-beta horizontal' : 'xychart-beta',
    `    title "${title}"`,
    `    x-axis [${xs}]`,
    `    y-axis "${yAxis}" 0 --> ${num(yMax)}`,
    `    bar [${values.map(num).join(', ')}]`,
    '```',
  ].join('\n');
}

function table(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

interface ChartSpec {
  title: string;
  yAxis: string;
  /** Fixed y maximum (the denominator for ratio charts); computed from the data when absent. */
  yMax?: number;
  value: (v: CombinationView) => number;
  /** Text shown in the table's value column. */
  cell: (v: CombinationView) => string;
  valueHeader: string;
  category: string;
  /** Optional caveat printed after the evidence category. */
  note?: string;
}

function chartBlock(spec: ChartSpec, views: CombinationView[]): string {
  const values = views.map(spec.value);
  const yMax = spec.yMax ?? niceCeil(Math.max(...values) * 1.1);
  return [
    mermaidBar(spec.title, views.map((v) => v.strategy), spec.yAxis, yMax, values),
    '',
    `Evidence category: ${spec.category}.${spec.note ? ` ${spec.note}` : ''}`,
    '',
    table(
      ['Stage', 'Model', 'Variant / strategy', spec.valueHeader, 'Source'],
      views.map((v) => [v.stage, `\`${v.model}\``, `\`${label(v)}\``, spec.cell(v), `\`${v.source}\``]),
    ),
  ].join('\n');
}

const REAL = 'real-model experiment (n = 1 per combination)';
const USAGE = 'provider-reported usage (n = 1 per combination)';
const COST = 'calculated cost = provider-reported usage × list price; not the billed amount (n = 1 per combination)';

function validComparisonSpecs(modelLabel: string, d: { facts: number; probes: number }): ChartSpec[] {
  return [
    {
      title: `${modelLabel}: user facts available in context (of ${d.facts})`,
      yAxis: `Facts with current value in context (of ${d.facts})`,
      yMax: d.facts,
      value: (v) => v.availability.n,
      cell: (v) => ratio(v.availability),
      valueHeader: 'Available (n/d)',
      category: `${REAL}; lexical anchors, deterministic`,
    },
    {
      title: `${modelLabel}: correct answers (of ${d.probes} probes)`,
      yAxis: `Probes scored correct (of ${d.probes})`,
      yMax: d.probes,
      value: (v) => v.correct.n,
      cell: (v) => ratio(v.correct),
      valueHeader: 'Correct (n/d)',
      category: `${REAL}; deterministic scoreAnswer`,
      note:
        '**Note:** 2 of the 14 probes (`preference` and `remote`) are flawed by design (H-3 in [threats to validity](threats-to-validity.md#h-3-the-preference-and-remote-probes-are-flawed)). These are the official v1 results, uncorrected; a post-hoc analysis that excludes the two probes is in [results](results.md#post-hoc-sensitivity-analysis).',
    },
    {
      title: `${modelLabel}: provider-reported tokens, input + output, all call types`,
      yAxis: 'Tokens (provider-reported)',
      value: (v) => v.providerTokens,
      cell: (v) =>
        `${fmtInt(v.providerTokens)} (summarization: ${fmtInt(v.tokens.summary.promptTokens + v.tokens.summary.completionTokens)}; cached input: ${fmtInt(v.tokens.total.cachedPromptTokens)})`,
      valueHeader: 'Tokens',
      category: USAGE,
    },
    {
      title: `${modelLabel}: calculated cost per combination (USD, not billed)`,
      yAxis: 'US dollars (calculated)',
      value: (v) => Number(fmtUsd(v.costUsd)),
      cell: (v) => `US$ ${fmtUsd(v.costUsd)} (summarization: US$ ${fmtUsd(v.tokens.summary.costUsd)})`,
      valueHeader: 'Calculated cost',
      category: COST,
    },
    {
      title: `${modelLabel}: end-to-end turn latency, median (ms)`,
      yAxis: 'Milliseconds (p50 of 46 turns)',
      value: (v) => v.turnLatencyP50Ms,
      cell: (v) => `p50 ${fmtInt(v.turnLatencyP50Ms)} ms · p95 ${fmtInt(v.turnLatencyP95Ms)} ms`,
      valueHeader: 'Turn latency',
      category: `${REAL}; wall-clock, includes summarization calls on turns that compress`,
    },
  ];
}

const MODEL_LABELS: Record<string, string> = { 'gpt-6-luna': 'Luna (gpt-6-luna)', 'gpt-6.1-terra': 'Terra (gpt-6.1-terra)' };
const modelLabel = (model: string) => MODEL_LABELS[model] ?? model;

/** Builds the whole charts.md document. Pure: same input, same output. */
export function buildChartsMarkdown(stages: LoadedStage[]): string {
  const views = combinationViews(stages);
  const models = [...new Set(views.map((v) => v.model))];
  const out: string[] = [];

  out.push(
    '# M3 charts (generated)',
    '',
    '<!-- Generated by `npm run charts` (scripts/m3Charts.ts) from experiments/m3/results/*/summary.json. Do not edit by hand. -->',
    '',
    'Generated by `npm run charts` from the stage summaries in `experiments/m3/results/M3.*/summary.json`. The script reads nothing else and writes no date, so regenerating it gives the same file. Context and caveats: [results](results.md) and [threats to validity](threats-to-validity.md).',
    '',
    '> **Read this first.** Every bar is a **single run** (n = 1 per combination). There are **no confidence intervals and no statistical significance**; differences between bars are observations from one run, not estimates. The configuration is deliberately reduced (2,048-token window) to force compressions, and it is not the application default. Costs are **calculated** from provider-reported usage and list prices; they are **not** billed amounts.',
    '',
    'Each chart has one bar per strategy. The table under it repeats the numbers with numerator/denominator and the source file, for readers whose Markdown viewer does not render Mermaid `xychart-beta`.',
    '',
    '## 1. Least-confounded comparison: same variant (`paraphrased`), same model',
    '',
    'Within each model, the strategies below ran on the same fixture variant (`paraphrased`), the same application configuration and the same probes. This is the only comparison the pre-registered design supports. Two caveats still apply: the gap between `summary` and `sliding`/`token` in availability is largely determined by design (after 46 turns, a 10-message window or a 1,792-token budget cannot hold the facts stated in turns 1–29), and each run discarded a different set of truncated filler turns (see section 2 and [threats to validity](threats-to-validity.md), H-2). `full` was not run with a real model, so there is no upper-bound bar.',
  );

  for (const model of models) {
    const subset = views.filter((v) => v.model === model && v.variant === COMMON_VARIANT);
    if (subset.length < 2) continue;
    const d = { facts: subset[0]!.availability.d, probes: subset[0]!.correct.d };
    out.push('', `### ${modelLabel(model)}`);
    for (const spec of validComparisonSpecs(modelLabel(model), d)) {
      out.push('', `#### ${spec.title}`, '', chartBlock(spec, subset));
    }
  }

  out.push(
    '',
    '## 2. Descriptive only (not the least-confounded comparison)',
    '',
    'These charts put runs side by side that differ in more than the strategy (model, fixture variant, and the set of turns rejected by truncation). They describe what happened in each run; they do **not** support claims that one model or one variant is better. Terra vs Luna and `canonical` vs `paraphrased` are confounded by the truncation problem (H-2) and have n = 1.',
  );

  const summaryRuns = views.filter((v) => v.strategy === 'summary');
  const xLabel = (v: CombinationView) => `${v.stage} ${v.model === 'gpt-6-luna' ? 'Luna' : v.model === 'gpt-6.1-terra' ? 'Terra' : v.model} ${v.variant.slice(0, 4)}/${v.strategy}`;
  const describe = (title: string, yAxis: string, yMax: number, rows: CombinationView[], value: (v: CombinationView) => number) =>
    mermaidBar(title, rows.map(xLabel), yAxis, yMax, rows.map(value), true);

  out.push(
    '',
    '### 2.1 Rejected turns (truncated at 600 output tokens), all executed runs',
    '',
    describe('Rejected chat turns (of 46), finish_reason = length', 'Rejected turns (of 46)', 46, views, (v) => v.rejectedTurns.n),
    '',
    `Evidence category: ${REAL}. A rejected turn persists nothing; every rejected turn was a filler turn without a user fact.`,
    '',
    table(
      ['Stage', 'Model', 'Variant / strategy', 'Rejected turns (n/d)', 'Truncated calls (n/d)', 'Source'],
      views.map((v) => [v.stage, `\`${v.model}\``, `\`${label(v)}\``, ratio(v.rejectedTurns), ratio(v.truncatedCalls), `\`${v.source}\``]),
    ),
  );

  out.push(
    '',
    '### 2.2 Compression frequency, `summary` runs',
    '',
    describe('Turns that triggered a compression (of 46)', 'Compressions (of 46 turns)', 46, summaryRuns, (v) => v.compressions.n),
    '',
    `Evidence category: ${REAL}. Confounded by truncation: the Luna runs rejected more turns and persisted less history, which may have contributed to their lower compression counts (not tested).`,
    '',
    table(
      ['Stage', 'Model', 'Variant / strategy', 'Compressions (n/d turns)', 'Clipped summaries (n/d compressions)', 'Source'],
      summaryRuns.map((v) => [v.stage, `\`${v.model}\``, `\`${label(v)}\``, ratio(v.compressions), ratio(v.clipped), `\`${v.source}\``]),
    ),
  );

  out.push(
    '',
    '### 2.3 Clipped summaries, `summary` runs',
    '',
    describe('Summaries clipped to SUMMARY_MAX_TOKENS = 160 (%)', 'Clipped summaries (% of compressions)', 100, summaryRuns, (v) => clippedPercent(v.clipped)),
    '',
    `Evidence category: ${REAL}. Bars are percentages of each run's own compressions (n/d): ${summaryRuns.map((v) => `${xLabel(v)} ${ratio(v.clipped)}`).join('; ')}. Total: ${summaryRuns.reduce((s, v) => s + v.clipped.n, 0)}/${summaryRuns.reduce((s, v) => s + v.clipped.d, 0)}.`,
  );

  // Budget caps: the ledger snapshot recorded in the last stage summary is cumulative over all stages.
  const last = stages[stages.length - 1];
  if (last) {
    out.push(
      '',
      '## 3. Budget caps after the last stage',
      '',
      `Cumulative ledger snapshot recorded in \`${last.source}\` (all stages, including the M3.0 smoke test). Evidence category: calculated cost and provider-reported usage, not billed.`,
      '',
      table(
        ['Cap', 'Limit', 'Committed', 'Share of limit'],
        last.summary.ledger.caps.map((c) =>
          c.maxUsd !== undefined
            ? [`\`${c.id}\``, `US$ ${c.maxUsd.toFixed(2)}`, `US$ ${fmtUsd(c.committedUsd)}`, `${((c.committedUsd / c.maxUsd) * 100).toFixed(1)}%`]
            : [`\`${c.id}\``, `${fmtInt(c.maxTokens ?? 0)} tokens`, `${fmtInt(c.committedTokens)} tokens`, `${((c.committedTokens / (c.maxTokens ?? 1)) * 100).toFixed(1)}%`],
        ),
      ),
    );
  }

  return `${out.join('\n')}\n`;
}

export function writeCharts(root: string): string {
  const markdown = buildChartsMarkdown(loadStageSummaries(root));
  const target = join(root, OUTPUT_PATH);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, markdown);
  return target;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  writeCharts(root);
  console.log(`Charts written to ${OUTPUT_PATH}`);
}
