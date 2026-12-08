// sqlite-store.ts: THE SHIM. The one place the daemon touches core's tables (`indexing_jobs`, and the document text in
// `oracle_fts`). It runs the same statements as core's src/indexer/jobs.ts (enqueue, claim with lease and backoff, done,
// error, prune, counts) and src/search/fts-lookup.ts (FTS_CONTENT_BY_ID), as plain SQL so the plugin needs no drizzle and
// no core source. tests/parity-jobs.test.ts runs both against the same rows and fails if core's rules move.
// Sunset: replaced by the host indexing API (#3153: enqueue today; claim/done/fail/list/depth/prune still to be asked for).
import { Database } from 'bun:sqlite';
import type { ClaimedJob, EnqueuedJob, IndexingJobRow, IndexingStore, JobFilter, Models } from './store.ts';

/** The numbers core's jobs.ts uses. A parity test compares them with core's exports. */
export const LEASE_MS = 10 * 60_000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 60 * 60_000;
export const MAX_ATTEMPTS = 5;
export const CANCELLED = 'cancelled by CLI';
export const DONE_KEEP_MS = 7 * 24 * 60 * 60_000;

/** Copy of core's FTS_CONTENT_BY_ID: the unsegmented original by index (Thai text is segmented in oracle_fts itself). */
export const FTS_CONTENT_BY_ID = 'SELECT COALESCE((SELECT o.content FROM oracle_document_content o WHERE o.id = c0), c1) AS content, c2 AS concepts FROM oracle_fts_content WHERE c0 = ?';
const FTS_FALLBACK_BY_ID = 'SELECT c1 AS content, c2 AS concepts FROM oracle_fts_content WHERE c0 = ?';

const RUNNABLE = `(status = 'pending'
  OR (status = 'claimed' AND claimed_at <= $lease AND attempts < $max)
  OR (status = 'error' AND attempts >= 1 AND attempts < $max AND coalesce(error, '') <> $cancelled
      AND finished_at + min($base * (1 << (attempts - 1)), $cap) <= $now))`;

function jobId(modelKey: string): string {
  return `idx-${Date.now()}-${modelKey.replace(/[^a-z0-9]/gi, '')}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Open oracle.db read-write without creating it (a wrong path must not make an empty database), WAL and a busy timeout. */
export function openDb(path: string): Database {
  const db = new Database(path, { readwrite: true, create: false });
  db.exec('PRAGMA journal_mode = WAL'); // core and the daemon both write oracle.db: readers must not block the writer
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function createSqliteStore(db: Database): IndexingStore {
  const hasOriginals = () => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'oracle_document_content'").get();
  let textSql: string | undefined;

  return {
    enqueue({ docId, modelKey, models }: { docId: string; modelKey?: string; models: Models }): EnqueuedJob[] {
      const targets = modelKey ? (models[modelKey] ? [[modelKey, models[modelKey].collection]] : []) : Object.entries(models).map(([k, m]) => [k, m.collection]);
      const insert = db.prepare("INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, attempts) VALUES (?, ?, ?, ?, 'pending', 0)");
      return targets.map(([key, collection]) => {
        const id = jobId(key);
        insert.run(id, docId, key, collection);
        return { id, docId, modelKey: key, collection };
      });
    },

    claim(modelKey: string, now = Date.now()): ClaimedJob | null {
      const p = { $lease: now - LEASE_MS, $max: MAX_ATTEMPTS, $cancelled: CANCELLED, $base: BACKOFF_BASE_MS, $cap: BACKOFF_MAX_MS, $now: now };
      // Dead-sweep: a claim whose lease ran out on its last attempt is closed as an error, so it shows up as dead.
      db.query(`UPDATE indexing_jobs SET status = 'error', error = 'lease expired on the last attempt', finished_at = $now
                WHERE model_key = $model AND status = 'claimed' AND claimed_at <= $lease AND attempts >= $max`).run({ $now: now, $model: modelKey, $lease: p.$lease, $max: MAX_ATTEMPTS });
      const row = db.query(`UPDATE indexing_jobs SET status = 'claimed', claimed_at = $now, attempts = attempts + 1
        WHERE id IN (SELECT id FROM indexing_jobs WHERE model_key = $model AND ${RUNNABLE} ORDER BY created_at ASC LIMIT 1)
        RETURNING id, doc_id AS docId, model_key AS modelKey, collection, claimed_at AS claimedAt, attempts`)
        .get({ ...p, $model: modelKey }) as ClaimedJob | null;
      return row && row.claimedAt !== null ? row : null;
    },

    done: (id, claimedAt) => finish(db, id, claimedAt, 'done', null),
    fail: (id, error, claimedAt) => finish(db, id, claimedAt, 'error', error),

    queueDepth(): Record<string, number> {
      // Only pending and claimed rows count, so this reads the partial index (status IN ('pending','claimed')) and never the done rows.
      const rows = db.query("SELECT model_key, count(*) AS n FROM indexing_jobs WHERE status IN ('pending', 'claimed') GROUP BY model_key ORDER BY model_key").all() as Array<{ model_key: string; n: number }>;
      return Object.fromEntries(rows.map((r) => [r.model_key, r.n]));
    },

    list({ status, modelKey, limit }: JobFilter): IndexingJobRow[] {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (status) { where.push('status = ?'); params.push(status); }
      if (modelKey) { where.push('model_key = ?'); params.push(modelKey); }
      params.push(limit);
      return db.query(`SELECT id, doc_id, model_key, collection, status, attempts, created_at, claimed_at, finished_at, error
        FROM indexing_jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT ?`).all(...params) as IndexingJobRow[];
    },

    prune(now = Date.now(), keepMs = DONE_KEEP_MS): number {
      return db.query("DELETE FROM indexing_jobs WHERE status = 'done' AND finished_at < ? RETURNING id").all(now - keepMs).length;
    },

    docText(docId: string): string | null {
      textSql ??= hasOriginals() ? FTS_CONTENT_BY_ID : FTS_FALLBACK_BY_ID;
      return (db.query(textSql).get(docId) as { content: string } | null)?.content ?? null;
    },

    hasActiveJob: (docId) => !!db.query("SELECT 1 FROM indexing_jobs WHERE doc_id = ? AND status IN ('pending', 'claimed') LIMIT 1").get(docId),

    learningIds: (sourceFile) => (db.query("SELECT id FROM oracle_documents WHERE source_file = ? AND type = 'learning' AND superseded_at IS NULL").all(sourceFile) as Array<{ id: string }>).map((r) => r.id),

    close: () => db.close(),
  };
}

function finish(db: Database, id: string, claimedAt: number | undefined, status: 'done' | 'error', error: string | null): boolean {
  const guard = claimedAt === undefined ? 'id = $id' : "id = $id AND status = 'claimed' AND claimed_at = $claimedAt";
  const params: Record<string, string | number | null> = { $id: id, $status: status, $error: error, $now: Date.now() };
  if (claimedAt !== undefined) params.$claimedAt = claimedAt;
  return db.query(`UPDATE indexing_jobs SET status = $status, error = $error, finished_at = $now WHERE ${guard} RETURNING id`).all(params as never).length > 0;
}
