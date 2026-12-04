import { type AppConfig, SYSTEM_PROMPT, inputBudget } from '../config';
import {
  ContextBudgetError,
  EmptySummaryError,
  alignToUserStart,
  clipToTokens,
  contextTokens,
  estimateMessagesTokens,
  estimateTokens,
  fitContextToBudget,
  mandatoryTokens,
  maybeCompress,
  planCompression,
  stitchContext,
} from '../context';
import { type CompressionEvent, CompressionRepository } from '../db/CompressionRepository';
import { type DB, openDatabase, transaction } from '../db/database';
import { MessageRepository } from '../db/MessageRepository';
import { type SessionListItem, SessionRepository } from '../db/SessionRepository';
import { type UsageByKind, UsageRepository } from '../db/UsageRepository';
import { type ChatOptions, createLLMClient, type LLMClient, type OnDelta, StreamInterruptedError } from '../llm/createLLMClient';
import { buildSummaryPrompt } from '../llm/summarizeHistory';
import type { CallAccounting, ChatMessage, Session, StoredMessage, Strategy, TokenUsage } from '../types';
import {
  ValidationError,
  parseProfile,
  parseSessionId,
  parseStrategy,
  sanitize,
  validateInput,
  validateOutput,
} from '../validation/validators';

export { ContextBudgetError };

/** Share of the summarization call's free window used for the transcript (margin for tag overhead). */
const SUMMARY_BATCH_SAFETY = 0.9;

export class SessionNotFoundError extends Error {
  constructor(id: string) {
    super(`Sessão "${id}" não encontrada.`);
    this.name = 'SessionNotFoundError';
  }
}

export interface ContextBuild {
  strategy: Strategy;
  messages: ChatMessage[];
  /** Local estimate (chars/3 + per-message overhead) of everything sent as input. */
  estimatedTokens: number;
  /** Input budget = MAX_CONTEXT_TOKENS - RESPONSE_RESERVE_TOKENS (estimated tokens). */
  inputBudget: number;
  withinBudget: boolean;
  /** Conversation messages sent (previous ones plus the current message), excluding system and memory. */
  historyMessages: number;
  storedMessages: number;
  summaryUsed: boolean;
  /** History messages left out by the budget. They are not deleted from the database. */
  droppedHistoryMessages: number;
  memoryClipped: boolean;
  compression: CompressionEvent | null;
  /** Dry-run only: the next real send would trigger a compression (the preview shows the state before it). */
  compressionPending: boolean;
  /** Summarization failed or was discarded; the previous summary and the full active history were used. */
  compressionError: string | null;
  summaryCall: CallAccounting | null;
}

export interface TurnResult {
  /** The accepted reply (also what is persisted). When outputValid is false it must not be shown as valid. */
  reply: string;
  outputValid: boolean;
  outputErrors: string[];
  usage?: TokenUsage;
  context: ContextBuild;
  chatCall: CallAccounting;
  userMessage: StoredMessage | null;
  assistantMessage: StoredMessage | null;
}

export interface SessionStats {
  session: Session;
  storedMessages: number;
  storedTokens: number;
  activeMessages: number;
  summaryTokens: number;
  compressions: CompressionEvent[];
  nextContextTokens: number;
  compressionPending: boolean;
  fullContextTokens: number;
  lastUsage: TokenUsage | null;
  usage: UsageByKind;
}

export interface BuildOptions {
  dryRun?: boolean;
  forceCompress?: boolean;
}

interface CompressionOutcome {
  summary: string | null;
  recent: StoredMessage[];
  compression: CompressionEvent | null;
  pending: boolean;
  error: string | null;
  call: CallAccounting | null;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** After a failed or rejected summarization, automatic compression waits this many chat turns before retrying. */
export const SUMMARY_RETRY_COOLDOWN_TURNS = 3;

/**
 * The answer was generated (and may already have been shown while streaming) but the turn could not
 * be saved. Nothing from the turn is persisted; the LLM call is still recorded when possible.
 */
export class PersistenceError extends Error {
  constructor(readonly cause: unknown) {
    super(`A resposta foi gerada, mas não pôde ser salva: ${errorMessage(cause)}`);
    this.name = 'PersistenceError';
  }
}

export class ChatService {
  readonly sessions: SessionRepository;
  readonly messages: MessageRepository;
  readonly compressions: CompressionRepository;
  readonly usage: UsageRepository;

  constructor(
    private readonly db: DB,
    readonly llm: LLMClient,
    readonly config: AppConfig,
    private readonly systemPrompt: string = SYSTEM_PROMPT,
  ) {
    this.sessions = new SessionRepository(db);
    this.messages = new MessageRepository(db);
    this.compressions = new CompressionRepository(db);
    this.usage = new UsageRepository(db);
  }

  static create(config: AppConfig, llm: LLMClient = createLLMClient(config), systemPrompt?: string): ChatService {
    return new ChatService(openDatabase(config.dbPath), llm, config, systemPrompt || SYSTEM_PROMPT);
  }

  startSession(options: { strategy?: string; profile?: string | null } = {}): Session {
    const strategy = options.strategy ? parseStrategy(options.strategy) : this.config.defaultStrategy;
    return this.sessions.create({ strategy, profile: parseProfile(options.profile ?? null) });
  }

  resumeSession(idOrPrefix: string): Session {
    const id = parseSessionId(idOrPrefix);
    const session = this.sessions.findByIdOrPrefix(id);
    if (!session) throw new SessionNotFoundError(id);
    return session;
  }

  getSession(id: string): Session {
    const session = this.sessions.findById(id);
    if (!session) throw new SessionNotFoundError(id);
    return session;
  }

  listSessions(limit = 20): SessionListItem[] {
    return this.sessions.list(limit);
  }

  setStrategy(sessionId: string, strategy: string): Session {
    this.sessions.updateStrategy(this.getSession(sessionId).id, parseStrategy(strategy));
    return this.getSession(sessionId);
  }

  setProfile(sessionId: string, profile: string | null): Session {
    this.sessions.updateProfile(this.getSession(sessionId).id, parseProfile(profile));
    return this.getSession(sessionId);
  }

  /** Deletes a session and, by cascade, its messages, compressions and usage records. */
  deleteSession(sessionId: string): boolean {
    const deleted = this.sessions.delete(this.getSession(sessionId).id);
    // secure_delete (set in openDatabase) overwrites freed pages; the checkpoint also clears the WAL file.
    if (deleted) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return deleted;
  }

  history(sessionId: string, limit?: number): StoredMessage[] {
    const session = this.getSession(sessionId);
    return limit ? this.messages.listLast(session.id, limit) : this.messages.listAll(session.id);
  }

  /**
   * One turn. Order: validate input → build context (may compress; fails fast with ContextBudgetError
   * before any LLM call if the current message cannot fit) → chat → validate output → persist the
   * user and assistant messages together. A failed, interrupted or rejected answer persists nothing
   * from the turn; every LLM call is recorded in the usage ledger either way.
   */
  async send(sessionId: string, rawInput: string, onDelta?: OnDelta, options: ChatOptions = {}): Promise<TurnResult> {
    const session = this.getSession(sessionId);
    const inputResult = validateInput(rawInput, undefined, this.config.maxInputChars);
    if (!inputResult.isValid) throw new ValidationError(inputResult.errors);

    const content = sanitize(rawInput);
    const context = await this.buildContext(session, { role: 'user', content });
    const estimatedInputTokens = context.estimatedTokens;

    let completion;
    const chatStarted = performance.now();
    const elapsed = () => Math.round(performance.now() - chatStarted);
    try {
      completion = await this.llm.chat(context.messages, onDelta, options);
    } catch (error) {
      const interrupted = error instanceof StreamInterruptedError;
      this.usage.log(session.id, session.strategy, {
        kind: 'chat',
        outcome: interrupted ? 'interrupted' : 'failed',
        estimatedInputTokens,
        estimatedOutputTokens: interrupted ? estimateTokens(error.partialContent) : 0,
        providerUsage: null,
        latencyMs: elapsed(),
      }, this.llm.name);
      throw error;
    }

    const outputResult = validateOutput(completion.content);
    if (completion.truncated) {
      outputResult.isValid = false;
      outputResult.errors.push('A resposta veio incompleta (o provedor parou antes de terminar).');
    }
    const reply = sanitize(completion.content);
    const chatCall: CallAccounting = {
      kind: 'chat',
      outcome: outputResult.isValid ? 'accepted' : 'rejected',
      estimatedInputTokens,
      estimatedOutputTokens: estimateTokens(completion.content),
      providerUsage: completion.usage ?? null,
      latencyMs: elapsed(),
    };

    if (!outputResult.isValid) {
      this.usage.log(session.id, session.strategy, chatCall, this.llm.name);
      return {
        reply,
        outputValid: false,
        outputErrors: outputResult.errors,
        usage: completion.usage,
        context,
        chatCall,
        userMessage: null,
        assistantMessage: null,
      };
    }

    let saved;
    try {
      saved = transaction(this.db, () => {
        const userMessage = this.messages.add(session.id, 'user', content);
        const assistantMessage = this.messages.add(session.id, 'assistant', reply, completion.usage);
        this.usage.log(session.id, session.strategy, chatCall, this.llm.name);
        this.sessions.setTitleIfEmpty(session.id, content.replace(/\s+/g, ' ').slice(0, 60));
        this.sessions.touch(session.id);
        return { userMessage, assistantMessage };
      });
    } catch (error) {
      // The answer exists (and may have been streamed) but nothing was saved. Keep the call in the
      // ledger if the database allows it; never let that secondary write hide the original error.
      try {
        this.usage.log(session.id, session.strategy, { ...chatCall, outcome: 'failed' }, this.llm.name);
      } catch {
        // ledger unavailable too (e.g. database locked): the PersistenceError below still reports it
      }
      throw new PersistenceError(error);
    }

    return { reply, outputValid: true, outputErrors: [], usage: completion.usage, context, chatCall, ...saved };
  }

  async buildContext(session: Session, current: ChatMessage | null, options: BuildOptions = {}): Promise<ContextBuild> {
    const budget = inputBudget(this.config);
    // Fail before any summarization call if the mandatory part alone cannot fit.
    const required = mandatoryTokens(this.systemPrompt, current);
    if (required > budget) throw new ContextBudgetError(required, budget);

    let history: ChatMessage[];
    let outcome: CompressionOutcome | null = null;

    switch (session.strategy) {
      case 'full':
      case 'token':
        history = this.messages.listAll(session.id);
        break;
      case 'sliding':
        history = alignToUserStart(this.messages.listLast(session.id, this.config.slidingWindowSize));
        break;
      case 'summary':
        outcome = await this.compressIfNeeded(session, options);
        history = outcome.recent;
        break;
    }

    const summary = outcome?.summary ?? null;
    const fit = fitContextToBudget({
      systemPrompt: this.systemPrompt,
      profile: session.profile,
      summary,
      history,
      current,
      budget,
      enforce: session.strategy !== 'full',
    });
    const memoryClipped = fit.summaryClipped || fit.profileClipped;

    return {
      strategy: session.strategy,
      messages: fit.messages,
      estimatedTokens: fit.estimatedTokens,
      inputBudget: budget,
      withinBudget: fit.withinBudget,
      historyMessages: fit.historyIncluded + (current ? 1 : 0),
      storedMessages: this.messages.count(session.id),
      summaryUsed: fit.summaryIncluded,
      droppedHistoryMessages: fit.droppedHistoryMessages,
      memoryClipped,
      compression: outcome?.compression ?? null,
      compressionPending: outcome?.pending ?? false,
      compressionError: outcome?.error ?? null,
      summaryCall: outcome?.call ?? null,
    };
  }

  async compressNow(sessionId: string): Promise<{ compression: CompressionEvent | null; error: string | null }> {
    const session = this.getSession(sessionId);
    const { compression, error } = await this.compressIfNeeded(session, { forceCompress: true });
    return { compression, error };
  }

  async stats(sessionId: string): Promise<SessionStats> {
    const session = this.getSession(sessionId);
    const next = await this.buildContext(session, null, { dryRun: true });
    const all = this.messages.listAll(session.id);
    const fullContextTokens = estimateMessagesTokens(
      stitchContext({ systemPrompt: this.systemPrompt, userProfile: session.profile, recentMessages: all }),
    );
    return {
      session,
      storedMessages: all.length,
      storedTokens: this.messages.totalTokens(session.id),
      activeMessages: this.messages.listAfter(session.id, session.summarizedUntilId).length,
      summaryTokens: estimateTokens(session.summary),
      compressions: this.compressions.list(session.id),
      nextContextTokens: next.estimatedTokens,
      compressionPending: next.compressionPending,
      fullContextTokens,
      lastUsage: this.messages.lastAssistantUsage(session.id),
      usage: this.usage.totals(session.id),
    };
  }

  close(): void {
    this.db.close();
  }

  /** Largest transcript (estimated tokens) that keeps the summarization call itself inside the window. */
  private summaryBatchLimit(previousSummary: string | null): number {
    const fixed = estimateMessagesTokens(buildSummaryPrompt(previousSummary, [], this.config.summaryMaxTokens));
    const free = this.config.maxContextTokens - this.config.summaryMaxTokens - fixed;
    return Math.max(1, Math.floor(free * SUMMARY_BATCH_SAFETY));
  }

  private async compressIfNeeded(session: Session, options: BuildOptions): Promise<CompressionOutcome> {
    const active = this.messages.listAfter(session.id, session.summarizedUntilId);
    const maxTokens = this.config.summaryMaxTokens;
    const plan = {
      summary: session.summary,
      messages: active,
      thresholdTokens: this.config.compressThresholdTokens,
      keepRecent: this.config.keepRecentMessages,
      keepRecentTokens: Math.max(0, this.config.compressTargetTokens - maxTokens),
      maxBatchTokens: this.summaryBatchLimit(session.summary),
      force: options.forceCompress,
    };
    const unchanged = (extra: Partial<CompressionOutcome> = {}): CompressionOutcome => ({
      summary: session.summary,
      recent: active,
      compression: null,
      pending: false,
      error: null,
      call: null,
      ...extra,
    });

    const shouldCompress = planCompression(plan).shouldCompress;
    if (options.dryRun) return unchanged({ pending: shouldCompress });
    if (!shouldCompress) return unchanged();

    if (!options.forceCompress) {
      // Back off after a failed summarization instead of paying for one failing call on every turn.
      const turnsSinceFailure = this.usage.chatCallsSinceFailedSummary(session.id);
      if (turnsSinceFailure !== null && turnsSinceFailure < SUMMARY_RETRY_COOLDOWN_TURNS) {
        const wait = SUMMARY_RETRY_COOLDOWN_TURNS - turnsSinceFailure;
        return unchanged({
          error: `Compressão adiada: a última sumarização falhou; nova tentativa em ${wait} turno(s). Resumo anterior mantido.`,
        });
      }
    }

    const ledger: { call: CallAccounting | null } = { call: null };
    let result;
    try {
      result = await maybeCompress({
        ...plan,
        summarize: async (previous, messages) => {
          ledger.call = {
            kind: 'summary',
            outcome: 'failed',
            estimatedInputTokens: estimateMessagesTokens(buildSummaryPrompt(previous, messages, maxTokens)),
            estimatedOutputTokens: 0,
            providerUsage: null,
          };
          const summaryStarted = performance.now();
          const out = await this.llm.summarize(previous, messages, maxTokens).finally(() => {
            if (ledger.call) ledger.call = { ...ledger.call, latencyMs: Math.round(performance.now() - summaryStarted) };
          });
          ledger.call = {
            ...ledger.call,
            outcome: 'accepted',
            estimatedOutputTokens: estimateTokens(out.summary),
            providerUsage: out.usage ?? null,
          };
          // Summaries are untrusted text that is sent back on every turn: strip control/invisible characters.
          return sanitize(out.summary);
        },
      });
    } catch (error) {
      // Safe fallback: keep the previous summary and cutoff (nothing is lost; the messages stay active
      // and persisted) and let the budget step trim what does not fit. Retried on the next turn.
      const call = ledger.call
        ? { ...ledger.call, outcome: error instanceof EmptySummaryError ? ('rejected' as const) : ('failed' as const) }
        : null;
      if (call) this.usage.log(session.id, session.strategy, call, this.llm.name);
      return unchanged({ error: `Falha na sumarização; resumo anterior mantido. ${errorMessage(error)}`, call });
    }

    const call = ledger.call;
    if (!result.compressed || !result.summary || !call) return unchanged();

    const raw = result.summary;
    const summaryClipped = estimateTokens(raw) > maxTokens;
    const summary = summaryClipped ? clipToTokens(raw, maxTokens) : raw;
    const summarizedUntilId = result.compressedMessages[result.compressedMessages.length - 1].id;

    const compression = transaction(this.db, () => {
      const applied = this.sessions.updateSummaryIfUnchanged(session.id, summary, summarizedUntilId, session.summarizedUntilId);
      if (!applied) return null;
      this.usage.log(session.id, session.strategy, call, this.llm.name);
      return this.compressions.log({
        sessionId: session.id,
        messagesCompressed: result.compressedMessages.length,
        tokensBefore: result.tokensBefore,
        tokensAfter: contextTokens(summary, result.recent),
        summarizedUntilId,
        summaryClipped,
      });
    });

    if (!compression) {
      // Another writer compressed this session concurrently: discard ours and use the stored state.
      const discarded = { ...call, outcome: 'discarded' as const };
      this.usage.log(session.id, session.strategy, discarded, this.llm.name);
      const fresh = this.getSession(session.id);
      return {
        summary: fresh.summary,
        recent: this.messages.listAfter(fresh.id, fresh.summarizedUntilId),
        compression: null,
        pending: false,
        error: 'Outra instância comprimiu esta sessão ao mesmo tempo; este resumo foi descartado e o estado salvo foi usado.',
        call: discarded,
      };
    }

    return { summary, recent: result.recent, compression, pending: false, error: null, call };
  }
}
