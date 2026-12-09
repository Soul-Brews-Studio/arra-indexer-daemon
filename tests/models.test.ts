// models: only the listed keys get a worker; an unknown key refuses to start. Through the daemon, with the fake host (bge-m3 and qwen3 and more).
import { afterEach, describe, expect, test } from 'bun:test';
import { createDaemon } from '../daemon.ts';
import { fakeHost, MODELS, quiet, waitFor } from './helpers.ts';

const base = { claim: true, pollIntervalMs: 5, pruneKeepDays: 7, leaseMs: 1000 };
const keys = Object.keys(MODELS);
const [a, b] = keys;
const pending = () => keys.flatMap((key, k) => [1, 2, 3].map((n) => ({ id: `${key}-${n}`, doc_id: `doc-${n}`, model_key: key, collection: MODELS[key as keyof typeof MODELS].collection, created_at: k * 10 + n })));
let daemon: ReturnType<typeof createDaemon> | undefined;
afterEach(async () => { await daemon?.shutdown(500); daemon = undefined; });

describe('models', () => {
  test('["a"]: a worker for a only; b\'s jobs are never claimed', async () => {
    const fake = fakeHost({ rows: pending() });
    daemon = createDaemon({ settings: { ...base, models: [a], batch: 2 }, log: quiet });
    expect(await daemon.startWorkers(fake.host)).toEqual({ claiming: true, models: [a] });
    await waitFor(() => fake.rows.filter((r) => r.model_key === a).every((r) => r.status === 'done'));
    await daemon.shutdown(500);
    expect(fake.rows.filter((r) => r.model_key !== a).every((r) => r.status === 'pending' && r.attempts === 0)).toBe(true);
    expect(new Set(fake.embedded.map((e) => e.model))).toEqual(new Set([a]));
  });

  test('unset or empty: every configured model, as before', async () => {
    for (const models of [undefined, []]) {
      const fake = fakeHost();
      daemon = createDaemon({ settings: { ...base, models }, log: quiet });
      expect(await daemon.startWorkers(fake.host)).toEqual({ claiming: true, models: keys });
      await daemon.shutdown(500);
    }
  });

  test('an unknown key refuses to start, names it and lists the configured ones; nothing is claimed', async () => {
    const fake = fakeHost({ rows: pending() });
    daemon = createDaemon({ settings: { ...base, models: [a, 'nope'] }, log: quiet });
    const error = await daemon.startWorkers(fake.host).then(() => '', (e: Error) => e.message);
    expect(error).toContain('"nope"');
    expect(error).toContain(keys.join(', '));
    expect(fake.calls.claim).toBeUndefined();
    expect(fake.calls.prune).toBeUndefined();
  });

  test('the batch setting reaches the claim and the embed call', async () => {
    const fake = fakeHost({ rows: pending().filter((r) => r.model_key === b) });
    daemon = createDaemon({ settings: { ...base, models: [b], batch: 3 }, log: quiet });
    await daemon.startWorkers(fake.host);
    await waitFor(() => fake.rows.every((r) => r.status === 'done'));
    expect(fake.calls.embed).toBe(1); // 3 jobs, one embed call
    expect(fake.embedded).toHaveLength(3);
  });
});
