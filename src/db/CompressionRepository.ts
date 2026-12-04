import { type DB, now } from './database';

export interface CompressionEvent {
  id: number;
  sessionId: string;
  messagesCompressed: number;
  tokensBefore: number;
  tokensAfter: number;
  summarizedUntilId: number;
  /** True when the summarizer output exceeded SUMMARY_MAX_TOKENS and its end was cut. */
  summaryClipped: boolean;
  createdAt: string;
}

interface CompressionRow {
  id: number;
  session_id: string;
  messages_compressed: number;
  tokens_before: number;
  tokens_after: number;
  summarized_until_id: number;
  summary_clipped: number;
  created_at: string;
}

export class CompressionRepository {
  constructor(private readonly db: DB) {}

  log(event: Omit<CompressionEvent, 'id' | 'createdAt'>): CompressionEvent {
    const createdAt = now();
    const result = this.db
      .prepare(
        `INSERT INTO compressions (session_id, messages_compressed, tokens_before, tokens_after, summarized_until_id,
                                   summary_clipped, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        event.sessionId,
        event.messagesCompressed,
        event.tokensBefore,
        event.tokensAfter,
        event.summarizedUntilId,
        event.summaryClipped ? 1 : 0,
        createdAt,
      );
    return { ...event, id: Number(result.lastInsertRowid), createdAt };
  }

  list(sessionId: string): CompressionEvent[] {
    const rows = this.db
      .prepare('SELECT * FROM compressions WHERE session_id = ? ORDER BY id')
      .all(sessionId) as unknown as CompressionRow[];
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      messagesCompressed: r.messages_compressed,
      tokensBefore: r.tokens_before,
      tokensAfter: r.tokens_after,
      summarizedUntilId: r.summarized_until_id,
      summaryClipped: r.summary_clipped === 1,
      createdAt: r.created_at,
    }));
  }
}
