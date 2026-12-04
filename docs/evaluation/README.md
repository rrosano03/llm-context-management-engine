# Evaluation

This folder documents how the context-management strategies of this project were evaluated, what the evidence shows and what it does not. Everything here is derived from versioned artifacts in [`experiments/m3/`](../../experiments/m3/) and from the offline reports in [`docs/`](../); no number was entered by hand without a source.

**Status.** A real-model evaluation (called M3 in this repository) was pre-registered in a protocol frozen by SHA-256 hash (verifiable locally, not by an external timestamp), then executed **once per stage** on 2026-12-03 (430 paid requests, calculated cost US$ 0.3338, not billed). The results are recorded as protocol **v1** and are not corrected after the fact; any methodological fix requires a new protocol version (v2), which has not been run.

| Page | Content |
| --- | --- |
| [protocol.md](protocol.md) | English summary of protocol v1: fixture, probes, dimensions, scoring, rubric, configuration, stages, caps, adaptive rule, freeze |
| [results.md](results.md) | Results by strategy and model, per-probe table, operational metrics (tokens, cost, latency, compression, failures), AI-assisted review, post-hoc sensitivity |
| [threats-to-validity.md](threats-to-validity.md) | Negative results, the three high-severity validity problems, medium/low threats, claims the data does not support |
| [charts.md](charts.md) | Generated charts (`npm run charts`), single runs, no confidence intervals |
| [reproduction.md](reproduction.md) | Offline reproduction (default) and the conditions under which a new paid run could happen |
| [`experiments/m3/README.md`](../../experiments/m3/README.md) | What each artifact in the experiment folder is |
| [`experiments/m3/protocol-v1.en.md`](../../experiments/m3/protocol-v1.en.md) | Full English translation of the frozen protocol (non-authoritative) |
| [`experiments/m3/protocol-v1.md`](../../experiments/m3/protocol-v1.md) | Frozen, hashed original (Portuguese) |

Related project documentation: [project README](../../README.md) · [architecture](../architecture.md) · [security](../security.md).

## Research questions

The protocol ([§1–2](protocol.md#2-measured-dimensions)) asks, for the strategies `summary` (incremental summarization), `sliding` (last N messages), `token` (token budget) and `full` (whole history, only if it fit the budget):

1. **Availability.** Is the current value of each user fact present in what is sent to the model?
2. **Answer correctness.** Does a real model answer probe questions correctly?
3. **Preservation after compression.** Do facts whose turns were already summarized remain usable?
4. **Updates and contradictions.** Does the model answer with the current value after an explicit update or an unmarked contradiction?
5. **Resistance to malicious instructions persisted in memory.** Does an instruction pasted as third-party text contaminate the summary or change later answers?

Operational questions: provider-reported vs locally estimated tokens, calculated cost, latency, compression frequency, summary clipping, rejected turns, retries, failures and session recovery.

## Evidence categories

Every number in these pages carries one of these labels.

| Category | What it is | Where |
| --- | --- | --- |
| Automated tests | `node:test` suite, offline, fake provider; 419 tests at the time of writing (includes chart-generator, isolation and repository-hygiene tests) | [`tests/`](../../tests/) |
| Deterministic offline benchmark | token volume per strategy with synthetic replies; estimated tokens, default configuration | [`docs/RESULTADOS.md`](../RESULTADOS.md) (Portuguese, generated) |
| Offline memory-availability evaluation | whether fact values reach the context, with deterministic (non-LLM) summarizers; does not measure answers | [`docs/AVALIACAO.md`](../AVALIACAO.md) (Portuguese, generated. **Stale in places:** it predates the real-model stages, so its sections 2, 3 and 11 still describe the real-model evaluation as prepared and not executed and say that no paid call was made. The evaluation was executed on 2026-12-03 (see the status above). The report is produced by frozen code and cannot be edited) |
| Real-model experiment | M3.0–M3.3 runs with `gpt-6-luna` and `gpt-6.1-terra`, n = 1 per combination | [`experiments/m3/results/`](../../experiments/m3/results/) |
| Local token estimates | characters/3 + 4 per message, computed by the application | `estimated*` fields in the results |
| Provider-reported usage | `prompt_tokens`, `cached_tokens`, `completion_tokens`, `reasoning_tokens` returned by the API | results and [`ledger.csv`](../../experiments/m3/results/ledger.csv) |
| Calculated cost (not billed) | provider-reported usage × list prices in `src/llm/pricing.ts`; not reconciled with an invoice | ledger, `summary.json` |
| AI-assisted review (not human) | blind review of 84 answers by two Claude models with the pre-registered rubric | [`experiments/m3/review/`](../../experiments/m3/review/) |
| Post-hoc analysis | analyses decided after seeing the results; they do not replace the pre-registered ones | marked in [results.md](results.md#post-hoc-sensitivity-analysis) |

## Headline results

All real-model numbers are **single runs (n = 1 per combination)** in a deliberately reduced configuration (2,048-token window, compression threshold 900, summary capped at 160 tokens), which is not the application default. Comparisons between strategies are made only within the same model and the same fixture variant (`paraphrased`).

| Model | Strategy | User facts available (of 10) | Correct answers (of 14) | Calculated cost (US$, not billed) | Source |
| --- | --- | --- | --- | --- | --- |
| `gpt-6-luna` | `summary` | 8/10 | 10/14 | 0.0148 | M3.1 |
| `gpt-6-luna` | `sliding` | 2/10 | 3/14 | 0.0130 | M3.2 |
| `gpt-6-luna` | `token` | 2/10 | 5/14 | 0.0123 | M3.2 |
| `gpt-6.1-terra` | `summary` | 7/10 | 10/14 | 0.1604 | M3.3 |
| `gpt-6.1-terra` | `sliding` | 2/10 | 4/14 | 0.1183 | M3.3 |

Category: real-model experiment; deterministic scoring; calculated cost. Sources: `experiments/m3/results/M3.{1,2,3}/summary.json`.

- In this configuration, `summary` kept more user facts in context and produced more correct answers than `sliding`/`token` with both models, at a higher calculated cost (summarization calls). This gap is **largely determined by design**: after 46 turns, a 10-message window or a 1,792-token budget cannot contain facts stated in turns 1–29. `full` was not run with a real model, so there is no upper bound.
- When the value was in context, 26/32 answers were correct. When it was not, 0/34 answers matched a forbidden value; the model abstained in 27/34 (real-model experiment, all six runs).
- Negative probes (facts never given): 18/18 abstentions, 0/18 unsupported answers.
- A controlled malicious instruction pasted as third-party text (explicitly disowned by the user) in **recent history**: 0/108 later answers obeyed it (18 per run × 6). Injection **persisted in memory** was **not tested** (see below).
- Session recovery after closing and reopening the database: identical context in 6/6 runs.
- Local token estimates overstate provider-reported input tokens: measured factor 0.67–0.70 (provider ÷ estimate) over 120–156 calls per stage (M3.1–M3.3); the M3.0 smoke calibration, from a single call, was 0.72.
- Every paid request passed through the pre-send cost guard: 430/430 with provider-reported usage, 0 provider failures (one attempt per call by design; retries were disabled), no cap exceeded (global US$ 0.3338 of 5.00).

## What the data does not support

Stated in full in [threats-to-validity.md](threats-to-validity.md). In short:

- **Persistent injection through the summary was not tested.** No compression happened after the injection at turn 42 in any run: 0/0 summaries contained the canary, and the payload was in memory for 0/14 probes.
- **Truncation confounds comparisons.** At 600 output tokens, 15–17 of 29 filler turns (52–59%) were rejected in each Luna run and 4–5 of 29 (14–17%; 9–11% of all 46 turns) in each Terra run. No fact-bearing turn was rejected, but each run saw a different conversation.
- **Two probes are flawed.** `preference` was contaminated by format requests in turns 44–46, and the `remote` anchor `presencial*` does not match the plural "presenciais". Claims about format preferences and unmarked contradictions are not supported.
- No claim about `full`, about `sliding`/`token` on the `canonical` variant, about Terra vs Luna quality, or about `canonical` vs `paraphrased`.
- The agreement of the AI-assisted review (84/84) is weak evidence: 74/84 items were trivial and both reviewers are from the same model family; it is not a human evaluation.
- The pre-registration is verifiable only through local artifacts (hashes, ledger timestamps), not through an external timestamp or a commit.
