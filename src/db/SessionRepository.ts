import { randomUUID } from 'node:crypto';
import type { Session, Strategy } from '../types';
import { type DB, now } from './database';

interface SessionRow {
  id: string;
  title: string | null;
  profile: string | null;
  strategy: Strategy;
  summary: string | null;
  summarized_until_id: number;
  created_at: string;
  updated_at: string;
}

export interface SessionListItem extends Session {
  messageCount: number;
}

const toSession = (r: SessionRow): Session => ({
  id: r.id,
  title: r.title,
  profile: r.profile,
  strategy: r.strategy,
  summary: r.summary,
  summarizedUntilId: r.summarized_until_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class AmbiguousSessionError extends Error {
  constructor(prefix: string, matches: number) {
    super(`O identificador "${prefix}" corresponde a ${matches} sessões. Informe mais caracteres.`);
    this.name = 'AmbiguousSessionError';
  }
}

export class SessionRepository {
  constructor(private readonly db: DB) {}

  create(input: { strategy: Strategy; profile?: string | null }): Session {
    const timestamp = now();
    const session: Session = {
      id: randomUUID(),
      title: null,
      profile: input.profile ?? null,
      strategy: input.strategy,
      summary: null,
      summarizedUntilId: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, profile, strategy, summary, summarized_until_id, created_at, updated_at)
         VALUES (@id, @title, @profile, @strategy, @summary, @summarizedUntilId, @createdAt, @updatedAt)`,
      )
      .run({
        id: session.id,
        title: session.title,
        profile: session.profile,
        strategy: session.strategy,
        summary: session.summary,
        summarizedUntilId: session.summarizedUntilId,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
      });
    return session;
  }

  findById(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as unknown as SessionRow | undefined;
    return row ? toSession(row) : null;
  }

  findByIdOrPrefix(idOrPrefix: string): Session | null {
    const exact = this.findById(idOrPrefix);
    if (exact) return exact;
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE id LIKE ? LIMIT 2')
      .all(`${idOrPrefix}%`) as unknown as SessionRow[];
    if (rows.length > 1) throw new AmbiguousSessionError(idOrPrefix, rows.length);
    return rows[0] ? toSession(rows[0]) : null;
  }

  list(limit = 20): SessionListItem[] {
    const rows = this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s ORDER BY s.updated_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as (SessionRow & { message_count: number })[];
    return rows.map((r) => ({ ...toSession(r), messageCount: r.message_count }));
  }

  /**
   * Optimistic update: only applies if the cutoff is still the one the summary was computed from.
   * Returns false when another writer (e.g. a second CLI on the same database) compressed first;
   * the caller then discards its summary instead of overwriting newer state.
   */
  updateSummaryIfUnchanged(id: string, summary: string, summarizedUntilId: number, expectedUntilId: number): boolean {
    const result = this.db
      .prepare(
        'UPDATE sessions SET summary = ?, summarized_until_id = ?, updated_at = ? WHERE id = ? AND summarized_until_id = ?',
      )
      .run(summary, summarizedUntilId, now(), id, expectedUntilId);
    return result.changes > 0;
  }

  updateStrategy(id: string, strategy: Strategy): void {
    this.db.prepare('UPDATE sessions SET strategy = ?, updated_at = ? WHERE id = ?').run(strategy, now(), id);
  }

  updateProfile(id: string, profile: string | null): void {
    this.db.prepare('UPDATE sessions SET profile = ?, updated_at = ? WHERE id = ?').run(profile, now(), id);
  }

  setTitleIfEmpty(id: string, title: string): void {
    this.db
      .prepare('UPDATE sessions SET title = ? WHERE id = ? AND title IS NULL')
      .run(title, id);
  }

  touch(id: string): void {
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now(), id);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes > 0;
  }
}
