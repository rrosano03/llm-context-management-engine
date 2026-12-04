# Architecture

This document describes the code as it exists in the repository. Part A covers the application, a CLI chatbot with persistence and context management. Part B covers the evaluation harness. Every diagram names real modules and functions; file paths are relative to the repository root.

- [A. Application architecture](#a-application-architecture)
  - [A1. Components](#a1-components)
  - [A2. One chat turn](#a2-one-chat-turn)
  - [A3. Context assembly and budget](#a3-context-assembly-and-budget)
  - [A4. Incremental summarization](#a4-incremental-summarization)
  - [A5. Trusted system message vs untrusted memory](#a5-trusted-system-message-vs-untrusted-memory)
  - [A6. SQLite schema and migrations](#a6-sqlite-schema-and-migrations)
  - [A7. Session recovery](#a7-session-recovery)
  - [A8. LLM adapters and retries](#a8-llm-adapters-and-retries)
  - [A9. Error handling](#a9-error-handling)
- [B. Evaluation architecture](#b-evaluation-architecture)
  - [B1. Offline harness](#b1-offline-harness)
  - [B2. Real-model protocol: freeze, smoke, stages](#b2-real-model-protocol-freeze-smoke-stages)
  - [B3. Fairness groups and the adaptive rule](#b3-fairness-groups-and-the-adaptive-rule)
  - [B4. Guarded fetch and cost ledger](#b4-guarded-fetch-and-cost-ledger)
  - [B5. Results, exports and blind review](#b5-results-exports-and-blind-review)

## A. Application architecture

### A1. Components

```mermaid
flowchart TD
    MAIN["main() in src/cli.ts<br/>parseArgs, loadConfig"] --> RUN["runCli()<br/>readline loop, commands,<br/>streaming display, Ctrl+C"]
    MAIN --> CREATE["ChatService.create()"]
    CREATE --> FACTORY["createLLMClient()<br/>src/llm/createLLMClient.ts"]
    RUN --> SVC["ChatService<br/>src/chat/ChatService.ts"]
    SVC --> VAL["validateInput / validateOutput / sanitize<br/>src/validation/validators.ts"]
    SVC --> CTX["Context layer (src/context/)<br/>estimateTokens, planCompression, maybeCompress,<br/>fitContextToBudget, stitchContext"]
    SVC --> IFACE["LLMClient interface<br/>src/llm/LLMClient.ts"]
    FACTORY --> OAI["OpenAIClient<br/>OpenAI SDK, maxRetries 0"]
    FACTORY --> MOCK["MockLLMClient<br/>deterministic, offline"]
    OAI -.implements.-> IFACE
    MOCK -.implements.-> IFACE
    OAI --> RETRY["withRetry<br/>src/llm/withRetry.ts"]
    SVC --> REPOS["SessionRepository, MessageRepository,<br/>CompressionRepository, UsageRepository<br/>src/db/"]
    REPOS --> DB[("SQLite file<br/>openDatabase(): migrations, PRAGMAs")]
    RUN --> TERM["toTerminalSafe<br/>src/ui/terminal.ts"]
```

- `createLLMClient` returns `MockLLMClient` when `LLM_PROVIDER=mock`, or when the provider is `auto` and there is no `OPENAI_API_KEY`. Otherwise it returns `OpenAIClient`. It refuses to build the real client inside the Node test runner (`NODE_TEST_CONTEXT`).
- `ContextWindow` (`src/context/ContextWindow.ts`) keeps the course API and is covered by tests, but it is not part of the turn pipeline: history is read from SQLite on every turn.
- Configuration (`src/config.ts`) loads `.env.local` and `.env` with `process.loadEnvFile`, which does not override variables already set in the environment. It then validates the values with a Zod schema and cross-field rules (`validateConfig`).

### A2. One chat turn

`ChatService.send()` runs the steps below. A failed, interrupted or rejected answer persists nothing from the turn, and every logical model call (one `chat` or `summarize` outcome) is recorded in `llm_calls` either way. Retried HTTP attempts and the usage of an interrupted stream that the provider never reported are not itemised.

```mermaid
sequenceDiagram
    participant CLI as runCli
    participant S as ChatService
    participant C as Context layer
    participant L as LLMClient
    participant DB as SQLite

    CLI->>S: send(sessionId, input, onDelta, signal)
    S->>S: validateInput, then sanitize
    S->>S: buildContext(session, current message)
    S->>C: mandatoryTokens(system prompt, current message)
    Note over S: if over budget, ContextBudgetError (no call made)
    alt strategy summary
        S->>S: compressIfNeeded (see A4)
    else full or token
        S->>DB: messages.listAll
    else sliding
        S->>DB: messages.listLast(SLIDING_WINDOW_SIZE)
        S->>C: alignToUserStart
    end
    S->>C: fitContextToBudget (assembles with stitchContext)
    S->>L: chat(messages, onDelta, signal)
    alt provider error or stream interrupted
        S->>DB: llm_calls outcome failed or interrupted
        S-->>CLI: throw LLMError or StreamInterruptedError
    else answer received
        S->>S: validateOutput, truncated counts as invalid
        alt invalid
            S->>DB: llm_calls outcome rejected
            S-->>CLI: outputValid false (nothing saved)
        else valid
            S->>DB: transaction: user message, assistant message, llm_calls accepted, session touch
            S-->>CLI: TurnResult
        end
    end
```

If the final transaction fails, `send` tries to log the call as `failed` and throws `PersistenceError`. The answer may already have been streamed to the screen.

### A3. Context assembly and budget

`fitContextToBudget` (`src/context/budget.ts`) builds every request under the input budget: `MAX_CONTEXT_TOKENS − RESPONSE_RESERVE_TOKENS`, both in estimated tokens.

```mermaid
flowchart TD
    START["Inputs: system prompt, profile, summary,<br/>history (oldest first), current message, budget"] --> MAND{"system + current message<br/>fit in budget?"}
    MAND -- no --> ERR["ContextBudgetError<br/>nothing is sent"]
    MAND -- yes --> ENF{"enforce?<br/>(false only for strategy full)"}
    ENF -- no --> ALL["keep profile, summary and all history"]
    ENF -- yes --> MEM{"memory block fits<br/>in what remains?"}
    MEM -- no --> CLIP["clip summary from the end, then profile<br/>(summaryClipped / profileClipped)"]
    MEM -- yes --> HIST
    CLIP --> HIST["add history newest-first while whole messages fit,<br/>then alignToUserStart"]
    HIST --> STITCH["stitchContext:<br/>system, memory block, history, current"]
    ALL --> STITCH
    STITCH --> OUT["messages, estimatedTokens, withinBudget,<br/>droppedHistoryMessages"]
```

Token counts come from `estimateTokens`: `ceil(characters / 3)` plus 4 tokens per message. The guarantee is therefore "within the estimated budget". Messages dropped by the budget stay in the database.

### A4. Incremental summarization

`ChatService.compressIfNeeded` drives the pure functions `planCompression` and `maybeCompress` (`src/context/maybeCompress.ts`).

```mermaid
flowchart TD
    A["active = messages after summarized_until_id"] --> P["planCompression:<br/>tokensBefore = summary + active<br/>keep up to KEEP_RECENT_MESSAGES within<br/>COMPRESS_TARGET_TOKENS - SUMMARY_MAX_TOKENS (min 2, pairs)<br/>batch limited so the summarization call fits the window"]
    P --> DRY{"dry run?<br/>(/stats, /contexto)"}
    DRY -- yes --> PEND["report compressionPending only"]
    DRY -- no --> SHOULD{"tokensBefore > threshold<br/>(or forced) and old messages exist?"}
    SHOULD -- no --> KEEP["use previous summary + active messages"]
    SHOULD -- yes --> COOL{"last summarization failed<br/>fewer than 3 chat turns ago?<br/>(skipped when forced)"}
    COOL -- yes --> DEFER["defer: keep previous summary, report reason"]
    COOL -- no --> SUM["llm.summarize(previous summary, old messages)"]
    SUM -- "error" --> FB1["fallback: previous summary and cutoff kept<br/>llm_calls outcome failed"]
    SUM -- "empty (EmptySummaryError)" --> FB2["fallback: previous summary and cutoff kept<br/>llm_calls outcome rejected"]
    SUM -- "text" --> SAN["sanitize, then clip to SUMMARY_MAX_TOKENS<br/>if longer (summary_clipped = 1)"]
    SAN --> TX["transaction: updateSummaryIfUnchanged<br/>WHERE summarized_until_id = value read before"]
    TX -- "applied" --> OK["llm_calls accepted + compressions row<br/>summary and cutoff saved together"]
    TX -- "cutoff moved (another writer)" --> DISC["llm_calls outcome discarded<br/>reload stored summary and cutoff"]
```

- **Hysteresis:** the trigger is `COMPRESS_THRESHOLD_TOKENS` (high-water mark). After a compression, summary plus kept messages aim at `COMPRESS_TARGET_TOKENS` (low-water mark, half the threshold by default).
- **Incremental:** the summarizer receives the previous summary and only the messages being compressed. `buildSummaryPrompt` (`src/llm/summarizeHistory.ts`) wraps both as delimited data (`<previous_summary>`, `<transcript>`, `<message role="...">`), with reserved tags neutralized.
- **Optimistic cutoff update:** `SessionRepository.updateSummaryIfUnchanged` only writes if `summarized_until_id` still holds the value read at the start, so a concurrent compression cannot move the cutoff backwards.
- **Raw history is never deleted** by compression; only `/apagar confirmar` deletes data.
- `OpenAIClient.summarize` treats a truncated summary as an error, so the fallback applies instead of storing a cut-off summary.

### A5. Trusted system message vs untrusted memory

```mermaid
flowchart LR
    subgraph Trusted["Trusted (application)"]
        SP["SYSTEM_PROMPT<br/>src/config.ts"]
        MP["MEMORY_POLICY_PROMPT<br/>memory block is data"]
    end
    subgraph Untrusted["Untrusted (derived from user text)"]
        PR["profile (--profile, /perfil)"]
        SU["summary (written by a model)"]
        HI["history and current message"]
    end
    SP --> SYS["role system"]
    MP --> SYS
    PR --> NEU["neutralizeReservedTags:<br/>NFKC, remove format characters,<br/>escape reserved tags"]
    SU --> NEU
    NEU --> MB["role user:<br/>conversation_memory block<br/>with user_profile and summary"]
    HI --> MSG["role user / assistant"]
    SYS --> REQ["request"]
    MB --> REQ
    MSG --> REQ
```

Only the application's own text is sent with the `system` role. The memory block's reserved tags (`conversation_memory`, `user_profile`, `summary`, `transcript`, `message`, `previous_summary`) are neutralized in untrusted text, so that text cannot close the block or forge another one. This is a mitigation; see [security.md](security.md).

### A6. SQLite schema and migrations

```mermaid
erDiagram
    sessions ||--o{ messages : "has"
    sessions ||--o{ compressions : "records"
    sessions ||--o{ llm_calls : "accounts"
    sessions {
        TEXT id PK "UUID"
        TEXT title
        TEXT profile
        TEXT strategy "full, sliding, token, summary"
        TEXT summary "running summary"
        INTEGER summarized_until_id "last message id covered"
        TEXT created_at
        TEXT updated_at
    }
    messages {
        INTEGER id PK
        TEXT session_id FK
        TEXT role "user or assistant"
        TEXT content
        INTEGER tokens "local estimate"
        INTEGER prompt_tokens "provider, when reported"
        INTEGER completion_tokens "provider, when reported"
        TEXT created_at
    }
    compressions {
        INTEGER id PK
        TEXT session_id FK
        INTEGER messages_compressed
        INTEGER tokens_before
        INTEGER tokens_after
        INTEGER summarized_until_id
        INTEGER summary_clipped "v1"
        TEXT created_at
    }
    llm_calls {
        INTEGER id PK
        TEXT session_id FK
        TEXT kind "chat or summary"
        TEXT strategy
        TEXT outcome "accepted, rejected, failed, interrupted, discarded"
        INTEGER estimated_input_tokens
        INTEGER estimated_output_tokens
        INTEGER provider_input_tokens
        INTEGER provider_output_tokens
        TEXT created_at
        TEXT model "v2"
        INTEGER latency_ms "v2"
        INTEGER provider_cached_tokens "v2"
        INTEGER provider_reasoning_tokens "v2"
    }
```

`openDatabase` (`src/db/database.ts`):
- creates the parent directory if needed, opens the file and sets it to `0600`;
- sets `busy_timeout = 5000`, `journal_mode = WAL`, `foreign_keys = ON` and `secure_delete = ON`;
- migrates the schema.

Migrations are versioned with `PRAGMA user_version`. Version 0 is the original schema, so databases created before migrations existed are upgraded in place. Version 1 adds the `llm_calls` table and `compressions.summary_clipped`. Version 2 adds `model`, `latency_ms`, `provider_cached_tokens` and `provider_reasoning_tokens` to `llm_calls`. Each migration runs in its own `BEGIN IMMEDIATE` transaction, and a database newer than the code is refused. Messages are ordered by `id`, not by timestamp, and `messages`, `compressions` and `llm_calls` are indexed on `(session_id, id)`. Deleting a session cascades to its messages, compressions and usage rows, then `PRAGMA wal_checkpoint(TRUNCATE)` runs.

### A7. Session recovery

```mermaid
sequenceDiagram
    actor U as User
    participant M as main (src/cli.ts)
    participant S as ChatService
    participant R as SessionRepository
    participant DB as SQLite

    U->>M: npm start -- --session 0ec58904
    M->>S: ChatService.create(loadConfig())
    S->>DB: openDatabase (migrate if needed)
    M->>S: resumeSession("0ec58904")
    S->>S: parseSessionId (hex and dashes, 4 to 36 chars)
    S->>R: findByIdOrPrefix
    R->>DB: exact id, else id LIKE prefix% LIMIT 2
    alt no match
        S-->>M: SessionNotFoundError
    else two matches
        R-->>M: AmbiguousSessionError
    else one match
        R-->>S: session: strategy, profile, summary, summarized_until_id
    end
    M->>M: optional --strategy / --profile updates
    M->>U: runCli(resumed = true): banner and last messages
    U->>S: next message, send()
    S->>DB: listAfter(summarized_until_id) plus stored summary
    Note over S,DB: Next context equals what it would have been without the restart
```

Nothing that the next request needs lives only in memory. The strategy, profile, summary and cutoff are all columns of `sessions`, and the remaining history is read from `messages`. The evaluation harness checks this deterministically by closing and reopening the service on the same file and comparing the next context (see B1).

### A8. LLM adapters and retries

```mermaid
classDiagram
    class LLMClient {
        <<interface>>
        +name
        +offline
        +chat(messages, onDelta, options) ChatCompletion
        +summarize(previousSummary, messages, maxTokens) SummaryResult
    }
    class OpenAIClient {
        SDK with maxRetries 0
        complete() non-streaming
        stream() with idle timeout
        AttemptGuard per attempt
    }
    class MockLLMClient {
        regex fact extraction
        deterministic replies and summaries
    }
    LLMClient <|.. OpenAIClient
    LLMClient <|.. MockLLMClient
```

`ChatCompletion` carries `content`, optional provider `usage` (prompt, completion, cached and reasoning tokens) and `truncated`. The eval harness has its own `LLMClient` implementations (`eval/clients.ts`, `eval/m3/guardedClient.ts`); see Part B.

Retry policy (`src/llm/withRetry.ts`, the only retry layer):

```mermaid
flowchart TD
    CALL["attempt n of maxAttempts<br/>(LLM_MAX_ATTEMPTS, default 3)"] --> RES{"result"}
    RES -- success --> DONE["return"]
    RES -- error --> LAST{"n = maxAttempts?"}
    LAST -- yes --> THROW["throw"]
    LAST -- no --> RETRYABLE{"retryable?<br/>connection or timeout, 408, 409,<br/>429 rate limit, 5xx"}
    RETRYABLE -- "no (400, 401, 403, 404, 422,<br/>429 insufficient_quota, user abort)" --> THROW
    RETRYABLE -- yes --> RA{"Retry-After above maxDelayMs (8 s)?"}
    RA -- yes --> THROW
    RA -- no --> WAIT["wait Retry-After, or exponential backoff<br/>with equal jitter (base 500 ms)"]
    WAIT --> CALL
```

Streaming rules (`OpenAIClient.stream`):
- **Retry only before the first delta.** Once any text has reached `onDelta`, a failure becomes `StreamInterruptedError` carrying the exact partial text. A retry at that point would duplicate or contradict text already on screen.
- **Idle timeout.** The SDK timeout stops counting once headers arrive, so `AttemptGuard` aborts a stream that sends no chunk for `LLM_TIMEOUT_MS`. That abort is treated as a transport failure, and is therefore retryable only before the first delta.
- **Cancellation.** Ctrl+C aborts the caller's `AbortSignal`. Cancellation is never retried, and nothing from the turn is saved.
- **Truncation.** A `finish_reason` of `length` or `content_filter`, or a stream that ends with no finish reason, sets `truncated`. The turn is then rejected.

### A9. Error handling

| Error | Raised by | When | What happens |
|---|---|---|---|
| `ConfigError` | `loadConfig` / `validateConfig` | invalid or incoherent configuration | the application does not start |
| `ValidationError` | `validateInput`, parsers | empty or oversized input, blocked keyword, bad session id or strategy | turn refused, nothing sent |
| `ContextBudgetError` | `buildContext`, `fitContextToBudget` | system prompt + current message exceed the input budget | nothing sent (not even a summarization call), recoverable |
| `EmptySummaryError` | `maybeCompress` | summarizer returned empty text | compression fallback, call logged `rejected` |
| `LLMError` | `OpenAIClient` | provider failure after retries, or cancellation | call logged `failed`, nothing saved; message redacts key patterns |
| `StreamInterruptedError` | `OpenAIClient.stream` | stream broke after partial output | call logged `interrupted`, partial text labelled, nothing saved |
| (truncated answer) | `ChatService.send` | `truncated` completion | treated as invalid output: logged `rejected`, nothing saved |
| `PersistenceError` | `ChatService.send` | saving the turn failed | call logged `failed` if possible, nothing saved |
| `SessionNotFoundError`, `AmbiguousSessionError` | `resumeSession` | unknown or ambiguous id/prefix | CLI prints the message and exits |

## B. Evaluation architecture

All evaluation code lives in `eval/` and `scripts/`. It reuses `ChatService` and the context layer unchanged, so it measures the same pipeline the CLI uses.

### B1. Offline harness

```mermaid
flowchart LR
    FIX["eval/fixtures/<br/>persona, filler, M3 extension<br/>(canonical and paraphrased)"] --> RUN["eval/runner.ts<br/>runCombination / runOffline"]
    CL["eval/clients.ts<br/>neutral chat stub ('Ok.')<br/>summarizers: mock-regex, extractive-verbatim"] --> RUN
    RUN --> SVC["ChatService.buildContext / send<br/>(evalConfig: reduced window)"]
    SVC --> SC["eval/scoring.ts<br/>scoreAvailability, scoreAnswer, checkCanary<br/>(does not import the mock)"]
    SC --> REP["eval/report.ts<br/>docs/AVALIACAO.md"]
    BENCH["scripts/benchmark.ts<br/>VerboseMockLLM, default config"] --> RES["docs/RESULTADOS.md"]
    DEMO["scripts/demo.ts<br/>close, reopen, resume"] --> DM["docs/DEMO.md"]
```

- The scorer measures whether the current value of each fact is present in what was sent to the model. It does not judge answers in offline mode, because the offline chat always replies `Ok.`.
- For fixtures with `restartAfterTurn`, the runner closes the service mid-conversation, reopens it on the same database file and checks that the next context and the persisted state are identical.
- All three generators use a fixed configuration that ignores the environment, and their output contains no timestamps or session ids, so re-runs are byte-identical.

### B2. Real-model protocol: freeze, smoke, stages

```mermaid
flowchart TD
    PROTO["experiments/m3/protocol-v1.json + .md<br/>stages, combinations, groups, caps,<br/>max_completion_tokens, review rubric and seed"] --> FREEZE["npm run protocol:freeze<br/>scripts/freezeProtocol.ts"]
    FREEZE --> MAN["experiments/m3/manifest-v1.json<br/>SHA-256 of src/** (except cli.ts, ui/), eval/**,<br/>eval/smoke/freeze scripts, package-lock.json, protocol"]
    MAN --> SMOKE["M3.0 smoke: npm run smoke -- --confirm-paid<br/>(paid, v1 historical, not to be re-run)<br/>eval/m3/smoke.ts<br/>model availability, usage reported,<br/>reasoning_effort decision"]
    SMOKE --> SJ["results/M3.0/smoke.json"]
    SJ --> STAGE["M3.1 to M3.3: npm run eval -- --provider openai<br/>--stage M3.x --confirm-paid<br/>(paid, v1 historical, not to be re-run)<br/>runPaidStage (eval/m3/stageRunner.ts)"]
    STAGE --> CHK["Before any request:<br/>1. verifyManifest (frozen files unchanged)<br/>2. stage has no results yet<br/>3. smoke decision available, calibration measured<br/>in the stage named by calibrationFrom<br/>4. CostLedger.open with protocol policy, not halted"]
    CHK --> LOOP["for each combination, in fixed order:<br/>fairness-group decision (B3)<br/>runCombination with the guarded client (B4)"]
    LOOP --> OUT["results/M3.x/*.jsonl, summary.json/csv,<br/>probes.csv, report.md"]
```

- The two `--confirm-paid` steps are a historical record of how protocol v1 ran; they incur real charges, are refused for v1 now and are not reproduction steps (see [reproduction](evaluation/reproduction.md#real-api-not-recommended-now)).
- Without `--confirm-paid`, `npm run eval -- --provider openai` and `npm run smoke` only print the plan and the worst case. `decideRun` (`eval/paid.ts`) is a pure function that cannot reach the network.
- `freezeProtocol` refuses to replace an existing manifest unless `--refreeze` is given and no result of that protocol version exists. Once any result exists, a change requires a new protocol version.
- The paid client (`eval/m3/guardedClient.ts`) makes one request per call (`maxAttempts: 1`), never streams, and sends `max_completion_tokens` on every request. Each call is labelled `chat`, `probe` or `summary`, so ledger rows can be joined to results.
- A refusal from the guard interrupts the stage. A partial report marked `INTERROMPIDO` is still written.

### B3. Fairness groups and the adaptive rule

Each combination in the protocol belongs to a pre-registered **group**. Before a group's first member starts, the runner computes the summed worst case of all its members:

```
worst case = ceil(estimated input × calibration factor × margin) + every planned call at its full max_completion_tokens
```

That sum is checked against the remaining balance of every applicable cap. A group runs entirely or not at all, so strategies compared within a stage get equal coverage. A strategy whose combination did not fit is blocked for the rest of the stage. In v1 this rule kept the canonical `sliding`/`token` group (worst case 231,710 tokens) and both `full` combinations (661,247 tokens for the paraphrased variant) from starting; these worst cases were computed at run time with the measured calibration (the uncalibrated frozen plan showed 856,173 tokens for `paraphrased/full`).

### B4. Guarded fetch and cost ledger

`src/llm/costGuard.ts` replaces the SDK's `fetch`, so every HTTP request goes through it.

```mermaid
sequenceDiagram
    participant SDK as OpenAI SDK
    participant G as guardedFetch
    participant L as CostLedger (SQLite file)
    participant API as Provider API

    SDK->>G: request
    alt GET /models
        G->>API: forward
        G->>L: recordFree (cost 0)
    else not POST /chat/completions, streaming, n > 1, no max_completion_tokens, legacy max_tokens
        G-->>SDK: GuardPolicyError (nothing sent)
    else chat completion
        G->>L: reserve() in BEGIN IMMEDIATE:<br/>stage, model and stage binding authorized?<br/>ledger halted? every cap still fits?
        alt refused
            L-->>SDK: BudgetRefusedError / LedgerHaltedError
        else reserved (worst case)
            G->>API: forward request
            alt usage reported
                G->>L: settle(usage): cost from list prices
                L->>L: input or output above reservation? halt permanently
            else error, network failure or no usage
                G->>L: settleWorstCase
            end
        end
    end
```

- **Worst case per request.** The input bound is `ceil(UTF-8 bytes / 2)` per message plus overhead, about twice the real token count for Portuguese or English text. The output bound is `max_completion_tokens`. Cost is computed at the uncached input price plus the output price.
- **Persistent budget.** Pending reservations count at their worst case, including those left behind by a crashed process. Because check and reservation share one exclusive transaction on a file database, a restart does not reset the budget and concurrent processes cannot pass a cap together. A multi-process test covers this.
- **Policy can only tighten.** The policy stored in the ledger at first open can later be tightened but never relaxed: no new stages or models, no higher caps, no removed caps or model-to-stage bindings.
- **No sensitive content.** The ledger stores counts, costs, statuses and labels only, never request bodies, headers or keys.
- **Known gaps.** Four hardening items are pending; see [security.md](security.md#cost-guard).

### B5. Results, exports and blind review

```mermaid
flowchart LR
    REC["results/M3.x/*.jsonl<br/>per-turn and per-probe records<br/>(redacted before writing)"] --> MET["eval/m3/metrics.ts<br/>summary.json / summary.csv / report.md"]
    LED["ledger.sqlite (not versioned)"] --> EXL["npm run eval -- --export-ledger<br/>results/ledger.csv"]
    REC --> EXR["npm run eval -- --export-review --stage M3.x<br/>eval/m3/exports.ts"]
    EXR --> BLIND["review/blind-M3.x.jsonl<br/>shuffled with seed 20261203,<br/>no strategy, model or stage"]
    EXR --> KEY["review/key-M3.x.json<br/>(kept separate)"]
    BLIND --> RATERS["Two AI raters (outside the repository)<br/>verdicts-A.json, verdicts-B.json"]
    RATERS --> RECON["Reconciliation (ad hoc script, not in the repository)<br/>review/reconciliation.json"]
    KEY --> RECON
```

Records pass through `redactDeep` (`eval/m3/records.ts`) before any line is written: the known key, API-key patterns, bearer tokens, absolute paths and UUIDs are masked. The AI raters and the reconciliation script ran outside the frozen manifest, which is one reason the blind review counts as weak evidence. The evaluation documents in [docs/evaluation/](evaluation/README.md) interpret these artifacts.
