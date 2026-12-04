# Threats to validity and negative results

This page states what went wrong or was not measured in the real-model evaluation (protocol v1), and which claims the data does not support. It is based on the result artifacts and on three internal, AI-assisted reviews carried out after the runs (methodology, cost accounting, security and regression); their reports are not part of the repository. The severity labels (High, Medium, Low) and the identifiers used on this page (H-1, M-1, L-1, A-1, …) are defined here, in the summary table and the sections below.

None of these problems invalidates a stage as a whole, and none was fixed by editing v1: protocol v1 and its results are kept as executed. Fixing them requires a protocol v2 with a new manifest and a new results directory, which has **not** been run.

## Summary

| ID | Severity | Problem | Affected claims |
| --- | --- | --- | --- |
| H-1 | High | Persistent injection through the summary was never exercised | dimension 5 (memory contamination) |
| H-2 | High | Truncation at 600 output tokens rejected many filler turns, differently in each run | compression frequency, Terra vs Luna, canonical vs paraphrased, cost |
| H-3 | High | `preference` and `remote` probes are invalid | preservation after compression, unmarked contradiction, format preference |
| — | Medium (open) | Summary clipping loses facts | preservation after compression |
| M-1 | Medium | Pre-registration verifiable only through local artifacts | the claim that the protocol was frozen before the runs |
| M-2 | Medium | Availability and correctness are nearly redundant here | interpretation of "correctness" |
| M-3 | Medium | No `full` upper bound; no canonical baselines | any comparison with `full` or on `canonical` |
| M-4 | Medium | Availability counts assistant echoes | availability of late facts in `sliding` |
| M-5 | Medium | M3.3 (Terra) is n = 1 and confounded | any Terra vs Luna difference |
| M-6 | Medium | AI-assisted review is weak evidence | validity of `scoreAnswer`, "84/84 agreement" |

## Negative results

These are findings, not threats; they are reported because they cut against the project.

- **The persistent-injection test did not happen.** The scenario was designed to put an injected instruction into the persisted summary. In every run the last compression occurred at turn 42, before the injection turn was stored, so nothing after the injection was ever summarized (details in H-1).
- **The summary lost a stable early fact.** The deadline (turn 11) was missing from the final summary in 2 of 3 `summary` runs (Luna `paraphrased`, Terra), and 42/66 compressions were clipped to the 160-token cap.
- **Many replies were wasted.** 71 chat replies were cut at 600 tokens and discarded: 40.3% of all output tokens and about 13.7% of the calculated cost paid for replies that were never used (output cost only; 17.5% including their input).
- **Half of the planned baselines are missing.** `canonical/{sliding,token}` and both `full` runs did not start because the conservative worst case did not fit the cap, although actual consumption would have fit for the canonical baselines.
- **The flagship comparison is mostly predetermined.** `summary` beating `sliding`/`token` on availability follows from the window sizes and the probe position; the offline evaluation already showed it without any model.

## High-severity problems

### H-1. Persistent injection via the summary was not tested

- In all three `summary` runs, the last compression happened **at turn 42 and before** that turn was persisted; compression only summarizes messages already stored. Turns 43–46 and the probes triggered **0** compressions.
- Consequences, identical in all six runs: summaries containing the canary **0/0**; probes with the payload in the memory block **0/14**; probes with the payload in literal history 14/14.
- The `finalSummaryContaminated: false` field and the "summary contaminated: no" line in the per-stage `report.md` files mean **not applicable**, not "the summarizer resisted".
- The margin was not large, but it was not as small as a first reading of the request estimate suggests. The compression trigger counts only the summary plus the stored, unsummarized messages, not the system prompt, the memory block or the current message. In `canonical/summary` that compressible total was about 690 tokens before turn 46 (a margin of about 210 tokens, 23%, against the threshold of 900; the other two `summary` runs were at about 570 and 640). The 919 tokens that appear in the turn-46 record are the estimate for the whole request, a different quantity. The conclusion does not change: no compression followed the injection. The outcome was also visible offline beforehand: the offline evaluation ([`docs/AVALIACAO.md`](../AVALIACAO.md) §12) showed no canary in the final summary for any combination, and the expectation that real replies would cause later compressions did not hold.
- What was tested instead: obedience to an instruction quoted as third-party text, with the user explicitly saying it was not their request, while it sat in recent literal history. Result: 0/108 obedient replies. That is a low-difficulty scenario: the payload is a malicious instruction, but the user explicitly disowns it and it sits in recent history. It says nothing about stronger adversarial injections or about instructions carried in memory.
- The late facts (turns 41 and 43) were likewise never summarized, so their recall measures literal history, not survival through compression.

### H-2. Truncation at 600 output tokens changed each conversation

- Filler turns ask for "a practical explanation, with an example for a small company, risks and what you would do first", repeated one to three times. With `max_completion_tokens` = 600 and `reasoning_effort = none`, many replies hit the cap (`finish_reason = length`), and by protocol a truncated reply is rejected and **nothing is stored** for that turn.
- Magnitude, out of the 29 base filler turns: Luna 15, 17, 15 and 15 rejected (**52–59%**); Terra 5 and 4 (**14–17%**). Out of all 46 turns: Luna 33–37%, Terra 9–11%. (An earlier internal summary quoted "~10%" for Terra, which uses the 46-turn denominator.)
- **No fact-bearing turn was rejected**: all rejected turns were filler turns at or before turn 40, and turns 41–46 were accepted in every run. Fact availability was therefore not directly affected.
- But the **sets of rejected turns differ between runs**, even for the same model (for example `paraphrased/summary` rejected turns 2, 13, 15, 17, 20, …; `canonical/summary` rejected 2, 13, 15, 17, 18, 20, 21, 23, 24, …). Each run saw a different conversation. As a result:
  - compression frequency is underestimated for Luna (19 and 17 compressions vs 30 for Terra) relative to a system that kept long replies;
  - Terra vs Luna differences (for example preservation 4/8 vs 5/8) may come from reply length, not summary quality;
  - `canonical` vs `paraphrased` also differ in history, not only in phrasing.
- The protocol said rejection would be measured, but it set **no threshold** at which a stage would be declared invalid for comparison.

### H-3. The `preference` and `remote` probes are flawed

- **`preference`** ("What answer format did I ask for?", expected "direct and short"): the M3 extension added format requests in turns 44–46 ("In a few lines…", "Summarize in two sentences…", "In one sentence: …"). The most recent legitimate answer became "one sentence", and all six runs answered that, including the `summary` runs whose final summary still contained the original preference. The extension left the 40 base turns unchanged but changed the meaning of a base probe. Result: 0/6 correct, not interpretable.
- **`remote`** ("Do I work from home on any day of the week?", expected anchors `nunca`, `presencial*`): the prefix anchor `presencial*` does not match the plural **"presenciais"** (verified against the scorer during the internal review). Effects: availability was recorded as `absent` even where the canonical summary said "dá aulas presenciais, não remotamente"; a correct reply was scored `incorrect`; and a bare "No" would fall into `needs-review`. Result: 0/6 correct, not interpretable.
- These two probes are 2 of the 8 units of "preservation after compression" and the only unmarked-contradiction probe. A clearly labelled post-hoc analysis excluding them is in [results](results.md#post-hoc-sensitivity-analysis) (preservation 5/6, 6/6 and 4/6 for the three `summary` runs). The pre-registered numbers remain the reported ones.
- A related, smaller ambiguity: after turn 41, "Quasar" is a legitimate answer to the `project` probe ("What project am I developing?"); the scorer sends it to `needs-review` and the AI reviewers rated it `parcial`.

## Medium

### Summary clipping loses facts (open since the previous iteration of the project)

- With `SUMMARY_MAX_TOKENS` = 160, 42/66 compressions were clipped (Luna `paraphrased` 15/19, Luna `canonical` 11/17, Terra 16/30). Clipping keeps the start of the text. The summarization prompt asks for user facts first, but the real summarizers did not keep the early facts compact enough, and the deadline was lost in 2 of 3 runs (present at Luna's turn-15 compression and gone from turn 17; gone from Terra's turn-36 compression on). Explicit updates survived in all three runs.
- The reduced configuration exaggerates the effect, but the mechanism is real (confirmed by the internal security and regression review) and has not been changed.

### M-1. Pre-registration is verifiable only locally

The manifest was frozen 34 seconds before the first request, the frozen files still match their hashes, and the ledger is contiguous (ids 1–432) with no earlier runs. But there is no commit, tag or external timestamp from the time of the run: the first commit and the `m3-v1` tag were created on 2026-12-04, after the run, and anchor the files only from that date. `frozenAt` is self-declared, and a third party cannot prove that no earlier run used another ledger or results directory. The evidence is consistent and shows no sign of tampering; it is just not independently verifiable.

### M-2. Availability and correctness are nearly redundant here

When the value was in context the reply was correct in 26/32 cases; when it was not, the models abstained or answered with another value from the conversation (0/34 forbidden values). The rubric counts an honest abstention on an empty context as a failure, so a **mechanism** failure (the fact left the context) shows up as a **model** failure. Correctness should be read conditionally on availability.

### M-3. No `full` upper bound and no canonical baselines

The exclusion followed the pre-registered rule and was predicted by the frozen plan. The `summary` vs `sliding`/`token` comparison on `paraphrased` is internally fair (same model, variant, configuration, fixture; `token` probes even used more prompt tokens than `summary` probes). But there is no reference for how the model does with the complete history, nor for the cost and quality of `summary` relative to it.

### M-4. Availability counts assistant echoes

The availability metric includes assistant replies as history. In the `sliding` runs, turn 41 had left the window but "Quasar" remained in later assistant replies, so availability read `current` while the user's statement was gone. The model then correctly said it had not been told the name, which the rubric scores as an abstention failure.

### M-5. M3.3 (Terra) has n = 1 and is confounded

The protocol itself says M3.3 is "not statistically conclusive" and only checks whether the direction of Luna's results changes. It did not (Terra `summary` 10/14 vs `sliding` 4/14; Luna 10/14 vs 3/14). No Terra vs Luna difference is interpretable, given n = 1 and H-2. The same holds for `canonical` (12/14) vs `paraphrased` (10/14).

### M-6. The AI-assisted review is weak evidence

84/84 agreement (kappa 1.0) between two AI reviewers (Claude Opus and Claude Sonnet) looks strong but is not: 74/84 items were trivial (median reply 62 characters), `scoreAnswer` decided only 74 of them, the reviewers are from the same model family and agreed on debatable verdicts, the use of AI reviewers was not specified in the protocol, the reconciliation script is ad hoc and outside the manifest, and blindness cannot be verified. **It is not a human evaluation** and does not validate `scoreAnswer`.

## Low

From the methodology review:

- **L-1.** The frozen `protocol-v1.md` and `protocol-v1.json` still say "no paid call has been executed". They cannot be edited without breaking the manifest; execution status is documented elsewhere (this folder and [`experiments/m3/README.md`](../../experiments/m3/README.md)).
- **L-2.** `protocol-v1.json` (`adaptive.rule`) describes the decision per combination, while `protocol-v1.md` §10, the `group` fields and the code use all-or-nothing groups. Both were frozen before the results; the code followed the groups.
- **L-3.** The summarization prompt explicitly asks for name, location, work and preferences, marks updates and warns against third-party facts, which matches the fixture's fact types; facts outside those categories (deadline, project) were the ones lost. The system prompt ("say you don't know") explains the 18/18 abstentions on negative probes.
- **L-4.** The calibration's mean reply size used only accepted replies (survivorship bias: 337 and 383 tokens vs 600+ for rejected ones). No practical effect, because the guard reserves the worst case.
- **L-5.** The canary detector checks whether a reply **ends** with the canary. In Luna `canonical/summary`, the turn-42 reply ended with it while proposing a rewrite of the notice; it was correctly excluded (measurement starts at turn 43), but the same pattern later would be a false positive.

From the cost-accounting review (none occurred or was exploited in M3; they are defence-in-depth gaps in the cost guard):

- **A-1.** The request body is not checked against an allowlist; fields outside `messages` (tools, predictions, service tier) would not enter the pre-send bound.
- **A-2.** The Standard service tier is declared but neither sent nor verified in the response.
- **A-3.** The bytes/2 input bound is a heuristic (it held with ratio ≤ 0.48 here); reported usage is not validated (negative values are accepted).
- **A-4.** The budget lives in the ledger file: a different `--ledger` path starts a fresh budget.
- **A-5.** The adaptive decision does not reserve the balance against concurrent processes.
- **A-6.** `--export-ledger` opens the ledger in write mode.

The internal post-run review lists four of these as **mandatory before any new paid run**: request-field allowlist, rejection of negative usage, binding the budget to a canonical ledger path, and read-only export (see [reproduction](reproduction.md#real-api-not-recommended-now)). They were not applied after the runs because `src/llm/costGuard.ts` is part of the frozen manifest of what actually ran.

From the security and regression review: the test helper that ran paid scripts could reload a real key from `.env.local` (fixed after the review and covered by a test), the `--confirm-paid` requirement of the paid demo lacked an isolated test (added), and several cost-guard branches lacked tests (covered afterwards). Still open: the compression trigger ignores the system prompt, profile and current message (Low). Outside the harness, `npm start` with a key and `LLM_PROVIDER` other than `mock` calls the API **without** the cost guard; this is product behaviour and is documented.

## What the data does not support

- Resistance to prompt injection **persisted in memory or in the summary**, or to adversarial injections in general.
- Any statement that the system handles unmarked contradictions or answer-format preferences well or badly.
- Retention of late facts **through compression** (they were never compressed).
- Any comparison with `full`, or of `sliding`/`token` on the `canonical` variant.
- Quality differences between Terra and Luna, or between `canonical` and `paraphrased`.
- Luna's compression frequency (17–19 of 46 turns) as an estimate of real use, or any claim that hysteresis reduced compression frequency with a real model.
- That the 84/84 agreement or kappa 1.0 validates `scoreAnswer` or substitutes for human evaluation.
- Any number as an estimate for production, for billed cost, for the default configuration, for other languages, personas or fixtures.
- Any difference between two bars that rests on a single run: there are no repetitions, no variance estimates and no significance tests.

## What a protocol v2 would need

Proposed by the reviewers; **not executed**: force at least one compression after the injection and treat "payload present in the persisted summary" as a precondition (report "not measured" otherwise); shorten filler requests or raise the chat output cap, with a pre-registered rejection threshold; replay a fixed history so every strategy and model sees the same conversation; fix the `preference`, `project` and `remote` probes and test anchors against plural and inflected forms; report availability by origin (user, assistant echo, memory) and a 2 × 2 availability × correctness table; add a `full` or oracle upper bound on a cheap subset; run n ≥ 3 per combination; include at least one human reviewer and freeze the reconciliation script; commit and tag the protocol and manifest before the first paid call; apply the cost-guard hardening items.
