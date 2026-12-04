import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LLM_CALL_KINDS, LLM_CALL_OUTCOMES, STRATEGIES } from '../types';

export type DB = DatabaseSync;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** Version 0: original schema (databases created before migrations existed have user_version = 0). */
const SCHEMA_V0 = `
CREATE TABLE IF NOT EXISTS sessions (
  id                  TEXT PRIMARY KEY,
  title               TEXT,
  profile             TEXT,
  strategy            TEXT NOT NULL CHECK (strategy IN (${list(STRATEGIES)})),
  summary             TEXT,
  summarized_until_id INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role              TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content           TEXT NOT NULL,
  tokens            INTEGER NOT NULL,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id, id);

CREATE TABLE IF NOT EXISTS compressions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id          TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  messages_compressed INTEGER NOT NULL,
  tokens_before       INTEGER NOT NULL,
  tokens_after        INTEGER NOT NULL,
  summarized_until_id INTEGER NOT NULL,
  created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_compressions_session ON compressions (session_id, id);
`;

interface Migration {
  version: number;
  description: string;
  up: (db: DB) => void;
}

const hasColumn = (db: DB, table: string, column: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).some((c) => c.name === column);

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: 'llm_calls accounting table; compressions.summary_clipped',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS llm_calls (
          id                      INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id              TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          kind                    TEXT NOT NULL CHECK (kind IN (${list(LLM_CALL_KINDS)})),
          strategy                TEXT NOT NULL,
          outcome                 TEXT NOT NULL CHECK (outcome IN (${list(LLM_CALL_OUTCOMES)})),
          estimated_input_tokens  INTEGER NOT NULL,
          estimated_output_tokens INTEGER NOT NULL,
          provider_input_tokens   INTEGER,
          provider_output_tokens  INTEGER,
          created_at              TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_llm_calls_session ON llm_calls (session_id, id);
      `);
      if (!hasColumn(db, 'compressions', 'summary_clipped')) {
        db.exec('ALTER TABLE compressions ADD COLUMN summary_clipped INTEGER NOT NULL DEFAULT 0');
      }
    },
  },
  {
    version: 2,
    description: 'llm_calls: model, latency, cached and reasoning tokens',
    up: (db) => {
      const columns: [string, string][] = [
        ['model', 'TEXT'],
        ['latency_ms', 'INTEGER'],
        ['provider_cached_tokens', 'INTEGER'],
        ['provider_reasoning_tokens', 'INTEGER'],
      ];
      for (const [name, type] of columns) {
        if (!hasColumn(db, 'llm_calls', name)) db.exec(`ALTER TABLE llm_calls ADD COLUMN ${name} ${type}`);
      }
    },
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function schemaVersion(db: DB): number {
  return (db.prepare('PRAGMA user_version').get() as unknown as { user_version: number }).user_version;
}

function migrate(db: DB): void {
  db.exec(SCHEMA_V0);
  const current = schemaVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(`O banco usa o schema v${current}, mais novo que o suportado (v${SCHEMA_VERSION}).`);
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    transaction(db, () => {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    });
  }
}

export function openDatabase(path: string): DB {
  const onDisk = path !== ':memory:';
  if (onDisk) {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(path);
  // Conversations are stored in plain text: restrict the file to the current user. SQLite creates
  // the -wal/-shm files with the same permissions as the database file.
  if (onDisk) chmodSync(path, 0o600);
  // secure_delete overwrites deleted content in the file instead of leaving it in free pages.
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
  migrate(db);
  return db;
}

export function transaction<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const now = () => new Date().toISOString();
