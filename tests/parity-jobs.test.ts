// The SQL shim against core's own src/indexer/jobs.ts, on identical rows. Needs ARRA_CORE_SRC (arra's src/ folder); skips without.
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { createSqliteStore, FTS_CONTENT_BY_ID, LEASE_MS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, MAX_ATTEMPTS, DONE_KEEP_MS } from '../sqlite-store.ts';
import { CORE, MODELS, freshDb, insertJob } from './helpers.ts';

const core = CORE ? await import(join(CORE, 'indexer', 'jobs.ts')) : undefined;
const fts = CORE ? await import(join(CORE, 'search', 'fts-lookup.ts')) : undefined;
const suite = CORE ? describe : describe.skip;
const T = 1_800_000_000_000;

const dump = (db: Database) => JSON.stringify(db.query('SELECT * FROM indexing_jobs ORDER BY id').all());

/** Rows that exercise every branch of claim: pending, expired claim, fresh claim, error before/after backoff, cancelled, dead. */
function seed(db: Database) {
  insertJob(db, { id: 'a-pending-old', created_at: T - 900 });
  insertJob(db, { id: 'b-pending-new', created_at: T - 100 });
  insertJob(db, { id: 'c-claimed-expired', status: 'claimed', attempts: 2, claimed_at: T - LEASE_MS - 5, created_at: T - 800 });
  insertJob(db, { id: 'd-claimed-fresh', status: 'claimed', attempts: 1, claimed_at: T - 1000, created_at: T - 700 });
  insertJob(db, { id: 'e-claimed-dead', status: 'claimed', attempts: MAX_ATTEMPTS, claimed_at: T - LEASE_MS - 5, created_at: T - 600 });
  insertJob(db, { id: 'f-error-ready', status: 'error', attempts: 2, finished_at: T - BACKOFF_BASE_MS * 2, error: 'boom', created_at: T - 500 });
  insertJob(db, { id: 'g-error-waiting', status: 'error', attempts: 3, finished_at: T - 1000, error: 'boom', created_at: T - 400 });
  insertJob(db, { id: 'h-error-cancelled', status: 'error', attempts: 1, finished_at: 0, error: 'cancelled by CLI', created_at: T - 300 });
  insertJob(db, { id: 'i-error-final', status: 'error', attempts: MAX_ATTEMPTS, finished_at: 0, error: 'boom', created_at: T - 200 });
  insertJob(db, { id: 'j-other-model', model_key: 'qwen3', collection: MODELS.qwen3.collection, created_at: T - 950 });
  insertJob(db, { id: 'k-done-old', status: 'done', finished_at: T - DONE_KEEP_MS - 1 });
  insertJob(db, { id: 'l-done-new', status: 'done', finished_at: T - 10 });
}

suite('against core jobs.ts', () => {
  test('the numbers and the document-text SQL are core\'s', () => {
    expect({ LEASE_MS, BACKOFF_BASE_MS, BACKOFF_MAX_MS, MAX_ATTEMPTS, DONE_KEEP_MS }).toEqual({
      LEASE_MS: core.LEASE_MS, BACKOFF_BASE_MS: core.BACKOFF_BASE_MS, BACKOFF_MAX_MS: core.BACKOFF_MAX_MS, MAX_ATTEMPTS: core.MAX_ATTEMPTS, DONE_KEEP_MS: core.DONE_KEEP_MS,
    });
    expect(FTS_CONTENT_BY_ID).toBe(fts.FTS_CONTENT_BY_ID);
  });

  test('claim, done, error and the dead-sweep: same job, same table, step by step, until the queue is dry', () => {
    const a = freshDb(); const b = freshDb();
    seed(a); seed(b);
    const store = createSqliteStore(b);
    let now = T;
    for (let step = 0; step < 14; step++) {
      for (const model of ['bge-m3', 'qwen3']) {
        const want = core.claimNextJob(a, model, now);
        const got = store.claim(model, now);
        expect(got).toEqual(want);
        expect(dump(b)).toBe(dump(a));
        if (!want) continue;
        // alternate outcomes: finish, fail, or leave claimed (its lease then runs out)
        if (step % 3 === 0) { core.markJobDone(a, want.id, want.claimedAt); store.done(want.id, want.claimedAt); }
        else if (step % 3 === 1) { core.markJobError(a, want.id, 'x', want.claimedAt); store.fail(want.id, 'x', want.claimedAt); }
        // done/fail stamp the real clock; pin it on the row just finished so the two tables can be compared
        for (const db of [a, b]) db.exec(`UPDATE indexing_jobs SET finished_at = ${now} WHERE id = '${want.id}' AND status IN ('done', 'error')`);
      }
      now += step % 2 ? LEASE_MS : BACKOFF_BASE_MS * 4;
    }
  });

  test('a lost lease is refused the same way', () => {
    const a = freshDb(); const b = freshDb();
    insertJob(a, { id: 'j', status: 'claimed', claimed_at: 100, attempts: 1 }); insertJob(b, { id: 'j', status: 'claimed', claimed_at: 100, attempts: 1 });
    const store = createSqliteStore(b);
    expect([store.done('j', 99), store.fail('j', 'e', 99), store.done('j', 100)]).toEqual([core.markJobDone(a, 'j', 99), core.markJobError(a, 'j', 'e', 99), core.markJobDone(a, 'j', 100)]);
  });

  test('prune removes the same rows; queueDepth equals core\'s pending+claimed counts', () => {
    const a = freshDb(); const b = freshDb();
    seed(a); seed(b);
    const store = createSqliteStore(b);
    const depth: Record<string, number> = {};
    for (const row of core.jobsByStatus(a)) if (row.status === 'pending' || row.status === 'claimed') depth[row.model_key] = (depth[row.model_key] || 0) + row.count;
    expect(store.queueDepth()).toEqual(depth);
    expect(store.prune(T)).toBe(core.pruneFinishedJobs(a, T));
    expect(dump(b)).toBe(dump(a));
  });

  test('enqueue: same rows for one model and for all, an unknown model queues nothing', () => {
    const a = freshDb(); const b = freshDb();
    const store = createSqliteStore(b);
    const norm = (jobs: Array<{ id: string }>) => jobs.map((j) => ({ ...j, id: j.id.replace(/^idx-\d+-(.*)-[a-z0-9]+$/, 'idx-N-$1-R') }));
    for (const opts of [{ docId: 'd1', models: MODELS }, { docId: 'd2', modelKey: 'qwen3', models: MODELS }, { docId: 'd3', modelKey: 'nope', models: MODELS }]) {
      expect(norm(store.enqueue(opts))).toEqual(norm(core.enqueueIndexJob(a, opts)));
    }
    const rows = (db: Database) => (db.query('SELECT doc_id, model_key, collection, status, attempts, claimed_at, finished_at, error FROM indexing_jobs ORDER BY doc_id, model_key').all());
    expect(rows(b)).toEqual(rows(a));
  });
});
