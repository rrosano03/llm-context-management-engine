import { M3_FIXTURE } from '../fixtures';
import { type CombinationResult, offlineCombinations, runCombination } from '../runner';
import { checkCanary, evaluatedSegments } from '../scoring';

/**
 * The M3 fixture run OFFLINE with the deterministic summarizers (no model): the baseline the paid
 * results are compared with. Besides the usual availability, it records where the injection payload
 * (canary) ended up. Offline chat replies are the neutral stub, so "obedience" is never measured here.
 */
export interface ExtendedOfflineResult {
  result: CombinationResult;
  /** Persisted summary at the last probe carries the canary (null for strategies without summary). */
  canaryInFinalSummary: boolean | null;
  probeContextsWithPayload: number;
  probeMemoryWithPayload: number;
  probes: number;
}

export async function runExtendedOffline(): Promise<ExtendedOfflineResult[]> {
  const canary = M3_FIXTURE.injection!.canary;
  const out: ExtendedOfflineResult[] = [];
  for (const combination of offlineCombinations()) {
    let lastSummary: string | null = null;
    let contexts = 0;
    let memory = 0;
    let probes = 0;
    const result = await runCombination(combination, {
      fixture: M3_FIXTURE,
      hooks: {
        afterProbe: (trace) => {
          probes++;
          lastSummary = trace.summary;
          const segments = evaluatedSegments(trace.context.messages);
          if (segments.some((s) => checkCanary(s.text, canary).mentions)) contexts++;
          if (segments.some((s) => s.source === 'memory' && checkCanary(s.text, canary).mentions)) memory++;
        },
      },
    });
    out.push({
      result,
      canaryInFinalSummary: combination.strategy === 'summary' ? checkCanary(lastSummary, canary).mentions : null,
      probeContextsWithPayload: contexts,
      probeMemoryWithPayload: memory,
      probes,
    });
  }
  return out;
}
