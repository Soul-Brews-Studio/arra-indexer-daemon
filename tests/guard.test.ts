// THE GUARD. The live queue holds 524,191 pending bge-m3 jobs from 2026-08-20; nothing may start embedding them. With
// claim off the daemon serves its API and touches no job. All databases here are :memory: or temp files.
import { afterEach, describe, expect, test } from 'bun:test';
import { createDaemon, type DaemonOptions, type VectorBackend } from '../daemon.ts';
import { createSqliteStore } from '../sqlite-store.ts';
import { MODELS, freshDb, insertJob, tempDir } from './helpers.ts';

const quiet = { log: () => {}, warn: () => {} };
const daemons: Array<ReturnType<typeof createDaemon>> = [];
afterEach(async () => { for (const d of daemons.splice(0)) await d.shutdown(10); });

function setup(claim: unknown, extra: Partial<DaemonOptions> = {}) {
  const db = freshDb(true);
  for (let i = 0; i < 25; i++) insertJob(db, { id: `p${i}`, doc_id: `doc-${i}`, created_at: i + 1 });
  insertJob(db, { id: 'old-done', status: 'done', finished_at: 1 });
  const calls = { embed: 0, upsert: 0, backend: 0, learn: 0 };
  const backend: VectorBackend = {
    embed: async () => { calls.embed++; return [0.1, 0.2]; },
    upsertVector: async () => { calls.upsert++; },
  };
  const daemon = createDaemon({
    settings: { claim: claim as boolean, pollIntervalMs: 10, pruneKeepDays: 7, learnWatcher: true, repoRoot: '/nonexistent-root' },
    store: createSqliteStore(db), models: { ...MODELS }, log: quiet,
    vector: () => { calls.backend++; return backend; },
    learnSource: () => { calls.learn++; return undefined; },
    ...extra,
  });
  daemons.push(daemon);
  return { db, daemon, calls };
}

const snapshot = (db: ReturnType<typeof freshDb>) => JSON.stringify(db.query('SELECT * FROM indexing_jobs ORDER BY id').all());

describe('claim off (the default)', () => {
  test('startWorkers claims, embeds, prunes and watches nothing', async () => {
    const { db, daemon, calls } = setup(false);
    const before = snapshot(db);
    expect(daemon.startWorkers()).toMatchObject({ claiming: false });
    await Bun.sleep(150);
    expect(snapshot(db)).toBe(before); // 25 pending untouched, the old done row not pruned
    expect(calls).toEqual({ embed: 0, upsert: 0, backend: 0, learn: 0 }); // the backend is not even asked for
  });

  test('anything but the boolean true is off: "true", 1, "yes", undefined', async () => {
    for (const claim of ['true', 1, 'yes', undefined, null]) {
      const { db, daemon, calls } = setup(claim);
      const before = snapshot(db);
      expect(daemon.startWorkers().claiming).toBe(false);
      await Bun.sleep(40);
      expect(snapshot(db)).toBe(before);
      expect(calls.embed + calls.backend).toBe(0);
    }
  });

  test('the control API still answers: /health shows the queue, /jobs lists it, /index enqueues without claiming', async () => {
    const { db, daemon } = setup(false);
    daemon.startWorkers();
    const health = await (await daemon.handle(new Request('http://local/health'))).json() as { queue_depth: Record<string, number> };
    expect(health.queue_depth).toEqual({ 'bge-m3': 25 });
    const post = await daemon.handle(new Request('http://local/index', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ doc_id: 'new', model_key: 'bge-m3' }) }));
    expect(post.status).toBe(200);
    await Bun.sleep(60);
    expect((db.query("SELECT count(*) AS n FROM indexing_jobs WHERE status = 'pending'").get() as { n: number }).n).toBe(26);
    expect((db.query('SELECT count(*) AS n FROM indexing_jobs WHERE attempts > 0').get() as { n: number }).n).toBe(0);
  });
});

describe('claim on', () => {
  test('without an embedder it refuses loudly instead of starting', () => {
    const { db, daemon } = setup(true, { vector: () => undefined });
    const before = snapshot(db);
    expect(() => daemon.startWorkers()).toThrow('ARRA_CORE_SRC');
    expect(snapshot(db)).toBe(before);
  });

  test('with no model it refuses', () => {
    const { daemon } = setup(true, { models: {} });
    expect(() => daemon.startWorkers()).toThrow('no model is configured');
  });

  test('with an embedder it works the queue: jobs go pending -> claimed -> done, the old done row is pruned, events stream', async () => {
    const { db, daemon, calls } = setup(true);
    db.exec(`DELETE FROM indexing_jobs WHERE id NOT IN ('p0', 'p1', 'old-done')`);
    const seen: string[] = [];
    daemon.bus.subscribe((ev) => seen.push(ev.type));
    expect(daemon.startWorkers()).toEqual({ claiming: true, models: ['bge-m3', 'qwen3'] });
    for (let i = 0; i < 60 && (db.query("SELECT count(*) AS n FROM indexing_jobs WHERE status = 'pending'").get() as { n: number }).n; i++) await Bun.sleep(20);
    await daemon.shutdown();
    // doc text is null here (no FTS rows): the worker closes them as done without embedding (doc_missing), exactly as core does
    expect(db.query("SELECT id, status FROM indexing_jobs ORDER BY id").all()).toEqual([{ id: 'p0', status: 'done' }, { id: 'p1', status: 'done' }]);
    expect(seen).toContain('claimed');
    expect(seen).toContain('doc_missing');
    expect(calls.embed).toBe(0);
  });

  test('a clean data dir: enqueue one doc through the API and it reaches done with a vector written', async () => {
    const db = freshDb(true);
    db.exec(`INSERT INTO oracle_fts (id, content, concepts) VALUES ('doc-1', 'hello vector world', 'x')`);
    const stored: Array<{ collection: string; docId: string; text: string }> = [];
    const daemon = createDaemon({
      settings: { claim: true, pollIntervalMs: 10, pruneKeepDays: 7, learnWatcher: false, repoRoot: '/x' },
      store: createSqliteStore(db), models: { 'bge-m3': MODELS['bge-m3'] }, log: quiet,
      vector: () => ({ embed: async () => [1, 2, 3], upsertVector: async (collection, docId, _v, text) => { stored.push({ collection, docId, text }); } }),
    });
    daemons.push(daemon);
    daemon.startWorkers();
    const res = await daemon.handle(new Request('http://local/index', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ doc_id: 'doc-1' }) }));
    expect(res.status).toBe(200);
    for (let i = 0; i < 60 && !stored.length; i++) await Bun.sleep(20);
    await Bun.sleep(30);
    const jobs = await (await daemon.handle(new Request('http://local/jobs?status=done'))).json() as { count: number; jobs: Array<{ doc_id: string }> };
    expect(stored).toEqual([{ collection: MODELS['bge-m3'].collection, docId: 'doc-1', text: 'hello vector world' }]);
    expect(jobs.count).toBe(1);
    expect(jobs.jobs[0].doc_id).toBe('doc-1');
  });

  test('learnWatcher true starts the watcher on the source it is given; false never asks for the source', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const root = tempDir('guard-learn-');
    fs.mkdirSync(path.join(root, 'ψ', 'learn'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ψ', 'learn', 'a.md'), '# a');
    const stored: string[] = [];
    const learnSource = () => ({ existingIds: () => [], store: (_r: string, f: string) => { stored.push(path.basename(f)); return ['id']; }, enqueue: () => 1 });
    const on = setup(true, { learnSource, settings: { claim: true, pollIntervalMs: 10, pruneKeepDays: 7, learnWatcher: true, repoRoot: root } });
    on.daemon.startWorkers();
    for (let i = 0; i < 50 && !stored.length; i++) await Bun.sleep(20); // the boot scan stores a.md
    expect(stored).toEqual(['a.md']);
    const asked = { n: 0 };
    const off = setup(true, { learnSource: () => { asked.n++; return learnSource(); }, settings: { claim: true, pollIntervalMs: 10, pruneKeepDays: 7, learnWatcher: false, repoRoot: root } });
    off.daemon.startWorkers();
    expect(asked.n).toBe(0);
  });

  test('drain stops the workers: nothing is claimed after it', async () => {
    const { db, daemon } = setup(true);
    daemon.startWorkers();
    await daemon.handle(new Request('http://local/drain', { method: 'POST' }));
    await daemon.shutdown();
    const claimed = db.query('SELECT count(*) AS n FROM indexing_jobs WHERE attempts > 0').get() as { n: number };
    await Bun.sleep(100);
    expect((db.query('SELECT count(*) AS n FROM indexing_jobs WHERE attempts > 0').get() as { n: number }).n).toBe(claimed.n);
  });
});
