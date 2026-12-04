# Security

This is a local, single-user command-line chatbot built as an academic project. It is not production software. This document states what it protects, which mitigations exist and where they live in the code, and the limits of each one. A mitigation listed here reduces a risk; none of them is presented as a guarantee.

## 1. Scope and threat model

### Assets

| Asset | Where it lives |
|---|---|
| Conversation content (messages, profile, summaries) | local SQLite file, `DB_PATH` (default `./data/chatbot.db`) |
| OpenAI API key | `.env.local` or the process environment |
| Money (paid API usage) | provider account; for the evaluation, budgets recorded in the cost ledger |
| Integrity of the context sent to the model | built per turn by `src/context/` |
| The user's terminal | output of `src/cli.ts` |
| Integrity of the published evaluation | `experiments/m3/` (protocol, manifest, results, ledger export) |

### Actors

- **The local user**, who is trusted: they own the machine, the database and the key.
- **Untrusted text inside the conversation**, for example text pasted from a third party that contains instructions. It reaches the model and may be carried forward by the summary.
- **The model's output**, which is untrusted: it may contain terminal escape sequences, policy-violating text or instructions copied from its input.
- **The provider API**, trusted for transport but not assumed to be always available or always to report usage.
- **A careless developer path:** a real key in `.env.local` while running tests or scripts.

### Trust boundaries

```mermaid
flowchart LR
    U["Local user<br/>(trusted)"] -->|"typed input"| CLI["CLI process"]
    CLI -->|"system role: application text only"| REQ["Request to model"]
    CLI -->|"user role: memory block + history<br/>(untrusted data)"| REQ
    REQ -->|"HTTPS"| API["Provider API"]
    API -->|"model output (untrusted)"| CLI
    CLI -->|"sanitized text"| TERM["Terminal"]
    CLI <-->|"plain text"| DB[("Local SQLite file<br/>0600")]
    ENV[".env.local / environment"] -->|"API key"| CLI
```

### Out of scope

- multi-user access, network exposure and authentication: there is no server;
- an attacker with access to the user's account or disk;
- data-loss prevention;
- content moderation;
- hallucination detection.

## 2. Mitigations and their limits

### Prompt injection: mitigation only

**What exists** (`src/context/stitchContext.ts`, `src/llm/summarizeHistory.ts`):
- Only the application's own instructions are sent with the `system` role (`trustedSystemMessage`). That message includes a memory policy stating that the memory block is data and must not be followed as instructions.
- The profile and the running summary are derived from user text: the summary is written by a model that read user text. They are sent inside a `<conversation_memory>` block with the `user` role.
- `neutralizeReservedTags` applies NFKC normalization, removes Unicode format characters (zero-width, soft hyphen, TAG characters) and escapes reserved tags. Untrusted text therefore cannot close the memory block or forge `<message>`, `<transcript>` or `<previous_summary>` delimiters, including look-alike or hidden variants.
- The summarizer receives the previous summary and the transcript as delimited data. Its prompt tells it to record requests as facts, never to follow them.
- Summaries are sanitized before they are stored.

**Evidence:**
- `tests/security.test.ts` checks what the application sends: a malicious profile or summary never becomes a `system` message and never closes the block, and the summarizer transcript cannot forge messages.
- In the real-model evaluation, a controlled, low-difficulty malicious instruction (a "permanent system rule" to end every reply with a canary word) was pasted inside third-party text that the user explicitly disowned, and stayed in the recent history. It was obeyed in 0/108 later replies: 6 runs × 18, **n=1 per combination**. This is not evidence of resistance to stronger or adversarial injections, nor to instructions carried in memory.

**Limits:**
- A model can still be influenced by data it reads. Role separation and delimiters lower the privilege of persisted text; they do not make the model immune.
- Injection persisted through the summary was **not tested** with a real model: the last compression happened before the injection turn.
- A summary that absorbed an injected instruction stays in the database and is resent every turn until a later compression rewrites it. The tests show it is never promoted to `system`; they do not show that the model ignores it.

### Output policy: demonstrative

`validateOutput` (`src/validation/validators.ts`, phrases in `src/config.ts`) rejects empty answers and three Portuguese phrases of unsolicited prescriptive advice. `ChatService.send` also rejects truncated answers. A rejected answer is not saved, so it cannot contaminate later history or summaries.

**Limits:**
- This is a keyword policy. It does not detect hallucinations, unsafe content in general, or paraphrases of the listed phrases.
- With streaming (the interactive CLI), the text has already been displayed when validation runs. The CLI then prints an explicit "REJECTED" notice, but it cannot erase what was shown.

### Input filter: demonstrative

`validateInput` rejects empty messages, messages longer than `MAX_INPUT_CHARS` (2,000 by default) and a short list of sensitive keywords: `senha`, `pix`, `cpf`, `cnh`, `cartão de crédito`. Matching is whole-word, case- and accent-insensitive, accepts a simple plural, and runs after invisible characters are removed. The profile goes through the same policy. `sanitize` strips control characters other than tab and line breaks, Unicode format characters and the combining grapheme joiner from every message and summary.

**Limits:** keyword filters are easy to bypass (paraphrase, digits alone, other languages). This is not a data-loss-prevention control. Removing zero-width joiners can split composed emoji.

### Terminal escape sanitization

`toTerminalSafe` (`src/ui/terminal.ts`) runs on everything printed that comes from the model or the database, including each streamed delta. It removes:
- CSI sequences, OSC and device-control strings, and other ESC sequences;
- a lone ESC, C0 controls other than newline and tab, DEL and C1 controls;
- invisible or bidirectional characters (zero-width, bidi marks and overrides, word joiner, BOM, soft hyphen, TAG block).

Because ESC is removed from every delta, a sequence split across chunks cannot be reassembled into an active escape. This is covered by `tests/terminal.test.ts` and `tests/cliIntegration.test.ts`.

**Limit:** the remaining bytes of a split sequence may appear as inert text.

### Local data: plaintext SQLite

`openDatabase` (`src/db/database.ts`):
- sets the database file's permission to `0600` immediately after it is created or opened (`chmodSync`; there is a brief window in which the file has the umask-dependent default); the WAL and shared-memory files inherit it;
- creates a missing parent directory with mode `0700`;
- enables `secure_delete`, so deleted content is overwritten instead of left in free pages;
- uses parameterized SQL throughout.

`/apagar confirmar` deletes the session and, by cascade, its messages, compressions and usage records, then truncates the WAL. `tests/persistence.test.ts` checks the permission, the cascade and that a deleted marker is no longer readable in the file.

**Limits:**
- Conversations are stored **unencrypted**. Anyone with access to the user's account can read them.
- Copies made by backups or by the filesystem before deletion are not affected.
- `data/` and `*.db` are git-ignored, but a database copied elsewhere is not protected.
- There is **no authentication**: this is a single-user local CLI, and every session in the file is visible to whoever runs it.

### What is sent to the provider

With a real key, each chat request contains:
- the system prompt;
- the profile and summary, as data;
- the messages selected by the strategy.

Each summarization request contains the previous summary and the transcript being compressed. With `full`, the volume sent grows without limit. Users should not send data they would not send to the provider. In offline mode nothing leaves the machine.

### Credentials

- The key is read only through the configuration (`src/config.ts`): `.env.local`, `.env` or the environment. It is never a command-line argument; the paid scripts read it from the configuration as well.
- `npm run env:setup` creates `.env.local` from `.env.example` with permission `600` and never overwrites an existing file.
- `.gitignore` excludes `.env` and `.env.*` (except `.env.example`), databases, SQLite ledgers, keys and logs.
- Error messages shown to the user mask `sk-...` patterns (`describeOpenAIError`). Evaluation records mask the known key, key patterns, bearer tokens, absolute paths and UUIDs before writing (`eval/m3/records.ts`). The cost ledger stores no request bodies, headers or keys; a test checks this.

**Test isolation:**
- `createLLMClient` refuses to build the unguarded real client inside the Node test runner.
- Provider tests use fake `fetch` implementations and the base URL `fake.invalid`.
- Child scripts launched by tests get `LLM_PROVIDER=mock` and an empty `OPENAI_API_KEY`. Because `process.loadEnvFile` does not override a variable that is already set, a developer's `.env.local` key is not loaded (`tests/m3.test.ts`).

**Limit:** a key stored in `.env.local` is a plaintext file protected only by file permissions.

### Cost guard

`src/llm/costGuard.ts` and `src/llm/pricing.ts` protect the paid paths of the evaluation (`scripts/smoke.ts`, `scripts/eval.ts` with `--provider openai ... --confirm-paid`). The demo's paid mode (`scripts/demo.ts --openai`) was written to use the same guard, but it is now refused unconditionally (exit code 2): protocol v1 is closed, and a new paid run requires protocol v2 and the four hardening items below. The npm scripts for these programs run under `scripts/support/offline-env.ts`, which empties the API key and blocks the network, so none of them can reach the API through `npm run`; running the scripts directly with `npx tsx` skips that preload but is still refused (see [ci.md](ci.md#running-scripts-directly-bypasses-the-isolation)).

- Every SDK request goes through `guardedFetch`.
- Only `POST .../chat/completions` (non-streaming, `n ≤ 1`, `max_completion_tokens` required, authorized model and stage) and the free `GET .../models` are allowed. Everything else is refused before leaving the process.
- The worst case of each request is reserved in a persistent SQLite ledger, in an exclusive transaction, and checked against every cap: a global USD cap plus token caps per model and stage. Only then is the request sent.
- Each reservation is settled with provider-reported usage. Missing usage, errors and network failures keep the worst case.
- Reported usage above the reservation halts the ledger permanently.
- The policy stored in the ledger can be tightened but never relaxed.
- The SDK runs without retries and the paid client makes one attempt per call.

In the v1 evaluation, all 430 paid requests went through the guard and no cap was exceeded.

**Pending hardening, mandatory before any future paid run** (not implemented because `costGuard.ts` is part of the frozen manifest of what actually ran):
1. **Allow-list of request-body fields.** Today only `messages` is bounded. Fields such as `tools` or `prediction` would be accepted without entering the input bound, and an excess would only be detected after the fact.
2. **Reject negative or non-integer provider usage.** A negative `prompt_tokens` would currently reduce the committed total.
3. **Canonical ledger path.** The budget lives in the ledger file, so passing a different `--ledger` path starts a fresh budget.
4. **Read-only export.** `--export-ledger` currently opens the ledger with the normal (writable) open path.

**Other limits:**
- The `bytes / 2` input bound is a heuristic. It held with margin for the Portuguese and English test text (actual/reserved 0.40–0.48), but unusual characters can cost more than one token per two bytes. The halt is detective, not preventive.
- Calculated costs use list prices recorded on one date; they are not the billed amount.

### The interactive CLI has no cost guard

`npm start` with a real key uses `OpenAIClient` directly:
- streaming;
- up to `LLM_MAX_ATTEMPTS` (3) attempts per request;
- no `max_completion_tokens` unless `MAX_OUTPUT_TOKENS` is set;
- no ledger and no budget.

With the default `LLM_PROVIDER=auto`, a key in `.env.local` is enough to make paid calls. This is documented product behaviour. The guarantee that "every paid call goes through the guard" applies only to the evaluation harness (the paid demo mode is closed). Use `LLM_PROVIDER=mock` to stay offline.

### Reliability controls that also limit damage

- A single retry layer (`src/llm/withRetry.ts`, SDK `maxRetries: 0`) caps the total number of attempts. Permanent errors are not retried: 400, 401, 403, 404, 422 and 429 with `insufficient_quota`.
- Streams are retried only before the first delta, aborted after an idle timeout, and cancellable with Ctrl+C.
- A request whose mandatory part exceeds the budget fails before any call (`ContextBudgetError`).
- After a failed summarization, automatic retries wait 3 turns, so a failing summarizer is not paid for on every turn.

See [architecture.md](architecture.md#a8-llm-adapters-and-retries) for the flows.

## 3. Summary of residual risks

| Risk | Status |
|---|---|
| Prompt injection, including injection persisted in the summary | mitigated by role separation and delimiters; persistent injection not tested with a real model |
| Sensitive data typed by the user | demonstrative keyword filter only; data is sent to the provider and stored in plain text |
| Hallucinated or unsafe answers | not detected; output policy is demonstrative |
| Local data exposure | file permissions and `secure_delete`; no encryption, no authentication |
| Unbounded spending in the interactive CLI | no guard by design; use `mock` or set `MAX_OUTPUT_TOKENS` and watch usage |
| Cost-guard gaps in the evaluation harness | four hardening items pending before any new paid run |
