// Port of core's jobs.test.ts, jobs-lease.test.ts and jobs-prune.test.ts (enqueue, claim, lease, backoff, dead-sweep, done,
// error, prune) over the plugin's SQL shim. The bodies are core's own; only the names are wrapped onto the store.
import { describe, it, test, expect, beforeEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { BACKOFF_BASE_MS, DONE_KEEP_MS, LEASE_MS, MAX_ATTEMPTS, createSqliteStore } from '../sqlite-store.ts';
import { freshDb } from './helpers.ts';

const MODELS = {
  'bge-m3': { collection: 'oracle_knowledge_bge_m3' },
  qwen3: { collection: 'oracle_knowledge_qwen3' },
  nomic: { collection: 'oracle_knowledge' },
};
type Db = Database;
const enqueueIndexJob = (db: Db, o: Parameters<ReturnType<typeof createSqliteStore>['enqueue']>[0]) => createSqliteStore(db).enqueue(o);
const claimNextJob = (db: Db, model: string, now?: number) => createSqliteStore(db).claim(model, now);
const markJobDone = (db: Db, id: string, claimedAt?: number) => createSqliteStore(db).done(id, claimedAt);
const markJobError = (db: Db, id: string, error: string, claimedAt?: number) => createSqliteStore(db).fail(id, error, claimedAt);
const pruneFinishedJobs = (db: Db, now?: number, keep?: number) => createSqliteStore(db).prune(now, keep);
const queue = () => freshDb();
const add = (db: Db, id: string, status: string, finishedAt: number | null, docId = 'd1') =>
  db.prepare('INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, finished_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, docId, 'm', 'c', status, finishedAt);
const ids = (db: Db) => (db.prepare('SELECT id FROM indexing_jobs ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);

describe('enqueueIndexJob', () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  it('enqueues one row per registered model when modelKey omitted', () => {
    const jobs = enqueueIndexJob(db, { docId: 'doc-1', models: MODELS });
    expect(jobs).toHaveLength(3);
    expect(jobs.map((j) => j.modelKey).sort()).toEqual(['bge-m3', 'nomic', 'qwen3']);
    expect(jobs.every((j) => j.docId === 'doc-1')).toBe(true);
    expect(jobs.find((j) => j.modelKey === 'bge-m3')!.collection).toBe('oracle_knowledge_bge_m3');
  });

  it('enqueues exactly one row when modelKey specified', () => {
    const jobs = enqueueIndexJob(db, { docId: 'doc-1', modelKey: 'bge-m3', models: MODELS });
    expect(jobs).toHaveLength(1);
    expect(jobs[0].modelKey).toBe('bge-m3');
  });

  it('returns empty array for unknown modelKey (no insert)', () => {
    const jobs = enqueueIndexJob(db, { docId: 'doc-1', modelKey: 'nonexistent', models: MODELS });
    expect(jobs).toEqual([]);
    const count = db.query('SELECT COUNT(*) as c FROM indexing_jobs').get() as { c: number };
    expect(count.c).toBe(0);
  });

  it('generates unique job ids even across rapid calls for the same doc/model', () => {
    const a = enqueueIndexJob(db, { docId: 'doc-1', modelKey: 'bge-m3', models: MODELS });
    const b = enqueueIndexJob(db, { docId: 'doc-1', modelKey: 'bge-m3', models: MODELS });
    expect(a[0].id).not.toBe(b[0].id);
  });
});

describe('claimNextJob', () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  it('returns null when queue empty for the model', () => {
    expect(claimNextJob(db, 'bge-m3')).toBeNull();
  });

  it('claims the oldest pending job for a model', () => {
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    enqueueIndexJob(db, { docId: 'doc-B', modelKey: 'bge-m3', models: MODELS });
    const first = claimNextJob(db, 'bge-m3');
    expect(first?.docId).toBe('doc-A');
    const second = claimNextJob(db, 'bge-m3');
    expect(second?.docId).toBe('doc-B');
    expect(claimNextJob(db, 'bge-m3')).toBeNull();
  });

  it('does not return jobs of other models', () => {
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'qwen3', models: MODELS });
    const claimed = claimNextJob(db, 'bge-m3');
    expect(claimed?.modelKey).toBe('bge-m3');
    expect(claimNextJob(db, 'bge-m3')).toBeNull();
    expect(claimNextJob(db, 'qwen3')?.modelKey).toBe('qwen3');
  });

  it('increments attempts on claim', () => {
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    const claimed = claimNextJob(db, 'bge-m3');
    const row = db.query('SELECT attempts FROM indexing_jobs WHERE id = ?').get(claimed!.id) as { attempts: number };
    expect(row.attempts).toBe(1);
  });

  it('does not re-claim already-claimed jobs', () => {
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    const first = claimNextJob(db, 'bge-m3');
    expect(first).not.toBeNull();
    const second = claimNextJob(db, 'bge-m3');
    expect(second).toBeNull();  // already claimed, not re-claimed
  });
});

describe('markJobDone', () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  it('sets status to done and finished_at, clears error', () => {
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    const job = claimNextJob(db, 'bge-m3')!;
    markJobDone(db, job.id);
    const row = db.query('SELECT status, finished_at, error FROM indexing_jobs WHERE id = ?').get(job.id) as { status: string; finished_at: number; error: string | null };
    expect(row.status).toBe('done');
    expect(row.finished_at).toBeGreaterThan(0);
    expect(row.error).toBeNull();
  });
});

describe('markJobError', () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });

  it('preserves row, sets status=error and stores message', () => {
    enqueueIndexJob(db, { docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    const job = claimNextJob(db, 'bge-m3')!;
    markJobError(db, job.id, 'Ollama timeout after 30s');
    const row = db.query('SELECT status, error FROM indexing_jobs WHERE id = ?').get(job.id) as { status: string; error: string };
    expect(row.status).toBe('error');
    expect(row.error).toBe('Ollama timeout after 30s');
  });
});


describe('plug-and-play invariant — adding a model never disturbs other models', () => {
  it('enqueues for newly-added model on next call without touching prior rows', () => {
    const db = freshDb();
    const initialModels = { 'bge-m3': { collection: 'oracle_knowledge_bge_m3' } };
    enqueueIndexJob(db, { docId: 'doc-A', models: initialModels });

    const initialCount = db.query('SELECT COUNT(*) as c FROM indexing_jobs').get() as { c: number };
    expect(initialCount.c).toBe(1);

    // Now operator adds qwen3 to vector-server.json — simulate by passing larger registry
    const expandedModels = {
      'bge-m3': { collection: 'oracle_knowledge_bge_m3' },
      qwen3: { collection: 'oracle_knowledge_qwen3' },
    };
    enqueueIndexJob(db, { docId: 'doc-B', models: expandedModels });

    // doc-B got 2 rows (one per model), doc-A still has its original 1 row, untouched
    const finalRows = db.query('SELECT doc_id, model_key FROM indexing_jobs ORDER BY doc_id, model_key').all() as Array<{ doc_id: string; model_key: string }>;
    expect(finalRows).toHaveLength(3);
    expect(finalRows[0]).toEqual({ doc_id: 'doc-A', model_key: 'bge-m3' });
    expect(finalRows[1]).toEqual({ doc_id: 'doc-B', model_key: 'bge-m3' });
    expect(finalRows[2]).toEqual({ doc_id: 'doc-B', model_key: 'qwen3' });
  });
});


describe('lease + backoff', () => {
  let db: Database;
  beforeEach(() => { db = freshDb(); });
  const T = 1_800_000_000_000;

  it('expired lease is re-claimed; stale worker cannot overwrite', () => {
    enqueueIndexJob(db, { docId: 'd1', modelKey: 'bge-m3', models: MODELS });
    const a = claimNextJob(db, 'bge-m3', T)!;
    expect(claimNextJob(db, 'bge-m3', T + LEASE_MS - 1)).toBeNull();
    const b = claimNextJob(db, 'bge-m3', T + LEASE_MS)!;
    expect(b.id).toBe(a.id);
    expect(b.attempts).toBe(2);
    expect(markJobDone(db, a.id, a.claimedAt)).toBe(false); // lease lost
    expect(markJobDone(db, b.id, b.claimedAt)).toBe(true);
  });

  it('error retries after exponential backoff, dead at MAX_ATTEMPTS', () => {
    enqueueIndexJob(db, { docId: 'd1', modelKey: 'bge-m3', models: MODELS });
    let now = T;
    for (let n = 1; n <= MAX_ATTEMPTS; n++) {
      const j = claimNextJob(db, 'bge-m3', now)!;
      expect(j.attempts).toBe(n);
      markJobError(db, j.id, 'boom', j.claimedAt);
      const fin = db.query<{ f: number }, []>('SELECT finished_at f FROM indexing_jobs').get()!.f;
      const wait = Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), 60 * 60_000);
      expect(claimNextJob(db, 'bge-m3', fin + wait - 1)).toBeNull();
      now = fin + wait;
    }
    expect(claimNextJob(db, 'bge-m3', now + 10 * 60 * 60_000)).toBeNull(); // dead
  });

  it('CLI-cancelled rows are never retried', () => {
    enqueueIndexJob(db, { docId: 'd1', modelKey: 'bge-m3', models: MODELS });
    db.run(`UPDATE indexing_jobs SET status='error', attempts=1, finished_at=0, error='cancelled by CLI'`);
    expect(claimNextJob(db, 'bge-m3', T)).toBeNull();
  });
});

describe('dead-sweep', () => {
  it('a claim whose lease expired on the last attempt is closed as an error, not left claimed', () => {
    const db = freshDb();
    const T0 = 1_800_000_000_000;
    enqueueIndexJob(db, { docId: 'd9', modelKey: 'bge-m3', models: MODELS });
    db.run(`UPDATE indexing_jobs SET status='claimed', claimed_at=${T0}, attempts=${MAX_ATTEMPTS}`);
    expect(claimNextJob(db, 'bge-m3', T0 + LEASE_MS)).toBeNull();
    const row = db.query<{ status: string; error: string }, []>('SELECT status, error FROM indexing_jobs').get()!;
    expect(row).toEqual({ status: 'error', error: 'lease expired on the last attempt' });
  });
});

describe('pruneFinishedJobs', () => {
  test('removes done jobs older than the keep window and nothing else', () => {
    const db = queue();
    const now = 10 * DONE_KEEP_MS;
    add(db, 'old-done', 'done', now - DONE_KEEP_MS - 1);
    add(db, 'new-done', 'done', now - DONE_KEEP_MS + 1);
    add(db, 'old-error', 'error', now - 5 * DONE_KEEP_MS);
    add(db, 'pending', 'pending', null);
    expect(pruneFinishedJobs(db, now)).toBe(1);
    expect(ids(db)).toEqual(['new-done', 'old-error', 'pending']);
    expect(pruneFinishedJobs(db, now)).toBe(0);
  });
});

