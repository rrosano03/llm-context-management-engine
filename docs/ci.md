# Continuous integration

The workflow in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) checks that the project builds, passes its tests, regenerates its committed documents byte for byte, keeps the frozen M3 experiment (the real-model evaluation) intact and stays free of obvious repository hygiene problems. It never calls a paid API.

## What CI validates

| Job | Node | What it runs | Network |
| --- | --- | --- | --- |
| `test` | 22.x and 24.x | `npm run typecheck`, `npm test`, `npm run coverage` | no |
| `reproducibility` | 24.x | `npm run ci:generated`, then `npm run ci:manifest` | no |
| `hygiene` | 24.x | `npm run ci:hygiene` | no |
| `audit` | 24.x | `npm audit --audit-level=high` | yes (npm registry) |

The "Network" column refers to project code. The runner itself always uses the network around it: `actions/checkout` fetches the repository from GitHub, `actions/setup-node` downloads the Node.js version, and every job except `audit` runs `npm ci --ignore-scripts --no-audit --no-fund`, which downloads the locked dependencies from the npm registry (`--no-audit` and `--no-fund` stop npm from making its extra audit and funding requests). Those three steps run before any project code. `npm audit` queries the registry as well. The tests, benchmarks and generators run with network access blocked by the isolation preload (see below).

What each check means:

- **Typecheck and tests.** `tsc --noEmit` and the `node:test` suite (SQLite through `node:sqlite`, mock provider only). `npm run coverage` runs the same suite with Node's built-in coverage, test files excluded.
- **Generated artifacts.** `scripts/ci/check-generated.sh` runs `npm run benchmark`, `eval`, `demo` and `charts`, then fails if `git diff` shows a change under `docs/` or if an untracked, non-ignored file appeared. It lists the files that changed. The demo writes `data/demo.db`, which is git-ignored and not compared. `.gitattributes` sets `* text=auto eol=lf`, because the manifest and the generated-documents checks compare raw bytes and must not be affected by line-ending conversion.
- **Frozen manifest.** `scripts/ci/verify-manifest.ts` is read-only and exits 1 on any failure. It runs these checks:
  - It recomputes the SHA-256 of every file listed by `eval/m3/manifest.ts` (`src/` except the CLI and UI, `eval/`, three scripts, `package-lock.json` and the protocol files) and compares it with `experiments/m3/manifest-v1.json`. On a mismatch it prints each changed, added or removed file with its frozen and current hashes. A deliberate change to a frozen file needs a new protocol version, not an edited manifest. The `package-lock.json` entry is checked against its archived v1 copy, not against the live root file (see [the lockfile policy](#dependency-and-lockfile-policy)).
  - It pins the SHA-256 of `manifest-v1.json` itself (`d02c0126b0f4d6af1be800730f82673d54f55889160bb11d0006dff1a595c5a3`) and checks that it equals the `manifestSha256` recorded in the M3 results. Without the pin, the frozen files and the manifest could be edited together and the comparison would still pass.
  - It fails on hidden (dot) files under `eval/` and `src/`, which the frozen manifest code skips.
  - It verifies `experiments/m3/evidence-v1.sha256`, a plain `shasum -a 256` list covering `experiments/m3/results/**`, `experiments/m3/review/**` and `experiments/m3/protocol-v1.en.md`. The list was created on 2026-12-04, **after** the run, so it attests the state of those files from that date and not at run time. The check also fails on a file under `results/` or `review/` that is not listed. It can also be checked without any project code: `shasum -a 256 -c experiments/m3/evidence-v1.sha256` from the repository root.
  - It applies the lockfile rule (rule 4 of the policy below).

  What this does not cover: the manifest (frozen code) skips dot-files under `eval/` and `src/` (now caught by the hidden-file check), skips `src/cli.ts` and `src/ui/`, and does not cover `package.json`, `tsconfig.json`, root dot-files, `.github/`, the scripts other than the three listed, the tests or the documents (the generated ones are compared by `ci:generated`). The checker itself is not hashed either. The checks detect accidental and unannounced changes to the frozen record. They do not protect against a person who can edit the repository and the checker together. They also do not prove the state at the time of the run (the repository has no commit from that date; the evidence is local hashes and timestamps, see M-1 in [the threats page](evaluation/threats-to-validity.md)), and they do not prove that the frozen code is correct.
- **Hygiene.** `scripts/ci/check-hygiene.ts` scans the files that would be versioned (`git ls-files --cached --others --exclude-standard`) and reports each finding by rule, file and position without printing the matched text. It checks:
  - relative links and anchors in the Markdown documents;
  - dangerous invisible Unicode (format and control characters) in file contents and file names;
  - forbidden files: environment files other than `.env.example`, databases, logs, keys, local data and tool folders, images and screenshots, other binary files, and symbolic links;
  - secret patterns (API-key shapes, cloud and GitHub tokens, private key blocks, bearer tokens), with a short list of exact, per-file exceptions for obviously fake test keys;
  - local absolute paths (macOS, Linux and Windows home directories);
  - author identity: the name and e-mail address from the local git configuration, when one is set. This check is inactive in CI, where the runner has no git identity; the local run (see the pre-push hook below) is the one that matters;
  - files larger than 1 MB.
- **Audit.** `npm audit` reports known advisories for the locked dependencies.

## Running each check locally

From the project root, after `npm ci --ignore-scripts --no-audit --no-fund`:

```sh
npm run typecheck
npm test
npm run coverage
npm run ci:generated   # needs a git work tree; rewrites docs/ and data/ while it runs
npm run ci:manifest
npm run ci:hygiene
npm audit --audit-level=high   # needs the network
```

`npm run ci:generated` regenerates the documents in place. If it reports a difference, review it with `git diff -- docs/` and commit the new files, or revert them with `git checkout -- docs/`. It also fails when the work tree already has untracked files that are not git-ignored, so run it on a clean tree.

Without a git history (for example before the first commit), `ci:generated` exits with status 2 because there is nothing to compare against. Commit once, or run it in a scratch clone.

## Supported Node versions

`package.json` declares `engines.node >= 22.13`. CI covers Node 22.x and 24.x, two LTS lines; newer Node lines are not tested; the reproducibility, hygiene and audit jobs use 24.x only. The matrix uses floating `x` versions, so a new minor release can change results without any change in the repository.

Node 22.23.5 and Node 24.22.1 were both run locally on macOS (arm64): `npm ci --ignore-scripts`, type check, tests, coverage, the CLI with the mock provider, regeneration of the offline benchmark, evaluation, demo and charts (byte-identical), the hygiene check and the manifest check. On GitHub Actions (Ubuntu 24.04), the [first run](https://github.com/rrosano03/llm-context-management-engine/actions/runs/47351887140) passed every job: `test` on Node 22.23.5 and 24.22.3 (419 tests each; coverage 91.54% and 91.58% of lines), `reproducibility` (byte-identical `docs/` and the manifest check), `hygiene` and `audit` (0 vulnerabilities at the time).

## Install requirements

- `npm ci --ignore-scripts --no-audit --no-fund`: installs exactly what `package-lock.json` locks and runs no lifecycle scripts. `tsx` and its `esbuild` binary work without them (their binaries come from platform-specific optional packages, not from a postinstall step).
- No other tools, no global packages, no extra system dependencies.
- The Node package cache is disabled (`package-manager-cache: false`) so a cache cannot change what runs.

## Network and credential isolation

- No secrets are referenced anywhere in the workflow. Workflow-level `LLM_PROVIDER: mock`; the provider key is never set.
- `permissions: contents: read` at the top level, and no job asks for more. Checkout uses `persist-credentials: false`.
- Triggers are `pull_request`, `push` to `main` and `workflow_dispatch`. `pull_request_target` is never used, so code from a fork never runs with repository secrets.
- `npm test`, `coverage`, `benchmark`, `demo`, `eval`, `charts` and `smoke` run through the offline preload `scripts/support/offline-env.ts`, which forces the mock provider, empties `OPENAI_API_KEY` and the other configuration variables, and blocks network access. `start`, `typecheck`, `protocol:freeze` and the `ci:*` scripts do not load it; none of them calls the API. `check-generated.sh` additionally exports `LLM_PROVIDER=mock` and an empty `OPENAI_API_KEY` itself.
- No paid or experimental script (`smoke`, `protocol:freeze`, `eval` with paid flags) is run by CI.
- The two actions are pinned by full commit SHA (`actions/checkout` v7.0.1, `actions/setup-node` v7.1.0); no other third-party actions are used.
- Concurrent runs for the same ref are cancelled only for pull requests (`cancel-in-progress` is true only for `pull_request` events), so a push to `main` always completes.

## Steps that need the network

- `actions/checkout` (GitHub) and `actions/setup-node` (downloads Node.js) in every job.
- `npm ci --ignore-scripts --no-audit --no-fund` in every job except `audit` (npm registry).
- `npm audit --audit-level=high` in the `audit` job. It is deliberately a separate job and is not part of the offline guarantees: its result can turn red without any change in this repository when a new advisory is published.

## Dependency and lockfile policy

Four files play different roles:

| File | Role | May change? |
| --- | --- | --- |
| `experiments/m3/manifest-v1.json` | Frozen record of the 55 files of protocol v1, including a hash for `package-lock.json` | Never |
| `experiments/m3/environment/package-lock.v1.json` | Byte-for-byte archive of the lockfile that produced the M3 results. Its SHA-256 (`c6576ae74983def9551994ebb6e2c38ea1eb7fc2ceb57f4b56e1f6bb95691be9`) is the value recorded for `package-lock.json` in the v1 manifest | Never |
| `experiments/m3/environment/lockfile-updates.json` | Machine-readable log of every change to the root lockfile: `{ v1LockSha256, updates: [{ date, reason, packages: [{ name, from, to }], auditBefore, auditAfter, lockSha256Before, lockSha256After }] }` | Append only |
| `package-lock.json` (repository root) | The live lockfile used by CI, development and any future protocol | Yes, under the rules below |

Rules:

1. **What v1 freezes about dependencies is the archived lockfile.** `npm run ci:manifest` always checks the archive against the `package-lock.json` entry of the v1 manifest, and checks the other 54 frozen files against the working tree. The live root lockfile is verified through rule 4.
2. **Security fixes and routine updates do not need a new protocol version.** Protocol v1 cannot be re-run (the runner refuses stages that already have results), so a different dependency tree cannot change its recorded results. An update changes only `package-lock.json` (and the ranges in `package.json` when needed), in a dedicated pull request. It must never touch frozen source files, the protocol files, `manifest-v1.json` or the archive. A new protocol version is needed to change a frozen file or to start a new paid run, and it then records the then-current lockfile hash in its own manifest.
3. **Every lockfile change is logged and tested.** The pull request must pass `npm run typecheck`, `npm test`, `npm run ci:generated` (the regenerated offline documents must stay byte-identical; a difference means the update changes behaviour and needs a human decision before merging), `npm run ci:manifest` and `npm run ci:hygiene`, and must add an entry to `lockfile-updates.json` with the date, the reason (advisory id or maintenance), the changed packages (old and new versions), the `npm audit` summary before and after, and the SHA-256 of the lockfile before and after.
4. **No unlogged lockfile state.** `ci:manifest` accepts the live `package-lock.json` only if its SHA-256 is the v1 hash or the `lockSha256After` of the last logged update, and only if the before/after hashes of the log form a consistent chain starting at the v1 hash. Anything else fails with "unlogged lockfile change".
5. **Reproducing the dependency tree of the M3 results.** In a scratch clone (never in the working copy you develop in), copy `experiments/m3/environment/package-lock.v1.json` over `package-lock.json` and run `npm ci --ignore-scripts --no-audit --no-fund`. This restores the dependency versions of the run. It does not restore the runtime: the Node.js and npm versions and the operating system of the paid run were not recorded. Never run `npm install`, `npm update` or `npm audit fix` in that clone.
6. **Audit.** `npm audit --audit-level=high` remains an informational job. A red audit is resolved by a dependency pull request under rules 2 to 4, never by editing the manifest and not by a new protocol version. `npm audit fix --force`, `overrides` and enabling lifecycle scripts need explicit review; `--ignore-scripts` stays on everywhere.
7. **Dependabot, if enabled.** Security updates are welcome. Version updates, if enabled, should be infrequent and grouped. Their pull requests follow the same rules, and none is merged on a red `ci:generated`.

## CLI test reliability

Some tests start the CLI as a child process. During development, one such test timed out once (60 s, empty output) while the machine was under load. A later investigation could not reproduce it: about 200 stressed runs (idle runs, runs under artificial CPU and I/O load, randomized test order) found no hang, and an independent review repeated the experiment (25 of 25 runs of the CLI test file when idle, plus loaded runs and randomized order) with the same result. The cause is unknown; it may be environmental (machine load or sleep) and it has not been ruled out.

What was added to prevent or diagnose it:

- each child process runs in its own process group, and the whole group is killed on timeout, on test exit and on termination signals;
- explicit deadlines, with a diagnosis on failure (phase, process table, tails of the output);
- per-test timeouts, so a hang fails one test instead of stalling the run;
- `TMPDIR` is passed to the child, so `tsx` keeps its cache in the same temporary directory as the parent. A fallback that could have put that cache inside the repository when `TMPDIR` is unset was fixed.

If a timeout happens again, re-run the test and keep the diagnosis printed by the failure.

**Outside a git clone.** The hygiene check of the real repository needs a git work tree. In a copy without `.git` (for example GitHub's "Download ZIP"), `npm test` still passes: the test asserts that the checker reports its explicit "not a git work tree" error instead of scanning. `npm run ci:generated` and `npm run ci:hygiene` need a git work tree as well.

## Running scripts directly bypasses the isolation

`npx tsx scripts/<x>.ts` (or `tsx scripts/<x>.ts`) does not load the isolation preload, so a key configured in `.env.local` becomes visible to the application configuration. What happens next depends on the script:

- `scripts/eval.ts` and `scripts/smoke.ts` still refuse a paid run: they verify the frozen manifest and refuse any stage that already has results, and results exist for every v1 stage. They do not need a key to print their dry-run plans.
- The paid mode of the demo (`scripts/demo.ts --openai`) is refused unconditionally, with exit code 2, after the argument check. Protocol v1 is closed; a new paid run requires protocol v2 and the four cost-guard hardening items.
- The offline generators (`benchmark`, `eval` without paid flags, `demo` without `--openai`, `charts`) do not use a key.
- The interactive CLI is different: `npm start` (which does not load the preload either) with a configured key and `LLM_PROVIDER=openai` (or `auto`) makes real, paid calls **by design**, streaming and with retries, and **without** the evaluation cost guard. See the cost warning in the [README](../README.md#8-quick-start).

To blank the key for an ad-hoc command, set it to empty: `OPENAI_API_KEY= LLM_PROVIDER=mock <command>`. Do not use `env -u OPENAI_API_KEY`: an unset variable is filled in from `.env.local`, an empty one is not.

## Local pre-push hook

A pre-push hook is provided at `scripts/hooks/pre-push`. It runs `npm run ci:hygiene` and `npm run ci:manifest`, and blocks the push when either fails. It is not installed automatically; installing it is optional. To enable it in a clone: `git config core.hooksPath scripts/hooks`.

## Known limitations

- **Workflow lint.** The workflow was checked with `actionlint` 1.7.12 (release binary, checksum and provenance attestation verified), which reported 0 findings; its shellcheck integration was not available, so the shell snippets in `run:` steps were not shellchecked. The workflow was also parsed as YAML and reviewed, and its commands were run by hand on a scratch copy. No branch protection or required status check is configured, so a red run does not block a merge by itself.
- **One green run is one sample.** The Ubuntu jobs have passed, but timing-dependent child-process tests could still fail occasionally on a slower or busier runner (see [CLI test reliability](#cli-test-reliability)).
- **The manifest checks have limits.** They detect unannounced changes to the frozen record and to the evidence files; they do not cover everything (see the frozen-manifest description above), do not protect against someone who can edit the repository and the checker together, do not prove the state at the time of the run, and do not prove that the frozen code is correct.
- The identity check of `ci:hygiene` is inactive in CI (no git identity on the runner).
- Byte-for-byte reproducibility of `docs/` was verified on macOS with Node 22 and Node 24 and on Ubuntu 24.04 with Node 24 (the `reproducibility` job). Other platforms and Node versions are not checked.
- `npm audit` depends on the registry being reachable and can fail for reasons outside the code.
- The `hygiene` checks are heuristics (secret patterns, forbidden files); they do not replace review.
