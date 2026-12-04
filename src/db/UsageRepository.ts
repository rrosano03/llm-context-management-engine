import type { CallAccounting, LLMCallKind, Strategy } from '../types';
import { type DB, now } from './database';

export interface UsageTotals {
  calls: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  /** Sum over calls where the provider reported usage. Null when no call reported it (e.g. offline mock). */
  providerInputTokens: number | null;
  providerOutputTokens: number | null;
  /** How many of `calls` have provider-reported usage. */
  providerReportedCalls: number;
  /** Provider-reported cached input and reasoning output (subsets of the totals above). */
  providerCachedTokens: number | null;
  providerReasoningTokens: number | null;
  /** Sum of measured call latencies. */
  latencyMs: number;
}

export type UsageByKind = Record<LLMCallKind, UsageTotals>;

interface TotalsRow {
  kind: LLMCallKind;
  calls: number;
  est_in: number;
  est_out: number;
  prov_in: number | null;
  prov_out: number | null;
  reported: number;
  prov_cached: number | null;
  prov_reasoning: number | null;
  latency: number | null;
}

const empty = (): UsageTotals => ({
  calls: 0,
  estimatedInputTokens: 0,
  estimatedOutputTokens: 0,
  providerInputTokens: null,
  providerOutputTokens: null,
  providerReportedCalls: 0,
  providerCachedTokens: null,
  providerReasoningTokens: null,
  latencyMs: 0,
});

const toTotals = (r: TotalsRow): UsageTotals => ({
  calls: r.calls,
  estimatedInputTokens: r.est_in,
  estimatedOutputTokens: r.est_out,
  providerInputTokens: r.prov_in,
  providerOutputTokens: r.prov_out,
  providerReportedCalls: r.reported,
  providerCachedTokens: r.prov_cached,
  providerReasoningTokens: r.prov_reasoning,
  latencyMs: r.latency ?? 0,
});

const TOTALS_COLUMNS = `COUNT(*) AS calls,
                SUM(estimated_input_tokens) AS est_in, SUM(estimated_output_tokens) AS est_out,
                SUM(provider_input_tokens) AS prov_in, SUM(provider_output_tokens) AS prov_out,
                COUNT(provider_input_tokens) AS reported,
                SUM(provider_cached_tokens) AS prov_cached, SUM(provider_reasoning_tokens) AS prov_reasoning,
                SUM(latency_ms) AS latency`;

/** Ledger of every LLM call (chat and summarization), including rejected and failed ones. */
export class UsageRepository {
  constructor(private readonly db: DB) {}

  log(sessionId: string, strategy: Strategy, call: CallAccounting, model: string | null = null): void {
    this.db
      .prepare(
        `INSERT INTO llm_calls (session_id, kind, strategy, outcome, estimated_input_tokens, estimated_output_tokens,
                                provider_input_tokens, provider_output_tokens, created_at, model, latency_ms,
                                provider_cached_tokens, provider_reasoning_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        call.kind,
        strategy,
        call.outcome,
        call.estimatedInputTokens,
        call.estimatedOutputTokens,
        call.providerUsage?.promptTokens ?? null,
        call.providerUsage?.completionTokens ?? null,
        now(),
        model,
        call.latencyMs ?? null,
        call.providerUsage?.cachedPromptTokens ?? null,
        call.providerUsage?.reasoningTokens ?? null,
      );
  }

  totals(sessionId: string): UsageByKind {
    const rows = this.db
      .prepare(
        `SELECT kind, ${TOTALS_COLUMNS} FROM llm_calls WHERE session_id = ? GROUP BY kind`,
      )
      .all(sessionId) as unknown as TotalsRow[];

    const result: UsageByKind = { chat: empty(), summary: empty() };
    for (const r of rows) result[r.kind] = toTotals(r);
    return result;
  }

  /** Totals per strategy and kind (a session may switch strategy; each call records the one in use). */
  totalsByStrategy(sessionId: string): Partial<Record<Strategy, UsageByKind>> {
    const rows = this.db
      .prepare(`SELECT strategy, kind, ${TOTALS_COLUMNS} FROM llm_calls WHERE session_id = ? GROUP BY strategy, kind`)
      .all(sessionId) as unknown as (TotalsRow & { strategy: Strategy })[];
    const result: Partial<Record<Strategy, UsageByKind>> = {};
    for (const r of rows) {
      const byKind = (result[r.strategy] ??= { chat: empty(), summary: empty() });
      byKind[r.kind] = toTotals(r);
    }
    return result;
  }

  /**
   * Chat calls made since the most recent summarization, if that summarization failed or was rejected.
   * Null when the last summarization succeeded (or none happened). Used to back off retries.
   */
  chatCallsSinceFailedSummary(sessionId: string): number | null {
    const last = this.db
      .prepare(`SELECT id, outcome FROM llm_calls WHERE session_id = ? AND kind = 'summary' ORDER BY id DESC LIMIT 1`)
      .get(sessionId) as unknown as { id: number; outcome: string } | undefined;
    if (!last || (last.outcome !== 'failed' && last.outcome !== 'rejected')) return null;
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ? AND kind = 'chat' AND id > ?`)
      .get(sessionId, last.id) as unknown as { n: number };
    return row.n;
  }

  list(sessionId: string): (CallAccounting & { strategy: Strategy })[] {
    const rows = this.db
      .prepare('SELECT * FROM llm_calls WHERE session_id = ? ORDER BY id')
      .all(sessionId) as unknown as {
      kind: LLMCallKind;
      strategy: Strategy;
      outcome: CallAccounting['outcome'];
      estimated_input_tokens: number;
      estimated_output_tokens: number;
      provider_input_tokens: number | null;
      provider_output_tokens: number | null;
    }[];
    return rows.map((r) => ({
      kind: r.kind,
      strategy: r.strategy,
      outcome: r.outcome,
      estimatedInputTokens: r.estimated_input_tokens,
      estimatedOutputTokens: r.estimated_output_tokens,
      providerUsage:
        r.provider_input_tokens === null
          ? null
          : { promptTokens: r.provider_input_tokens, completionTokens: r.provider_output_tokens ?? 0 },
    }));
  }
}
