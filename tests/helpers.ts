// Shared fixtures. Every database here is :memory: or under a temp folder (setup.ts); none is arra's real one.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createSqliteStore } from '../sqlite-store.ts';

export const MODELS = {
  'bge-m3': { collection: 'oracle_knowledge_bge_m3' },
  qwen3: { collection: 'oracle_knowledge_qwen3' },
};

export const JOBS_SQL = `
CREATE TABLE indexing_jobs (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  model_key TEXT NOT NULL,
  collection TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')*1000),
  claimed_at INTEGER,
  finished_at INTEGER,
  error TEXT
);
CREATE INDEX idx_indexing_jobs_pending ON indexing_jobs (status, model_key, created_at) WHERE status IN ('pending','claimed');`;

/** The document side: oracle_documents, the FTS mirror and the originals table (what docText and the learn watcher read). */
export const DOCS_SQL = `
CREATE TABLE oracle_documents (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, source_file TEXT NOT NULL, concepts TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, indexed_at INTEGER NOT NULL,
  superseded_by TEXT, superseded_at INTEGER, superseded_reason TEXT, origin TEXT, project TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default', created_by TEXT, usage_count INTEGER NOT NULL DEFAULT 0, last_accessed_at INTEGER
);
CREATE VIRTUAL TABLE oracle_fts USING fts5(id UNINDEXED, content, concepts, tokenize='porter unicode61');
CREATE TABLE oracle_document_content (id TEXT PRIMARY KEY NOT NULL, content TEXT NOT NULL);`;

export function freshDb(docs = false): Database {
  const db = new Database(':memory:');
  db.exec(JOBS_SQL);
  if (docs) db.exec(DOCS_SQL);
  return db;
}

export function freshStore(docs = false) {
  const db = freshDb(docs);
  return { db, store: createSqliteStore(db) };
}

/** Insert a row with every column explicit (so two stores can be given identical rows). */
export function insertJob(db: Database, job: Partial<Record<'id' | 'doc_id' | 'model_key' | 'collection' | 'status' | 'attempts' | 'created_at' | 'claimed_at' | 'finished_at' | 'error', string | number | null>>): void {
  const row = { id: 'j', doc_id: 'd', model_key: 'bge-m3', collection: MODELS['bge-m3'].collection, status: 'pending', attempts: 0, created_at: 1, claimed_at: null, finished_at: null, error: null, ...job };
  db.query('INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, attempts, created_at, claimed_at, finished_at, error) VALUES ($id, $doc_id, $model_key, $collection, $status, $attempts, $created_at, $claimed_at, $finished_at, $error)')
    .run(Object.fromEntries(Object.entries(row).map(([k, v]) => [`$${k}`, v])) as never);
}

export function tempDir(prefix = 'indexer-daemon-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A real database FILE with the jobs table, in a temp folder. */
export function tempDbFile(rows: number, docs = false): string {
  const file = path.join(tempDir(), 'oracle.db');
  const db = new Database(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(JOBS_SQL + (docs ? DOCS_SQL : ''));
  for (let i = 0; i < rows; i++) insertJob(db, { id: `p${i}`, doc_id: `doc-${i}`, created_at: i + 1 });
  db.close();
  return file;
}

/** arra's src/ folder, when given (ARRA_CORE_SRC) and recent enough to hold the daemon routes; the parity suites skip without it. */
export function findCoreSrc(): string | undefined {
  const dir = process.env.ARRA_CORE_SRC;
  return dir && fs.existsSync(path.join(dir, 'routes', 'indexer-daemon', 'index.ts')) ? dir : undefined;
}
export const CORE = findCoreSrc();
