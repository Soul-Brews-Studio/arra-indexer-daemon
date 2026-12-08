// THE GUARD. The live queue holds 524,191 pending bge-m3 jobs from 2026-08-20; nothing may start embedding them. With claim off (the
// default) the plugin serves its API and touches no job: not at init, not on a route, not on a timer. The fake host counts every touch.
import { afterEach, describe, expect, test } from 'bun:test';
import { destroy, drain, enqueue, health, init, jobs } from '../index.ts';
import { fakeHost, sleep, waitFor } from './helpers.ts';

afterEach(() => destroy());

const pending = () => Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, created_at: i + 1 }));
function ctx(fake: ReturnType<typeof fakeHost>, config: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const warnings: string[] = [];
  const host = { ...fake.host, log: { info: () => {}, warn: (m: string) => warnings.push(m), error: () => {} } };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { c: { config, host, ...extra } as any, warnings };
}
const snapshot = (fake: ReturnType<typeof fakeHost>) => JSON.stringify(fake.rows);

describe('claim off (the default)', () => {
  test('init touches the queue and the vector side not at all, and says it is off', async () => {
    const fake = fakeHost({ rows: pending() });
    const before = snapshot(fake);
    const { c } = ctx(fake, { claim: false, pollIntervalMs: 10 });
    expect(await init(c)).toMatchObject({ ok: true, claiming: false });
    await sleep(150);
    expect(snapshot(fake)).toBe(before);
    expect(fake.calls).toEqual({}); // not even models() was asked for
  });

  test('no config at all is off too', async () => {
    const fake = fakeHost({ rows: pending() });
    expect(await init(ctx(fake, {}).c)).toMatchObject({ claiming: false });
    await sleep(50);
    expect(fake.touched()).toBe(false);
  });

  test('anything but the boolean true is off: "true", 1, "yes", null refuse (and say why); nothing is claimed', async () => {
    for (const claim of ['true', 1, 'yes', null]) {
      const fake = fakeHost({ rows: pending() });
      const { c, warnings } = ctx(fake, { claim });
      expect(await init(c)).toMatchObject({ claiming: false });
      await sleep(30);
      expect([claim, fake.touched()]).toEqual([claim, false]);
      expect(warnings.join()).toContain('config.claim must be true or false');
    }
  });

  test('a stray config key keeps it off and is named', async () => {
    const fake = fakeHost({ rows: pending() });
    const { c, warnings } = ctx(fake, { claim: true, port: 47781 });
    expect(await init(c)).toMatchObject({ claiming: false });
    expect(warnings.join()).toContain('config has no key "port"');
    await sleep(30);
    expect(fake.touched()).toBe(false);
  });

  test('the routes work and still claim nothing: /health shows the queue, /jobs lists it, /index enqueues, none of them claims', async () => {
    const fake = fakeHost({ rows: pending(), docs: new Set(['new']) });
    const { c } = ctx(fake, { claim: false });
    await init(c);
    const get = (path: string) => ({ ...c, request: new Request(`http://local${path}`) });
    expect(await (await health(get('/h') as never)).json()).toMatchObject({ queue_depth: { 'bge-m3': 25 } });
    expect(((await (await jobs(get('/jobs?status=pending&limit=3') as never)).json()) as { count: number }).count).toBe(3);
    const post = await enqueue({ ...c, request: new Request('http://local/index', { method: 'POST' }), body: { doc_id: 'new', model_key: 'bge-m3' } } as never);
    expect(((await post.json()) as { jobs: unknown[] }).jobs).toHaveLength(1);
    await sleep(100);
    expect(fake.rows.filter((r) => r.status !== 'pending')).toEqual([]);
    expect(fake.calls.claim ?? 0).toBe(0);
    expect(fake.calls.prune ?? 0).toBe(0);
    expect(fake.calls.embed ?? 0).toBe(0);
  });
});

describe('claim on', () => {
  test('only the boolean true starts a worker per model; it embeds, stores with the text, and the jobs reach done', async () => {
    const fake = fakeHost({ rows: [{ id: 'a', created_at: 1 }, { id: 'b', created_at: 2 }, { id: 'c', created_at: 3 }], texts: { 'doc-a': 'alpha', 'doc-b': 'beta', 'doc-c': 'gamma' } });
    const { c } = ctx(fake, { claim: true, pollIntervalMs: 10 });
    expect(await init(c)).toMatchObject({ ok: true, claiming: true, models: ['bge-m3', 'qwen3'] });
    await waitFor(() => fake.rows.every((r) => r.status === 'done'));
    expect(fake.embedded.map((e) => [e.text, e.type])).toEqual([['alpha', 'passage'], ['beta', 'passage'], ['gamma', 'passage']]);
    expect(fake.stored.map((s) => [s.id, s.document, s.vector])).toEqual([['doc-a', 'alpha', [0.5, 0.25, 0.125]], ['doc-b', 'beta', [0.5, 0.25, 0.125]], ['doc-c', 'gamma', [0.5, 0.25, 0.125]]]);
    expect(fake.calls.prune).toBe(1); // once at start, then hourly
  });

  test('drain stops the workers; destroy stops them too, and a job added after is left alone', async () => {
    const fake = fakeHost({ rows: [{ id: 'a', created_at: 1 }] });
    const { c } = ctx(fake, { claim: true, pollIntervalMs: 10 });
    await init(c);
    await waitFor(() => fake.rows[0].status === 'done');
    await drain({ ...c, request: new Request('http://local/drain', { method: 'POST' }) } as never);
    await sleep(60);
    const claims = fake.calls.claim;
    fake.rows.push({ ...fake.rows[0], id: 'late', status: 'pending', created_at: 99 });
    await sleep(80);
    expect(fake.calls.claim).toBe(claims);
    expect(fake.rows.find((r) => r.id === 'late')!.status).toBe('pending');
    await destroy();
  });

  test('a reload (destroy, then init) starts a fresh daemon: no longer draining; init with claim off stops the earlier workers', async () => {
    const fake = fakeHost({ rows: [] });
    const { c } = ctx(fake, { claim: true, pollIntervalMs: 10 });
    await init(c);
    await drain({ ...c, request: new Request('http://local/drain', { method: 'POST' }) } as never);
    await destroy();
    await init(ctx(fake, { claim: true, pollIntervalMs: 10 }).c);
    expect(((await (await health({ ...c, request: new Request('http://local/health') } as never)).json()) as { shutting_down: boolean }).shutting_down).toBe(false);
    await init(ctx(fake, { claim: false }).c);
    await sleep(60);
    const claims = fake.calls.claim;
    await sleep(60);
    expect(fake.calls.claim).toBe(claims);
  });

  test('claim true with no model configured: not claiming, logged, the routes still answer', async () => {
    const fake = fakeHost({ rows: pending() });
    fake.vector.models = async () => ({});
    const { c, warnings } = ctx(fake, { claim: true });
    expect(await init(c)).toMatchObject({ claiming: false });
    expect(warnings.join()).toContain('no embedding model is configured');
    expect(fake.calls.claim ?? 0).toBe(0);
  });

  test('the shipped plugin.json is off', async () => {
    const manifest = await Bun.file(new URL('../plugin.json', import.meta.url)).json();
    expect(manifest.config.claim).toBe(false);
  });
});
