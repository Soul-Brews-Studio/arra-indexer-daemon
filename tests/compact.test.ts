// compact (#3185): the worker compacts the vector table every `compactEvery` batches and once when the queue goes idle, between batches only.
import { describe, expect, test } from 'bun:test';
import { runWorker } from '../worker.ts';
import { createDaemon } from '../daemon.ts';
import { fakeHost, quiet, waitFor } from './helpers.ts';

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `j${i + 1}`, doc_id: `doc-${i + 1}`, created_at: i + 1 }));

/** `n` jobs in batches of 2; the log lists what happened in order, and `inFlight` is the number of writes under way when compact ran. */
function run(n: number, compactEvery: number | undefined, compactResult: { before?: number; after?: number; ms: number; skipped?: boolean } | undefined = { before: 40, after: 1, ms: 12 }) {
  const fake = fakeHost({ rows: rows(n) });
  const order: string[] = []; const lines: string[] = []; let inFlight = 0; const overlaps: number[] = [];
  let polls = 0;
  const done = runWorker('bge-m3', {
    indexing: fake.indexing, batch: 2, pollIntervalMs: 2, compactEvery,
    embed: async () => [1], embedBatch: async (_m, texts) => texts.map(() => [1]),
    upsertVector: async () => {}, 
    upsertVectors: async (_c, r) => { inFlight++; order.push(`write ${r.length}`); await Bun.sleep(3); inFlight--; },
    compact: async () => { overlaps.push(inFlight); order.push('compact'); return compactResult; },
    log: { log: (m: string) => lines.push(m), warn: () => {} },
    isShuttingDown: () => ++polls > 40 + n,
  });
  return { done, order, lines, overlaps };
}

describe('compact', () => {
  test('compacts after every N written batches, then once when the queue goes idle', async () => {
    const t = run(8, 2); // 4 batches: compact after the 2nd and the 4th; the queue then goes idle with nothing written since
    await t.done;
    expect(t.order).toEqual(['write 2', 'write 2', 'compact', 'write 2', 'write 2', 'compact']);
  });

  test('idle compaction runs once for the writes since the last one, not on every empty poll', async () => {
    const t = run(6, 200); // 3 batches, below N: only the idle compaction, once, though the worker polls the empty queue many times
    await t.done;
    expect(t.order).toEqual(['write 2', 'write 2', 'write 2', 'compact']);
  });

  test('never while a write is in flight', async () => {
    const t = run(10, 1);
    await t.done;
    expect(t.overlaps.length).toBeGreaterThan(0);
    expect(t.overlaps.every((n) => n === 0)).toBe(true);
  });

  test('compactEvery 0 (or unset) never compacts, idle included', async () => {
    for (const every of [0, undefined]) { const t = run(6, every); await t.done; expect(t.order.filter((o) => o === 'compact')).toEqual([]); }
  });

  test('logs the fragment counts and the time, or only the time when the store gives no counts', async () => {
    const a = run(2, 1); await a.done;
    expect(a.lines).toEqual(['[indexer-daemon] compact bge-m3: fragments 40 -> 1 in 12 ms']);
    const b = run(2, 1, { ms: 7 }); await b.done;
    expect(b.lines).toEqual(['[indexer-daemon] compact bge-m3: 7 ms']);
  });

  test('a compact that throws is logged and the fill goes on', async () => {
    const fake = fakeHost({ rows: rows(4) }); const warns: string[] = []; let polls = 0;
    const stats = await runWorker('bge-m3', {
      indexing: fake.indexing, batch: 2, pollIntervalMs: 2, compactEvery: 1,
      embed: async () => [1], embedBatch: async (_m, t) => t.map(() => [1]), upsertVector: async () => {},
      compact: async () => { throw new Error('disk full'); }, log: { warn: (m: string) => warns.push(m) }, isShuttingDown: () => ++polls > 10,
    });
    expect(stats.processed).toBe(4);
    expect(warns.some((w) => w.includes('compact failed: disk full'))).toBe(true);
  });
});

describe('compact through the daemon', () => {
  test('a host whose store has no compact is said once and the fill finishes', async () => {
    const fake = fakeHost({ rows: rows(6) });
    const connect = fake.vector.connect;
    fake.vector.connect = async (m) => { const store = await connect(m); delete (store as { compact?: unknown }).compact; return store; };
    const warns: string[] = [];
    const daemon = createDaemon({ settings: { claim: true, pollIntervalMs: 10, pruneKeepDays: 7, leaseMs: 5000, models: ['bge-m3'], batch: 2, compactEvery: 1 }, log: { log: () => {}, warn: (m: string) => warns.push(m) } });
    await daemon.startWorkers(fake.host);
    await waitFor(() => fake.rows.every((r) => r.status === 'done'));
    await daemon.shutdown();
    expect(warns.filter((w) => w.includes('no host.vector compact'))).toHaveLength(1);
  });

  test('a host with compact is called after each batch with compactEvery 1', async () => {
    const fake = fakeHost({ rows: rows(4) });
    const daemon = createDaemon({ settings: { claim: true, pollIntervalMs: 10, pruneKeepDays: 7, leaseMs: 5000, models: ['bge-m3'], batch: 2, compactEvery: 1 }, log: quiet });
    await daemon.startWorkers(fake.host);
    await waitFor(() => (fake.calls.compact ?? 0) >= 2);
    await daemon.shutdown();
    expect(fake.calls.compact).toBeGreaterThanOrEqual(2);
  });
});
