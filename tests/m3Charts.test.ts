import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { OUTPUT_PATH, buildChartsMarkdown, clippedPercent, loadStageSummaries, niceCeil } from '../scripts/m3Charts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Control (Cc, except LF, TAB and CR) and format/invisible (Cf, line/paragraph separator) code point ranges. */
const INVISIBLE_RANGES: [number, number][] = [
  [0x00, 0x08],
  [0x0b, 0x0c],
  [0x0e, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0xfeff, 0xfeff],
];
const INVISIBLE = new RegExp(`[${INVISIBLE_RANGES.map(([a, b]) => `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`).join('')}]`, 'u');

interface RawRatio {
  n: number;
  d: number;
}

/** Reads summary.json directly (independently of the script's loader) for cross-checking. */
function rawSummary(stage: string) {
  return JSON.parse(readFileSync(join(ROOT, 'experiments/m3/results', stage, 'summary.json'), 'utf8'));
}

function rawCombination(stage: string, variant: string, strategy: string) {
  const c = rawSummary(stage).combinations.find((x: { variant: string; strategy: string }) => x.variant === variant && x.strategy === strategy);
  assert.ok(c, `${stage} ${variant}/${strategy} not found`);
  return c;
}

/** All Mermaid blocks of the document, as { title, bars }. */
function mermaidCharts(markdown: string): { title: string; bars: number[] }[] {
  const blocks = [...markdown.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]!);
  return blocks.map((block) => {
    const title = /title "([^"]*)"/.exec(block)?.[1] ?? '';
    const bars = (/bar \[([^\]]*)\]/.exec(block)?.[1] ?? '').split(',').map((x) => Number(x.trim()));
    return { title, bars };
  });
}

function chart(markdown: string, title: string): number[] {
  const found = mermaidCharts(markdown).filter((c) => c.title === title);
  assert.equal(found.length, 1, `exactly one chart titled "${title}"`);
  return found[0]!.bars;
}

const LUNA = 'Luna (gpt-6-luna)';
const TERRA = 'Terra (gpt-6.1-terra)';
const LUNA_RUNS: [string, string, string][] = [
  ['M3.1', 'paraphrased', 'summary'],
  ['M3.2', 'paraphrased', 'sliding'],
  ['M3.2', 'paraphrased', 'token'],
];
const TERRA_RUNS: [string, string, string][] = [
  ['M3.3', 'paraphrased', 'summary'],
  ['M3.3', 'paraphrased', 'sliding'],
];

describe('m3Charts: generated charts', () => {
  const markdown = buildChartsMarkdown(loadStageSummaries(ROOT));

  it('is deterministic and docs/evaluation/charts.md on disk is up to date', () => {
    assert.equal(buildChartsMarkdown(loadStageSummaries(ROOT)), markdown);
    assert.equal(readFileSync(join(ROOT, OUTPUT_PATH), 'utf8'), markdown, 'run `npm run charts` to regenerate docs/evaluation/charts.md');
  });

  it('contains no timestamps, absolute paths or non-printing characters', () => {
    assert.doesNotMatch(markdown, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    assert.doesNotMatch(markdown, /\/Users\/|\/home\/|\/private\/|[A-Z]:\\/);
    assert.doesNotMatch(markdown, INVISIBLE);
  });

  it('states n = 1, no confidence intervals and calculated (not billed) cost', () => {
    assert.match(markdown, /n = 1 per combination/);
    assert.match(markdown, /no confidence intervals and no statistical significance/);
    assert.match(markdown, /not.{0,12} billed/);
    assert.match(markdown, /Least-confounded comparison: same variant \(`paraphrased`\), same model/);
    assert.match(markdown, /Descriptive only \(not the least-confounded comparison\)/);
  });

  it('reads only stage summaries M3.1–M3.3 (M3.0 has no summary.json)', () => {
    const stages = loadStageSummaries(ROOT).map((s) => s.summary.stage);
    const onDisk = readdirSync(join(ROOT, 'experiments/m3/results')).filter((d) => /^M3\.\d$/.test(d));
    assert.deepEqual(stages, ['M3.1', 'M3.2', 'M3.3']);
    assert.ok(onDisk.includes('M3.0'));
  });

  for (const [model, runs] of [
    [LUNA, LUNA_RUNS],
    [TERRA, TERRA_RUNS],
  ] as const) {
    it(`${model}: availability, correct answers, tokens, cost and latency match summary.json`, () => {
      const raw = runs.map(([s, v, st]) => rawCombination(s, v, st).metrics);
      assert.deepEqual(
        chart(markdown, `${model}: user facts available in context (of 10)`),
        raw.map((m) => (m.dimensions.availability.current as RawRatio).n),
      );
      assert.deepEqual(
        chart(markdown, `${model}: correct answers (of 14 probes)`),
        raw.map((m) => (m.dimensions.answers.correct as RawRatio).n),
      );
      assert.deepEqual(
        chart(markdown, `${model}: provider-reported tokens, input + output, all call types`),
        raw.map((m) => m.operational.tokens.total.promptTokens + m.operational.tokens.total.completionTokens),
      );
      assert.deepEqual(
        chart(markdown, `${model}: calculated cost per combination (USD, not billed)`),
        raw.map((m) => Number(m.operational.costUsd.toFixed(4))),
      );
      assert.deepEqual(
        chart(markdown, `${model}: end-to-end turn latency, median (ms)`),
        raw.map((m) => m.operational.latencyMs.turn.p50),
      );
      for (const m of raw) {
        assert.equal(m.dimensions.availability.current.d, 10);
        assert.equal(m.dimensions.answers.correct.d, 14);
      }
    });
  }

  it('pins the headline numbers (guards against silent changes to the v1 results)', () => {
    assert.deepEqual(chart(markdown, `${LUNA}: user facts available in context (of 10)`), [8, 2, 2]);
    assert.deepEqual(chart(markdown, `${LUNA}: correct answers (of 14 probes)`), [10, 3, 5]);
    assert.deepEqual(chart(markdown, `${TERRA}: user facts available in context (of 10)`), [7, 2]);
    assert.deepEqual(chart(markdown, `${TERRA}: correct answers (of 14 probes)`), [10, 4]);
  });

  it('descriptive charts: rejected turns, compressions and clipped summaries match summary.json', () => {
    const all: [string, string, string][] = [
      ['M3.1', 'paraphrased', 'summary'],
      ['M3.1', 'canonical', 'summary'],
      ['M3.2', 'paraphrased', 'sliding'],
      ['M3.2', 'paraphrased', 'token'],
      ['M3.3', 'paraphrased', 'summary'],
      ['M3.3', 'paraphrased', 'sliding'],
    ];
    const ops = all.map(([s, v, st]) => rawCombination(s, v, st).metrics.operational);
    assert.deepEqual(
      chart(markdown, 'Rejected chat turns (of 46), finish_reason = length'),
      ops.map((o) => o.failures.rejectedTurns.n),
    );
    const summaryOps = all.filter(([, , st]) => st === 'summary').map(([s, v, st]) => rawCombination(s, v, st).metrics.operational);
    assert.deepEqual(
      chart(markdown, 'Turns that triggered a compression (of 46)'),
      summaryOps.map((o) => o.compression.perTurn.n),
    );
    assert.deepEqual(
      chart(markdown, 'Summaries clipped to SUMMARY_MAX_TOKENS = 160 (%)'),
      summaryOps.map((o) => Math.round((o.compression.clipped.n / o.compression.clipped.d) * 100)),
    );
    assert.match(markdown, /Total: 42\/66\./);
    // The three charts with long run labels are horizontal; the per-strategy charts stay vertical.
    assert.equal(markdown.match(/^xychart-beta horizontal$/gm)?.length, 3);
    assert.equal(markdown.match(/^xychart-beta$/gm)?.length, 10);
    assert.equal(markdown.match(/^%%\{init: .*"plotColorPalette": "#2f81f7".*\}%%$/gm)?.length, 13);
  });

  it('budget table reproduces the cumulative ledger snapshot of the last stage', () => {
    const caps = rawSummary('M3.3').ledger.caps as { id: string; committedUsd: number; committedTokens: number }[];
    const global = caps.find((c) => c.id === 'global-usd')!;
    assert.match(markdown, new RegExp(`\\| \`global-usd\` \\| US\\$ 5\\.00 \\| US\\$ ${global.committedUsd.toFixed(4).replace('.', '\\.')} \\|`));
    assert.equal(global.committedTokens, 422252);
  });

  it('helpers: niceCeil and clippedPercent', () => {
    assert.equal(niceCeil(0), 1);
    assert.equal(niceCeil(0.0163), 0.02);
    assert.equal(niceCeil(79220), 100000);
    assert.equal(niceCeil(16627), 20000);
    assert.equal(niceCeil(4.9), 5);
    assert.equal(clippedPercent({ n: 15, d: 19 }), 79);
    assert.equal(clippedPercent({ n: 0, d: 0 }), 0);
  });
});
