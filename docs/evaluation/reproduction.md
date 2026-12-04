# Reproduction

**Offline reproduction is the default and the recommended path.** It needs no API key, makes no network calls and costs nothing. It re-runs the test suite, verifies that the frozen experiment files are unchanged, regenerates the deterministic offline reports and charts, shows the paid plan as a dry run, and recomputes the reported totals from the exported ledger.

What offline reproduction **cannot** do is produce new real-model answers: the results of the real-model evaluation (M3) are a record of one execution per stage. A new real-model run is possible only under a new protocol version and after the prerequisites listed in [the last section](#real-api-not-recommended-now).

## Offline reproduction

All commands are run from the repository root. Every `npm run`, `npm test` and `npx` command below is prefixed with `OPENAI_API_KEY= LLM_PROVIDER=mock`: it sets the key to an empty value (which counts as "not set" and is not filled in from `.env.local`) and forces the offline provider even if a local `.env.local` sets something else (the environment takes precedence over the file). Do not use `env -u OPENAI_API_KEY` for this: an unset variable is filled in from `.env.local`. The npm scripts that call the API-capable code already run under an isolation preload, so the prefix is a second layer. None of these commands creates a paid client or opens the cost ledger.

### 1. Install

Requirements: Node.js ≥ 22.13 (verified on Node 22 and Node 24, locally on macOS and in CI on Ubuntu 24.04), npm.

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

### 2. Run the tests and the type check

```bash
OPENAI_API_KEY= LLM_PROVIDER=mock npx tsc --noEmit
OPENAI_API_KEY= LLM_PROVIDER=mock npm test
```

Expected: the type check exits with code 0; the suite reports 419 tests, 0 failures, at the time of writing. Some CLI tests start the CLI as a child process with a 60-second timeout; under heavy machine load, or if the computer sleeps during the run, one of them can time out with empty output. Re-run the suite in that case; the investigation is summarised in [CLI test reliability](../ci.md#cli-test-reliability) (the test harness passes `TMPDIR` to the child process, so `tsx` keeps its cache in the same temporary directory as the parent). Tests of the paid path use a fake `fetch` and the host `fake.invalid`; the client factory refuses to build a real client inside the test runner. Category: automated tests.

### 3. Check that the frozen files are unchanged

```bash
OPENAI_API_KEY= LLM_PROVIDER=mock npx tsx -e "import('./eval/m3/manifest.ts').then((m) => console.log(m.verifyManifest(process.cwd(), 'experiments/m3/manifest-v1.json')))"
grep -h '"manifestSha256"' experiments/m3/results/M3.0/smoke.json experiments/m3/results/M3.*/summary.json
```

The first command recomputes the SHA-256 of the 55 frozen files, throws if any changed, appeared or disappeared, and otherwise prints the manifest hash. It is read-only. Expected output: `d02c0126b0f4d6af1be800730f82673d54f55889160bb11d0006dff1a595c5a3`, the same value recorded in all four result files listed by the second command.

That call compares the live `package-lock.json` with the v1 manifest, so it would fail after a logged dependency update. `npm run ci:manifest` is the check to use in general: it also verifies the archived v1 lockfile (`experiments/m3/environment/package-lock.v1.json`), pins the hash of the manifest, rejects hidden files under `eval/` and `src/` and verifies the evidence list `experiments/m3/evidence-v1.sha256` (created on 2026-12-04, after the run). See [the lockfile policy](../ci.md#dependency-and-lockfile-policy).

Do not use `npm run protocol:freeze` for this check: it rewrites the generated blocks of `experiments/m3/protocol-v1.md` (with identical content when nothing changed) before comparing.

### 4. Regenerate the offline reports

```bash
OPENAI_API_KEY= LLM_PROVIDER=mock npm run eval
OPENAI_API_KEY= LLM_PROVIDER=mock npm run benchmark
OPENAI_API_KEY= LLM_PROVIDER=mock npm run demo
```

These rewrite [`docs/AVALIACAO.md`](../AVALIACAO.md) (offline memory-availability evaluation), [`docs/RESULTADOS.md`](../RESULTADOS.md) (deterministic offline benchmark) and [`docs/DEMO.md`](../DEMO.md) (offline demonstration). The outputs contain no dates or session ids, so a clean checkout should show no difference after running them. These reports are in Portuguese and use deterministic, non-LLM summarizers; they measure whether information reaches the context and token volume, not model answers.

### 5. Show the paid plan without calling anything

```bash
OPENAI_API_KEY= LLM_PROVIDER=mock npm run eval -- --provider openai
OPENAI_API_KEY= LLM_PROVIDER=mock npm run eval -- --provider openai --stage M3.2
OPENAI_API_KEY= LLM_PROVIDER=mock npm run smoke
```

Without `--confirm-paid` these are dry runs: they print the offline plan (calls, estimated tokens, worst case in tokens and calculated USD, the adaptive-rule outcome under a conservative and an illustrative scenario) and end with "Dry-run: nenhuma chamada foi feita" ("no call was made"). The M3.2 plan shows why `canonical/{sliding,token}` and `full` were not expected to fit. `npm run smoke` only describes the M3.0 smoke test.

### 6. Recompute the totals from the exported ledger

```bash
node -e "const fs=require('fs');const [h,...rows]=fs.readFileSync('experiments/m3/results/ledger.csv','utf8').trim().split('\n');const k=h.split(',');const col=(r,n)=>r.split(',')[k.indexOf(n)];const paid=rows.filter((r)=>col(r,'status')==='settled');const sum=(n)=>paid.reduce((s,r)=>s+Number(col(r,n)||0),0);console.log('paid requests',paid.length,'| input',sum('prompt_tokens'),'| cached',sum('cached_prompt_tokens'),'| output',sum('completion_tokens'),'| reasoning',sum('reasoning_tokens'),'| calculated USD',sum('charged_usd').toFixed(8))"
```

Expected: `paid requests 430 | input 316586 | cached 16781 | output 105666 | reasoning 18 | calculated USD 0.33384371`. Category: provider-reported usage and calculated cost (not billed). The SQLite ledger itself is not versioned; `ledger.csv` is its full export (432 rows, counts and labels only).

### 7. Regenerate the charts

```bash
OPENAI_API_KEY= LLM_PROVIDER=mock npm run charts
shasum -a 256 docs/evaluation/charts.md
OPENAI_API_KEY= LLM_PROVIDER=mock npm run charts
shasum -a 256 docs/evaluation/charts.md
```

`scripts/m3Charts.ts` reads only `experiments/m3/results/*/summary.json` and writes [`charts.md`](charts.md) with no timestamp; the two hashes must be equal, and the file in the repository must not change. `tests/m3Charts.test.ts` checks determinism and that every bar equals the corresponding value in `summary.json`.

### 8. Scan the experiment folder for secrets and local paths

```bash
grep -rEi "sk-[a-z0-9_-]{8,}|bear[e]r|/user[s]/" experiments/
```

Expected: no output (exit code 1). The pattern covers API-key shapes, authorization headers and absolute home-directory paths. Result files were sanitized when written; the ledger never stores request bodies, headers or keys.

### What you can inspect directly

The per-turn and per-probe records (`experiments/m3/results/M3.x/<variant>__<strategy>.jsonl`), the per-stage `summary.json`, `summary.csv`, `probes.csv` and `report.md`, the smoke record `results/M3.0/smoke.json`, and the review files in `experiments/m3/review/`. [`experiments/m3/README.md`](../../experiments/m3/README.md) describes each of them.

## Real API (not recommended now)

> **Do not run paid commands as a way of reproducing these results.** Read this whole section first.
>
> 1. **Protocol v1 cannot be re-run.** The runner executes each stage once per protocol version and refuses any stage that already has results; all v1 stages have results. Re-running v1 (for example by moving result files or using another results directory) would break the pre-registration and is not a reproduction.
> 2. **Any new real-model run requires a protocol v2**: new `protocol-v2.md`/`.json`, new manifest, new results directory, documented changes, with v1 left intact. No v2 exists in this repository.
> 3. **Four cost-guard hardening items are mandatory prerequisites before any new paid run.** They were identified by the post-run reviews and were deliberately not applied to `src/llm/costGuard.ts`, because that file is part of the frozen manifest of what actually ran:
>    - an **allowlist of request-body fields** (only `model`, `messages`, `max_completion_tokens`, `reasoning_effort`, `n`; string `content`), so nothing outside `messages` can escape the pre-send bound;
>    - **rejecting negative or non-integer reported usage** and halting the ledger when it occurs;
>    - **binding the budget to one canonical ledger path**, so that a different `--ledger` path cannot start a fresh US$ 5 budget;
>    - a **read-only ledger export** (`--export-ledger` currently opens the ledger in write mode).
> 4. Every paid request is billed by the provider. The cost reported in this documentation is **calculated** from reported usage and list prices; the billed amount was not reconciled.

If, after a protocol v2 and the four items above exist, a new run is authorized by the author, the safeguards that applied to v1 remain the minimum:

- The key is read only through the application configuration from `.env.local` (permissions 600), never passed as an argument, printed or stored. Keep `LLM_PROVIDER=mock` in that file so the interactive CLI cannot call the API by accident.
- The frozen manifest must verify (section 3 above); paid commands refuse otherwise.
- The same ledger file must be used for every stage, or the cumulative caps do not hold across stages.
- Each stage is gated: the smoke test must have been approved, and the calibration of the previous stage must exist.
- Paid stages use no streaming, no retries, an explicit `max_completion_tokens` on every request and a labelled call type (`chat`, `summary`, `probe`); a guard refusal or a fatal error ends the stage as `INTERROMPIDO` with a non-zero exit code.

For the record only, these are the command shapes that executed protocol v1. **They will be refused now**: the v1 stages already have results, and the npm scripts `test`, `coverage`, `benchmark`, `eval`, `demo`, `charts` and `smoke` run under an offline isolation preload that empties the API key, so these npm commands cannot reach the API at all. (`start`, `typecheck`, `protocol:freeze` and the `ci:*` scripts do not load the preload; none of them calls the API, and `start` is the interactive CLI described below.) Running `npx tsx scripts/<x>.ts` directly bypasses the preload but is still refused for v1 (the stages already have results, and the manifest is verified); see [docs/ci.md](../ci.md#running-scripts-directly-bypasses-the-isolation). A future paid run (protocol v2) needs a deliberate invocation outside the npm scripts, and only after the prerequisites above are in place:

```text
# HISTORICAL RECORD (protocol v1, already executed) - not a reproduction step - incurs real charges
npm run smoke -- --confirm-paid --ledger experiments/m3/ledger/ledger.sqlite
npm run eval -- --provider openai --stage M3.1 --confirm-paid --ledger experiments/m3/ledger/ledger.sqlite
npm run eval -- --provider openai --stage M3.2 --confirm-paid --ledger experiments/m3/ledger/ledger.sqlite
npm run eval -- --provider openai --stage M3.3 --confirm-paid --ledger experiments/m3/ledger/ledger.sqlite
```

Other paid paths to be aware of:

- The demo's paid mode (`--openai`) is refused unconditionally (exit code 2) after the argument check, whatever the arguments and the key: protocol v1 is closed, and a new paid run requires protocol v2 with the four hardening items above. It was never part of the protocol.
- `npm start` (the interactive CLI) with a key and `LLM_PROVIDER` other than `mock` calls the API **without** the cost guard, with streaming and up to three attempts. This is the product's normal behaviour, not part of the evaluation harness.
