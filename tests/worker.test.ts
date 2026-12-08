// The worker loop (port of core's tests/unit/indexer/worker.test.ts) over the host's queue calls: happy path, error paths, a deleted document,
// shutdown, an empty queue, model isolation. Hermetic: the fake host of helpers.ts, no embedder, no vector store.
import { describe, expect, test } from 'bun:test';
import { runWorker, type WorkerDeps, type WorkerEvent } from '../worker.ts';
import { fakeHost, MODELS } from './helpers.ts';

const TEXTS = { 'doc-A': 'air quality monitoring with PM2.5 sensors', 'doc-B': 'flood radar accuracy', 'doc-deleted': null };
const job = (id: string, doc: string, extra: Record<string, unknown> = {}) => ({ id, doc_id: doc, created_at: Number(id.replace(/\D/g, '')) || 1, ...extra });

function setup(rows: NonNullable<Parameters<typeof fakeHost>[0]>['rows'], shutdownAfter: number, overrides: Partial<WorkerDeps> = {}) {
  const fake = fakeHost({ rows, texts: TEXTS });
  const events: WorkerEvent[] = [];
  const upserted: Array<{ collection: string; docId: string; vectorLen: number; text: string }> = [];
  let checks = 0;
  const deps: WorkerDeps = {
    indexing: fake.indexing,
    embed: async (model, text) => { fake.embedded.push({ model, text }); return [0.1, 0.2, 0.3]; },
    upsertVector: async (collection, docId, vector, text) => { upserted.push({ collection, docId, vectorLen: vector.length, text }); },
    isShuttingDown: () => ++checks > shutdownAfter,
    pollIntervalMs: 2,
    onEvent: (e) => events.push(e),
    ...overrides,
  };
  return { fake, events, upserted, run: (model = 'bge-m3') => runWorker(model, deps) };
}

describe('happy path', () => {
  test('one job: claim, embed the document\'s text, upsert with that text, mark done', async () => {
    const t = setup([job('j1', 'doc-A')], 2);
    const stats = await t.run();
    expect(stats).toMatchObject({ processed: 1, errors: 0 });
    expect(t.fake.embedded).toEqual([{ model: 'bge-m3', text: TEXTS['doc-A'] }]);
    expect(t.upserted).toEqual([{ collection: MODELS['bge-m3'].collection, docId: 'doc-A', vectorLen: 3, text: TEXTS['doc-A'] }]);
    expect(t.fake.rows[0]).toMatchObject({ status: 'done', error: null });
  });

  test('FIFO, and claimed then done events with the job and its lease', async () => {
    const t = setup([job('j2', 'doc-B'), job('j1', 'doc-A')], 3);
    expect((await t.run()).processed).toBe(2);
    expect(t.upserted.map((u) => u.docId)).toEqual(['doc-A', 'doc-B']);
    const [claimed] = t.events.filter((e): e is Extract<WorkerEvent, { type: 'claimed' }> => e.type === 'claimed');
    expect(claimed.job).toMatchObject({ id: 'j1', docId: 'doc-A', modelKey: 'bge-m3', claimedAt: expect.any(Number), attempts: 1 });
    const done = t.events.find((e) => e.type === 'done') as Extract<WorkerEvent, { type: 'done' }>;
    expect(done.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('asks the queue for one job at a time and passes the configured lease', async () => {
    const claims: unknown[][] = [];
    const t = setup([job('j1', 'doc-A')], 2, { leaseMs: 90_000 });
    const real = t.fake.indexing.claim;
    t.fake.indexing.claim = async (...args) => { claims.push(args); return real(...args); };
    await t.run();
    expect(claims[0]).toEqual(['bge-m3', 1, 90_000]);
  });
});

describe('the lease token', () => {
  test('complete, fail and the doc-missing completion all carry the claimedAt the claim returned', async () => {
    const t = setup([job('j1', 'doc-A'), job('j2', 'doc-deleted'), job('j3', 'doc-B')], 4, { embed: async (_m, text) => { if (text === TEXTS['doc-B']) throw new Error('boom'); return [1]; } });
    const seen: unknown[][] = [];
    const { complete, fail } = t.fake.indexing;
    t.fake.indexing.complete = async (...args) => { seen.push(['complete', ...args]); return complete(...args); };
    t.fake.indexing.fail = async (...args) => { seen.push(['fail', ...args]); return fail(...args); };
    await t.run();
    const leases = t.fake.rows.map((r) => r.claimed_at);
    expect(seen).toEqual([['complete', 'j1', leases[0]], ['complete', 'j2', leases[1]], ['fail', 'j3', 'boom', leases[2]]]);
    expect(leases.every((l) => typeof l === 'number')).toBe(true);
  });

  test('a job whose lease was lost is not marked done by the stale worker (the queue says false, the loop goes on)', async () => {
    const t = setup([job('j1', 'doc-A')], 2);
    t.fake.indexing.complete = async () => false;
    expect((await t.run()).processed).toBe(1);
    expect(t.fake.rows[0].status).toBe('claimed');
  });
});

describe('error paths', () => {
  test('embed throws: the job is marked error with the message, nothing is stored', async () => {
    const t = setup([job('j1', 'doc-A')], 2, { embed: async () => { throw new Error('Ollama timeout'); } });
    const stats = await t.run();
    expect(stats).toMatchObject({ processed: 0, errors: 1 });
    expect(t.upserted).toHaveLength(0);
    expect(t.fake.rows[0]).toMatchObject({ status: 'error', error: 'Ollama timeout' });
    expect(t.events.find((e) => e.type === 'error')).toMatchObject({ error: 'Ollama timeout' });
  });

  test('upsert throws: the job is marked error after the embedding succeeded', async () => {
    const t = setup([job('j1', 'doc-A')], 2, { upsertVector: async () => { throw new Error('LanceDB write failed'); } });
    expect((await t.run()).errors).toBe(1);
    expect(t.fake.embedded).toHaveLength(1);
    expect(t.fake.rows[0]).toMatchObject({ status: 'error', error: 'LanceDB write failed' });
  });

  test('one failing job does not poison the worker', async () => {
    let calls = 0;
    const t = setup([job('j1', 'doc-B'), job('j2', 'doc-A')], 3, { embed: async (m, text) => { if (++calls === 1) throw new Error('first call fails'); return [1, 2, 3]; } });
    const stats = await t.run();
    expect(stats).toMatchObject({ processed: 1, errors: 1 });
    expect(t.upserted.map((u) => u.docId)).toEqual(['doc-A']);
  });

  test('a claim that throws (database busy) is logged and the loop goes on', async () => {
    const t = setup([job('j1', 'doc-A')], 4);
    const warned: string[] = [];
    let first = true;
    const real = t.fake.indexing.claim;
    const indexing = { ...t.fake.indexing, claim: async (...args: Parameters<typeof real>) => { if (first) { first = false; throw new Error('database is locked'); } return real(...args); } };
    let checks = 0;
    const stats = await runWorker('bge-m3', { indexing, embed: async () => [1], upsertVector: async () => {}, isShuttingDown: () => ++checks > 4, pollIntervalMs: 2, log: { warn: (m) => warned.push(m) } });
    expect(stats.processed).toBe(1);
    expect(warned).toEqual(['[indexer-daemon] bge-m3: claim failed: database is locked']);
  });

  test('a fail() that throws is logged; the event still goes out', async () => {
    const t = setup([job('j1', 'doc-A')], 2, { embed: async () => { throw new Error('boom'); } });
    t.fake.indexing.fail = async () => { throw new Error('database is locked'); };
    const warned: string[] = [];
    const stats = await runWorker('bge-m3', { indexing: t.fake.indexing, embed: async () => { throw new Error('boom'); }, upsertVector: async () => {}, isShuttingDown: (() => { let n = 0; return () => ++n > 2; })(), pollIntervalMs: 2, log: { warn: (m) => warned.push(m) }, onEvent: (e) => t.events.push(e) });
    expect(stats.errors).toBe(1);
    expect(warned[0]).toContain('could not mark j1 failed: database is locked');
    expect(t.events.find((e) => e.type === 'error')).toMatchObject({ error: 'boom' });
  });

  test('an observer that throws does not stop the queue', async () => {
    const t = setup([job('j1', 'doc-A')], 2, { onEvent: () => { throw new Error('subscriber bug'); } });
    expect((await t.run()).processed).toBe(1);
  });
});

describe('a document that is gone', () => {
  test('the job is done without embedding or storing, and doc_missing is announced', async () => {
    const t = setup([job('j1', 'doc-deleted')], 2);
    expect(await t.run()).toMatchObject({ processed: 1, errors: 0 });
    expect(t.fake.embedded).toHaveLength(0);
    expect(t.upserted).toHaveLength(0);
    expect(t.fake.rows[0].status).toBe('done');
    expect(t.events.map((e) => e.type)).toEqual(['claimed', 'doc_missing', 'idle']);
  });
});

describe('shutdown, an empty queue, model isolation', () => {
  test('exits before the first claim when already shutting down', async () => {
    const t = setup([job('j1', 'doc-A')], 0);
    expect(await t.run()).toMatchObject({ processed: 0, emptyPolls: 0 });
    expect(t.fake.calls.claim).toBeUndefined();
    expect(t.fake.rows[0].status).toBe('pending');
  });

  test('a job in hand is finished before the loop checks again', async () => {
    const t = setup([job('j1', 'doc-A')], 1);
    expect((await t.run()).processed).toBe(1);
  });

  test('an empty queue counts polls and announces idle', async () => {
    const t = setup([], 3);
    const stats = await t.run();
    expect(stats.emptyPolls).toBe(3);
    expect(t.events.map((e) => e.type)).toEqual(['idle', 'idle', 'idle']);
  });

  test('only its own model_key: the other model\'s job stays pending', async () => {
    const t = setup([job('j1', 'doc-A'), job('j2', 'doc-B', { model_key: 'qwen3', collection: MODELS.qwen3.collection })], 3);
    expect((await t.run()).processed).toBe(1);
    expect(t.fake.rows.map((r) => `${r.id}:${r.status}`)).toEqual(['j1:done', 'j2:pending']);
  });
});
