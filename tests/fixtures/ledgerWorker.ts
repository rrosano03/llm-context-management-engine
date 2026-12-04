// Child process used by tests/costGuard.test.ts: tries to reserve N requests against a shared ledger.
import { BudgetRefusedError, CostLedger, type GuardPolicy } from '../../src/llm/costGuard';

const [path, attemptsRaw, policyJson] = process.argv.slice(2);
const ledger = CostLedger.open(path, JSON.parse(policyJson) as GuardPolicy);
let ok = 0;
let refused = 0;
for (let i = 0; i < Number(attemptsRaw); i++) {
  try {
    const id = ledger.reserve({ stage: 'S1', model: 'gpt-6-luna', kind: 'other', inputTokens: 900, outputTokens: 100 });
    ok++;
    if (i % 2 === 0) ledger.settleWorstCase(id);
  } catch (error) {
    if (error instanceof BudgetRefusedError) refused++;
    else throw error;
  }
}
ledger.close();
process.stdout.write(JSON.stringify({ ok, refused }));
