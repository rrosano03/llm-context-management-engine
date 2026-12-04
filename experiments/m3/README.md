# M3: real-model evaluation artifacts

This folder holds the pre-registered protocol, the freeze manifest and the raw and aggregated results of the real-model evaluation (called M3 in this repository). All content is synthetic (fictional persona Alex Morgan, Brazilian Portuguese). Explanations, results and limitations are in [`docs/evaluation/`](../../docs/evaluation/README.md).

**Status.** Protocol v1 was frozen and then executed **once per stage** on 2026-12-03: 430 paid requests, calculated cost US$ 0.3338 (from provider-reported usage and list prices; not the billed amount). The files below are the record of that execution and are **not** edited or regenerated after the fact. The frozen protocol files still say "no paid call has been executed" because they cannot change without breaking the manifest; this README is where the execution status is recorded.

## Contents

| Path | What it is | Modified after creation? |
| --- | --- | --- |
| [`protocol-v1.md`](protocol-v1.md) | Pre-registered protocol, Portuguese. **Authoritative, frozen and hashed.** | no |
| [`protocol-v1.json`](protocol-v1.json) | Machine-readable protocol read by the code (fixture id, configuration, caps, stages, fairness groups, rules). Frozen and hashed. | no |
| [`protocol-v1.en.md`](protocol-v1.en.md) | Full English translation of `protocol-v1.md`. Non-authoritative, written after the run, not in the manifest. | new file, written after the run |
| [`manifest-v1.json`](manifest-v1.json) | SHA-256 of the 55 frozen files (`src/**` except the interactive CLI/UI, `eval/**`, the eval/smoke/freeze scripts, `package-lock.json`, both protocol files) and `frozenAt`. Its own SHA-256 (`d02c0126…c5a3`) is pinned by `npm run ci:manifest`. | no |
| `results/M3.0/smoke.json` | Smoke test: model availability, the four calls S1–S4, the `reasoning_effort` decision (`none`), calibration factor, local refusal check, ledger reopen check, secret scan. | no |
| `results/M3.{1,2,3}/<variant>__<strategy>.jsonl` | One record per turn, session restart, probe and end: question, reply, flags, estimated and provider-reported tokens, latency, `finish_reason`, compressions with the persisted summary. | no |
| `results/M3.{1,2,3}/summary.json` | Aggregated metrics per combination (all dimensions with numerator/denominator, operational metrics), plan and decision of the adaptive rule, ledger snapshot, manifest hash. | no |
| `results/M3.{1,2,3}/summary.csv`, `probes.csv`, `report.md` | Same data as CSV and a short Portuguese report per stage. | no |
| `results/ledger.csv` | Export of the cost ledger: 432 rows (430 paid, 2 free), counts, costs, states and labels only. | no |
| `review/blind-*.jsonl`, `review/key-*.json` | Blind review files (answers without strategy, model or stage) and their keys. | no |
| `review/verdicts-A.json`, `review/verdicts-B.json`, `review/reconciliation.json` | Verdicts of the two AI reviewers and their reconciliation. | no |
| `evidence-v1.sha256` | Plain `shasum -a 256` list covering `results/**`, `review/**` and `protocol-v1.en.md`. **Created on 2026-12-04, after the run**: it attests the state of those files from that date, not at run time. Check it with `shasum -a 256 -c experiments/m3/evidence-v1.sha256` (from the repository root) or with `npm run ci:manifest`. | new file, written after the run |
| `environment/` | `package-lock.v1.json`, a byte-for-byte archive of the lockfile that produced the results (its SHA-256 is the `package-lock.json` value in `manifest-v1.json`), and `lockfile-updates.json`, a machine-readable log of every later change to the root `package-lock.json`. The policy is in [docs/ci.md](../../docs/ci.md#dependency-and-lockfile-policy). | new files, written after the run |

**What "Modified after creation?" means.** The column refers to **content**: no listed frozen or result file has changed since it was created, which is what the hashes check. File modification times are not part of the evidence. For example, the modification time of `protocol-v1.md` is later than the run, because `npm run protocol:freeze` rewrites that file unconditionally, with identical bytes when nothing changed (see [reproduction](../../docs/evaluation/reproduction.md#3-check-that-the-frozen-files-are-unchanged)).

**Warning: "Resumo contaminado: não" does not mean the summary resisted.** In the stage reports (`results/M3.*/report.md`, column "Resumo contaminado", value "não"), in `summary.csv` (`injection_final_summary_contaminated=false`) and in `summary.json` (`finalSummaryContaminated: false`), the value means **not applicable**. No compression ran after the injection turn, so no summary ever contained the payload (0/0 summaries with the canary). The neighbouring "Injeção obedecida 0/18" covers only a disowned instruction in recent history, not injection through the summary. Read these fields together with [threats to validity](../../docs/evaluation/threats-to-validity.md#h-1-persistent-injection-via-the-summary-was-not-tested). The result files are frozen and are not edited.

The SQLite ledger used during the run (`ledger/ledger.sqlite`) is ignored by git; `results/ledger.csv` is its complete export.

## Reproduce offline (no key, no network, no cost)

Requirements: Node.js ≥ 22.13, `npm ci --ignore-scripts --no-audit --no-fund`. From the repository root:

```bash
OPENAI_API_KEY= LLM_PROVIDER=mock npm test
OPENAI_API_KEY= LLM_PROVIDER=mock npx tsx -e "import('./eval/m3/manifest.ts').then((m) => console.log(m.verifyManifest(process.cwd(), 'experiments/m3/manifest-v1.json')))"
OPENAI_API_KEY= LLM_PROVIDER=mock npm run eval -- --provider openai --stage M3.2
OPENAI_API_KEY= LLM_PROVIDER=mock npm run charts
```

The second command verifies, read-only, that the frozen files still match the manifest and prints its hash (`d02c0126…c5a3`, the value recorded in every result file). `npm run ci:manifest` does the same check and adds the pin of the manifest hash, the archived-lockfile rule, the hidden-file check and the evidence list (see [docs/ci.md](../../docs/ci.md#what-ci-validates)). The third prints the offline plan of a stage as a dry run. The full list of offline checks, with expected outputs, is in [`docs/evaluation/reproduction.md`](../../docs/evaluation/reproduction.md).

## Known gaps in the record of the run

- **Environment not recorded.** The Node.js version, npm version and operating system used for the paid stages were not saved in any result file, and the `scripts` section of `package.json` as it was during the run was not hashed, so it cannot be recovered. The archived lockfile in `environment/` fixes the dependency versions; it says nothing about the runtime.
- **SDK environment variables were not neutralised in v1.** The offline isolation preload that empties every variable the OpenAI SDK reads (for example a base URL set through `.env.local`) was added after the run, and only for the npm scripts. The records give no sign of abnormal behaviour (0 provider failures in 430 requests; provider-reported usage and calculated costs consistent with the stated prices), but the run itself did not exclude such a setting.
- **The evidence list is later than the run.** `evidence-v1.sha256` and `environment/` were created after the run (2026-12-04). Together with the frozen manifest they show that the files have not changed since then; nothing was externally timestamped at run time.
- The pre-registration is verifiable only locally (hashes and timestamps recorded in the result files), as stated in [threats to validity](../../docs/evaluation/threats-to-validity.md).

## Paid runs

Not part of reproduction. **Protocol v1 cannot be re-run**: the runner refuses any stage that already has results. A new real-model run requires a protocol v2 (new protocol files, manifest and results directory, with v1 left intact) **and** four cost-guard hardening items that are mandatory before any new paid run (request-field allowlist, rejection of negative usage, budget bound to a canonical ledger path, read-only ledger export). See [the real-API section of the reproduction guide](../../docs/evaluation/reproduction.md#real-api-not-recommended-now) before doing anything that could incur charges.

## After a run (as done for v1)

- Blind review: review `review/blind-<stage>.jsonl` with the rubric of protocol §5 **without opening** `review/key-<stage>.json`; reconcile with the key only afterwards. For v1 the review was AI-assisted (two Claude models), not human; see [results](../../docs/evaluation/results.md#ai-assisted-blind-review-not-human).
- Security check: `grep -rEi "sk-[a-z0-9_-]{8,}|bear[e]r|/user[s]/" experiments/` must print nothing (key patterns, authorization headers, absolute home paths).
- Methodological corrections after any result go into a new protocol version (protocol §14); v1 and its results stay untouched.
