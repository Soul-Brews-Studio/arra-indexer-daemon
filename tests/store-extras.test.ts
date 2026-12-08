// What the shim adds beyond core's jobs.ts: depth, list, document text, the learn watcher's two lookups, opening the database.
import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { createSqliteStore, openDb } from '../sqlite-store.ts';
import { MODELS, freshDb, insertJob, tempDbFile, tempDir } from './helpers.ts';

describe('queueDepth', () => {
  test('counts pending and claimed per model, not done or error', () => {
    const db = freshDb();
    insertJob(db, { id: 'a', status: 'pending' });
    insertJob(db, { id: 'b', status: 'claimed' });
    insertJob(db, { id: 'c', status: 'done' });
    insertJob(db, { id: 'd', status: 'error' });
    insertJob(db, { id: 'e', model_key: 'qwen3', status: 'pending' });
    expect(createSqliteStore(db).queueDepth()).toEqual({ 'bge-m3': 2, qwen3: 1 });
  });

  test('reads the partial index, never the done rows (a 524k-row queue answers /health inside the loader\'s 500 ms)', () => {
    const plan = freshDb().query("EXPLAIN QUERY PLAN SELECT model_key, count(*) FROM indexing_jobs WHERE status IN ('pending', 'claimed') GROUP BY model_key").all().map((r) => JSON.stringify(r)).join(' ');
    expect(plan).toContain('idx_indexing_jobs_pending');
  });
});

describe('list', () => {
  test('newest first, filtered, limited', () => {
    const db = freshDb();
    for (let i = 1; i <= 4; i++) insertJob(db, { id: `j${i}`, created_at: i, status: i % 2 ? 'pending' : 'done' });
    const store = createSqliteStore(db);
    expect(store.list({ limit: 100 }).map((r) => r.id)).toEqual(['j4', 'j3', 'j2', 'j1']);
    expect(store.list({ status: 'pending', limit: 100 }).map((r) => r.id)).toEqual(['j3', 'j1']);
    expect(store.list({ limit: 1 }).map((r) => r.id)).toEqual(['j4']);
    expect(store.list({ modelKey: 'qwen3', limit: 5 })).toEqual([]);
  });
});

describe('done / fail lease guard', () => {
  test('a worker that lost its lease cannot finish the row; one that kept it can', () => {
    const db = freshDb();
    insertJob(db, { id: 'j', status: 'claimed', claimed_at: 100, attempts: 1 });
    const store = createSqliteStore(db);
    expect(store.done('j', 99)).toBe(false);
    expect(store.fail('j', 'x', 99)).toBe(false);
    expect((db.query('SELECT status FROM indexing_jobs').get() as { status: string }).status).toBe('claimed');
    expect(store.done('j', 100)).toBe(true);
  });
});

describe('docText', () => {
  test('returns the unsegmented original when there is one, else the FTS text, else null', () => {
    const db = freshDb(true);
    db.exec(`INSERT INTO oracle_fts (id, content, concepts) VALUES ('d1', 'ภาษา ไทย', 'a'), ('d2', 'plain text', 'b')`);
    db.exec(`INSERT INTO oracle_document_content (id, content) VALUES ('d1', 'ภาษาไทย')`);
    const store = createSqliteStore(db);
    expect(store.docText('d1')).toBe('ภาษาไทย');
    expect(store.docText('d2')).toBe('plain text');
    expect(store.docText('gone')).toBeNull();
  });

  test('works on a database that has no originals table', () => {
    const db = freshDb(true);
    db.exec('DROP TABLE oracle_document_content');
    db.exec(`INSERT INTO oracle_fts (id, content, concepts) VALUES ('d2', 'plain text', 'b')`);
    expect(createSqliteStore(db).docText('d2')).toBe('plain text');
  });
});

describe('learn watcher lookups', () => {
  test('hasActiveJob: pending or claimed counts, done does not', () => {
    const db = freshDb();
    insertJob(db, { id: 'a', doc_id: 'p', status: 'pending' });
    insertJob(db, { id: 'b', doc_id: 'c', status: 'claimed' });
    insertJob(db, { id: 'c', doc_id: 'd', status: 'done' });
    const store = createSqliteStore(db);
    expect([store.hasActiveJob('p'), store.hasActiveJob('c'), store.hasActiveJob('d'), store.hasActiveJob('x')]).toEqual([true, true, false, false]);
  });

  test('learningIds: live learning documents of one source file', () => {
    const db = freshDb(true);
    const add = db.prepare("INSERT INTO oracle_documents (id, type, source_file, concepts, created_at, updated_at, indexed_at, superseded_at) VALUES (?, ?, ?, '[]', 0, 0, 0, ?)");
    add.run('l1', 'learning', 'ψ/learn/a.md', null);
    add.run('l2', 'learning', 'ψ/learn/a.md', 5);
    add.run('r1', 'retro', 'ψ/learn/a.md', null);
    add.run('l3', 'learning', 'ψ/learn/b.md', null);
    expect(createSqliteStore(db).learningIds('ψ/learn/a.md')).toEqual(['l1']);
  });
});

describe('enqueue', () => {
  test('writes the columns core writes: pending, 0 attempts, the model\'s collection, a DB-default created_at', () => {
    const db = freshDb();
    const [job] = createSqliteStore(db).enqueue({ docId: 'd', modelKey: 'qwen3', models: MODELS });
    expect(job.id).toMatch(/^idx-\d+-qwen3-[a-z0-9]+$/);
    const row = db.query('SELECT * FROM indexing_jobs').get() as Record<string, unknown>;
    expect(row).toMatchObject({ doc_id: 'd', model_key: 'qwen3', collection: MODELS.qwen3.collection, status: 'pending', attempts: 0, claimed_at: null, finished_at: null, error: null });
    expect(typeof row.created_at).toBe('number');
  });
});

describe('openDb', () => {
  test('opens an existing file in WAL with a busy timeout, and does not create a missing one', () => {
    const file = tempDbFile(2);
    const db = openDb(file);
    expect((db.query('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe('wal');
    expect((db.query('PRAGMA busy_timeout').get() as { timeout: number }).timeout).toBe(5000);
    db.close();
    const missing = path.join(tempDir(), 'nope.db');
    expect(() => openDb(missing)).toThrow();
  });
});
