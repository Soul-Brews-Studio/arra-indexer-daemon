// batch: a worker claims up to `batch` jobs, embeds their texts in ONE call, and finishes each job on its own. Hermetic: the fake host of helpers.ts.
import { describe, expect, test } from 'bun:test';
import { runWorker, type WorkerEvent } from '../worker.ts';
import { fakeHost } from './helpers.ts';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `j${i + 1}`, doc_id: `doc-${i + 1}`, created_at: i + 1 }));

function run(n: number, batch: number, opts: { texts?: Record<string, string | null>; failOn?: string; shutdownAfter?: number } = {}) {
  const fake = fakeHost({ rows: rows(n), texts: opts.texts });
  const events: WorkerEvent[] = [];
  const upserted: string[] = [];
  const claims: unknown[][] = [];
  const embedCalls: string[][] = [];
  const realClaim = fake.indexing.claim;
  fake.indexing.claim = async (...args) => { claims.push(args); return realClaim(...args); };
  let checks = 0;
  const vectorFor = (texts: string[]) => {
    embedCalls.push(texts);
    if (opts.failOn && texts.includes(opts.failOn)) throw new Error(`cannot embed ${opts.failOn}`);
    return texts.map(() => [1, 2]);
  };
  const done = runWorker('bge-m3', {
    indexing: fake.indexing, batch, pollIntervalMs: 2, leaseMs: 5000, onEvent: (e) => events.push(e),
    embed: async (_m, text) => vectorFor([text])[0],
    embedBatch: async (_m, texts) => vectorFor(texts),
    upsertVector: async (_c, docId) => { upserted.push(docId); },
    isShuttingDown: () => ++checks > (opts.shutdownAfter ?? 2),
  });
  return { fake, events, upserted, claims, embedCalls, done };
}

describe('batch', () => {
  test('16 jobs: one claim of 16, ONE embed call with 16 texts, 16 upserts, 16 done', async () => {
    const t = run(16, 16);
    expect(await t.done).toMatchObject({ processed: 16, errors: 0 });
    expect(t.claims[0]).toEqual(['bge-m3', 16, 5000]);
    expect(t.embedCalls).toHaveLength(1);
    expect(t.embedCalls[0]).toHaveLength(16);
    expect(t.upserted).toEqual(rows(16).map((r) => r.doc_id));
    expect(t.fake.rows.every((r) => r.status === 'done')).toBe(true);
    expect(t.events.filter((e) => e.type === 'claimed')).toHaveLength(16);
    expect(t.events.filter((e) => e.type === 'done')).toHaveLength(16);
  });

  test('more pending than the batch: the next claim takes the rest', async () => {
    const t = run(5, 3, { shutdownAfter: 3 });
    expect((await t.done).processed).toBe(5);
    expect(t.embedCalls.map((c) => c.length)).toEqual([3, 2]);
  });

  test('one bad text: that job is error with its message, the other 15 are done', async () => {
    const t = run(16, 16, { texts: { 'doc-7': 'BAD' }, failOn: 'BAD' });
    const stats = await t.done;
    expect(stats).toMatchObject({ processed: 15, errors: 1 });
    expect(t.fake.rows.filter((r) => r.status === 'error').map((r) => [r.id, r.error])).toEqual([['j7', 'cannot embed BAD']]);
    expect(t.fake.rows.filter((r) => r.status === 'done')).toHaveLength(15);
    expect(t.upserted).not.toContain('doc-7');
    expect(t.embedCalls[0]).toHaveLength(16); // the batch call, then one call per text
    expect(t.embedCalls.slice(1).every((c) => c.length === 1)).toBe(true);
    expect(t.events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  test('a missing document completes as doc_missing for that job only; the rest embed together', async () => {
    const t = run(4, 4, { texts: { 'doc-2': null } });
    expect(await t.done).toMatchObject({ processed: 4, errors: 0 });
    expect(t.embedCalls).toHaveLength(1);
    expect(t.embedCalls[0]).toHaveLength(3);
    expect(t.upserted).toEqual(['doc-1', 'doc-3', 'doc-4']);
    expect(t.events.filter((e) => e.type === 'doc_missing').map((e) => (e as { job: { docId: string } }).job.docId)).toEqual(['doc-2']);
  });

  test('a batch of one bad text alone is error, without a second embed attempt', async () => {
    const t = run(1, 16, { texts: { 'doc-1': 'BAD' }, failOn: 'BAD' });
    expect(await t.done).toMatchObject({ processed: 0, errors: 1 });
    expect(t.embedCalls).toHaveLength(1);
  });

  test('batch 1 is today: claim one, embed one, done', async () => {
    const t = run(3, 1, { shutdownAfter: 4 });
    expect((await t.done).processed).toBe(3);
    expect(t.claims.every((c) => c[1] === 1)).toBe(true);
    expect(t.embedCalls.map((c) => c.length)).toEqual([1, 1, 1]);
  });

  test('an embedder that returns the wrong number of vectors is not trusted: the batch is redone text by text', async () => {
    const fake = fakeHost({ rows: rows(3) });
    let checks = 0;
    const stats = await runWorker('bge-m3', {
      indexing: fake.indexing, batch: 3, pollIntervalMs: 2, isShuttingDown: () => ++checks > 2,
      embed: async () => [1], embedBatch: async () => [[1]], upsertVector: async () => {},
    });
    expect(stats).toMatchObject({ processed: 3, errors: 0 });
  });
});
