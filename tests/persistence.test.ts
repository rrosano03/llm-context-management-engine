import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { SCHEMA_VERSION, openDatabase, schemaVersion } from '../src/db/database';
import { createService, tempDbPath } from './helpers';

describe('persistência: schema, migração e privacidade', () => {
  it('migra um banco criado antes das migrações (v0) sem perder dados', () => {
    const path = tempDbPath();
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, profile TEXT,
        strategy TEXT NOT NULL CHECK (strategy IN ('full','sliding','token','summary')), summary TEXT,
        summarized_until_id INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user','assistant')), content TEXT NOT NULL, tokens INTEGER NOT NULL,
        prompt_tokens INTEGER, completion_tokens INTEGER, created_at TEXT NOT NULL);
      CREATE TABLE compressions (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        messages_compressed INTEGER NOT NULL, tokens_before INTEGER NOT NULL, tokens_after INTEGER NOT NULL,
        summarized_until_id INTEGER NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO sessions VALUES ('11111111-1111-4111-8111-111111111111', 't', NULL, 'summary', 'resumo', 2, 'x', 'x');
      INSERT INTO compressions (session_id, messages_compressed, tokens_before, tokens_after, summarized_until_id, created_at)
        VALUES ('11111111-1111-4111-8111-111111111111', 2, 10, 5, 2, 'x');
    `);
    legacy.close();

    const db = openDatabase(path);
    assert.equal(schemaVersion(db), SCHEMA_VERSION);
    db.close();

    const service = createService({ dbPath: path });
    const [event] = service.compressions.list('11111111-1111-4111-8111-111111111111');
    assert.equal(event.messagesCompressed, 2);
    assert.equal(event.summaryClipped, false);
    assert.equal(service.getSession('11111111-1111-4111-8111-111111111111').summary, 'resumo');
    service.close();
  });

  it('configura espera por lock (busy_timeout), WAL, chaves estrangeiras e secure_delete', () => {
    const db = openDatabase(tempDbPath());
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
    assert.equal(pragma('busy_timeout'), 5000);
    assert.equal(pragma('journal_mode'), 'wal');
    assert.equal(pragma('foreign_keys'), 1);
    assert.equal(pragma('secure_delete'), 1);
    db.close();
  });

  it('cria o banco com permissão restrita ao usuário (0600)', async () => {
    const path = tempDbPath();
    const service = createService({ dbPath: path });
    const session = service.startSession();
    await service.send(session.id, 'Olá');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    service.close();
  });

  it('apaga a sessão e, em cascata, mensagens, compressões e registros de uso', async () => {
    const service = createService();
    const session = service.startSession({ strategy: 'summary' });
    for (let i = 0; i < 5; i++) await service.send(session.id, `Mensagem longa ${'conteúdo '.repeat(40)}`);
    assert.ok(service.compressions.list(session.id).length > 0);
    assert.equal(service.deleteSession(session.id), true);
    assert.equal(service.messages.count(session.id), 0);
    assert.equal(service.compressions.list(session.id).length, 0);
    assert.equal(service.usage.list(session.id).length, 0);
    assert.equal(service.listSessions().length, 0);
  });

  it('o conteúdo apagado não fica legível no arquivo do banco (secure_delete + checkpoint do WAL) (N-05)', async () => {
    const path = tempDbPath();
    const service = createService({ dbPath: path });
    const session = service.startSession();
    const marker = 'MARCADOR-UNICO-QUE-DEVE-SUMIR-7f3a';
    await service.send(session.id, `Texto com ${marker}`);
    service.deleteSession(session.id);
    service.close();
    for (const file of [path, `${path}-wal`]) {
      if (existsSync(file)) assert.ok(!readFileSync(file).includes(Buffer.from(marker)), file);
    }
  });

  it('prefixo de sessão ambíguo gera erro claro', () => {
    const service = createService();
    const ids = ['abcd1111-1111-4111-8111-111111111111', 'abcd2222-2222-4222-8222-222222222222'];
    for (let i = 0; i < ids.length; i++) service.sessions.create({ strategy: 'full' });
    const db = (service as unknown as { db: DatabaseSync }).db;
    const rows = db.prepare('SELECT id FROM sessions').all() as { id: string }[];
    rows.forEach((row, i) => db.prepare('UPDATE sessions SET id = ? WHERE id = ?').run(ids[i], row.id));
    assert.throws(() => service.resumeSession('abcd'), /corresponde a 2 sessões/);
    assert.equal(service.resumeSession('abcd1').id, ids[0]);
  });
});
