// The write side of a batch: one addDocuments call for the whole batch (one LanceDB mergeInsert = one table version), and a row-by-row retry
// when that call throws, so only the row that cannot be stored marks its own job error.
import { afterEach, describe, expect, test } from 'bun:test';
import { createDaemon } from '../daemon.ts';
import { makeUpsertVectors, type UpsertCapableStore } from '../upsert-vector.ts';
import { fakeHost, MODELS, quiet, waitFor } from './helpers.ts';

const base = { claim: true, pollIntervalMs: 5, pruneKeepDays: 7, leaseMs: 1000, models: ['bge-m3'], batch: 16 };
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `j${i + 1}`, doc_id: `doc-${i + 1}`, created_at: i + 1 }));
let daemon: ReturnType<typeof createDaemon> | undefined;
afterEach(async () => { await daemon?.shutdown(500); daemon = undefined; });

/** The fake host with `connect` wrapped: every addDocuments call is recorded (ids per call), and `failOn` makes a call holding that id throw. */
function host(n: number, failOn?: string) {
  const fake = fakeHost({ rows: rows(n) });
  const writes: string[][] = [];
  const connect = fake.vector.connect;
  fake.vector.connect = async (model) => {
    const store = await connect(model);
    return { ...store, addDocuments: async (docs) => {
      writes.push(docs.map((d) => d.id));
      if (failOn && docs.some((d) => d.id === failOn)) throw new Error(`cannot store ${failOn}`);
      return store.addDocuments(docs);
    } };
  };
  return { fake, writes };
}

describe('through the daemon', () => {
  test('16 jobs: ONE embed call and ONE addDocuments call with 16 rows (text and vector kept), then 16 done', async () => {
    const { fake, writes } = host(16);
    daemon = createDaemon({ settings: base, log: quiet });
    await daemon.startWorkers(fake.host);
    await waitFor(() => fake.rows.every((r) => r.status === 'done'));
    expect(fake.calls.embed).toBe(1);
    expect(fake.embedded).toHaveLength(16);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toHaveLength(16);
    expect(fake.stored).toHaveLength(16);
    expect(fake.stored.every((s) => s.vector?.length === 3 && s.document.startsWith('synthetic content for'))).toBe(true);
  });

  test('the batch write throws: each row is written alone, one job is error, the other 15 are done', async () => {
    const { fake, writes } = host(16, 'doc-5');
    daemon = createDaemon({ settings: base, log: quiet });
    await daemon.startWorkers(fake.host);
    await waitFor(() => fake.rows.every((r) => r.status === 'done' || r.status === 'error'));
    expect(fake.rows.filter((r) => r.status === 'error').map((r) => [r.id, r.error])).toEqual([['j5', 'cannot store doc-5']]);
    expect(fake.rows.filter((r) => r.status === 'done')).toHaveLength(15);
    expect(fake.calls.embed).toBe(1); // the embed is not redone
    expect(writes[0]).toHaveLength(16);
    expect(writes.slice(1).every((w) => w.length === 1)).toBe(true);
    expect(fake.stored.map((s) => s.id).sort()).toEqual(rows(16).map((r) => r.doc_id).filter((d) => d !== 'doc-5').sort());
  });

  test('batch 1 still writes one row per call', async () => {
    const { fake, writes } = host(3);
    daemon = createDaemon({ settings: { ...base, batch: 1 }, log: quiet });
    await daemon.startWorkers(fake.host);
    await waitFor(() => fake.rows.every((r) => r.status === 'done'));
    expect(writes.map((w) => w.length)).toEqual([1, 1, 1]);
  });
});

describe('makeUpsertVectors', () => {
  const add: Array<Array<{ id: string; document: string; vector?: number[]; metadata: Record<string, unknown> }>> = [];
  const store: UpsertCapableStore = { addDocuments: async (docs) => { add.push(docs); } };
  const upsert = makeUpsertVectors({ models: { m: { collection: MODELS['bge-m3'].collection } }, getStore: async () => store, now: () => 42 });

  test('one call holds every row, each with its own text, vector and the same indexed_at', async () => {
    add.length = 0;
    await upsert(MODELS['bge-m3'].collection, [{ docId: 'a', vector: [1], text: 'ta' }, { docId: 'b', vector: [2], text: 'tb' }]);
    expect(add).toHaveLength(1);
    expect(add[0]).toEqual([
      { id: 'a', document: 'ta', vector: [1], metadata: { id: 'a', indexed_at: 42 } },
      { id: 'b', document: 'tb', vector: [2], metadata: { id: 'b', indexed_at: 42 } },
    ]);
  });

  test('one row without a vector refuses the whole batch and writes nothing', async () => {
    add.length = 0;
    await expect(upsert(MODELS['bge-m3'].collection, [{ docId: 'a', vector: [1], text: 'ta' }, { docId: 'b', vector: [], text: 'tb' }])).rejects.toThrow('Refusing to store b');
    expect(add).toHaveLength(0);
  });

  test('no rows: no call; an unknown collection is refused', async () => {
    add.length = 0;
    await upsert(MODELS['bge-m3'].collection, []);
    expect(add).toHaveLength(0);
    await expect(upsert('nope', [{ docId: 'a', vector: [1], text: 't' }])).rejects.toThrow('No registered model has collection: nope');
  });
});
