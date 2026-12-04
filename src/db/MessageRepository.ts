import type { StoredMessage, TokenUsage } from '../types';
import { estimateTokens } from '../context/estimateTokens';
import { type DB, now } from './database';

interface MessageRow {
  id: number;
  session_id: string;
  role: 'user' | 'assistant';
  content: string;
  tokens: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  created_at: string;
}

const toMessage = (r: MessageRow): StoredMessage => ({
  id: r.id,
  sessionId: r.session_id,
  role: r.role,
  content: r.content,
  tokens: r.tokens,
  promptTokens: r.prompt_tokens,
  completionTokens: r.completion_tokens,
  createdAt: r.created_at,
});

export class MessageRepository {
  constructor(private readonly db: DB) {}

  add(sessionId: string, role: 'user' | 'assistant', content: string, usage?: TokenUsage): StoredMessage {
    const createdAt = now();
    const tokens = estimateTokens(content);
    const result = this.db
      .prepare(
        `INSERT INTO messages (session_id, role, content, tokens, prompt_tokens, completion_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(sessionId, role, content, tokens, usage?.promptTokens ?? null, usage?.completionTokens ?? null, createdAt);
    return {
      id: Number(result.lastInsertRowid),
      sessionId,
      role,
      content,
      tokens,
      promptTokens: usage?.promptTokens ?? null,
      completionTokens: usage?.completionTokens ?? null,
      createdAt,
    };
  }

  listAll(sessionId: string): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id')
      .all(sessionId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  listAfter(sessionId: string, afterId: number): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? AND id > ? ORDER BY id')
      .all(sessionId, afterId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  listLast(sessionId: string, limit: number): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?')
      .all(sessionId, limit) as unknown as MessageRow[];
    return rows.reverse().map(toMessage);
  }

  count(sessionId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE session_id = ?').get(sessionId) as unknown as {
      c: number;
    };
    return row.c;
  }

  totalTokens(sessionId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(tokens), 0) AS t FROM messages WHERE session_id = ?')
      .get(sessionId) as unknown as { t: number };
    return row.t;
  }

  lastAssistantUsage(sessionId: string): TokenUsage | null {
    const row = this.db
      .prepare(
        `SELECT prompt_tokens, completion_tokens FROM messages
         WHERE session_id = ? AND role = 'assistant' AND prompt_tokens IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId) as unknown as { prompt_tokens: number; completion_tokens: number } | undefined;
    return row ? { promptTokens: row.prompt_tokens, completionTokens: row.completion_tokens } : null;
  }
}
