// API tests: port of core's tests/unit/indexer/api.test.ts over the plugin's router (no Elysia).
import { describe, it, expect } from 'bun:test';
import { makeEventBus } from '../events.ts';
import { MODELS, makeDeps, URL_BASE } from './api-harness.ts';

describe('GET /health', () => {
  it('returns ok with queue depth + models', async () => {
    const t = makeDeps();
    t.store.enqueue({ docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    t.store.enqueue({ docId: 'doc-B', modelKey: 'qwen3', models: MODELS });
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/health`));
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; service: string; queue_depth: Record<string, number>; models: string[] };
    expect(body.status).toBe('ok');
    expect(body.service).toBe('arra-indexer');
    expect(body.queue_depth['bge-m3']).toBe(1);
    expect(body.queue_depth.qwen3).toBe(1);
    expect(body.models.sort()).toEqual(['bge-m3', 'qwen3']);
  });

  it('reports shutting_down flag', async () => {
    const t = makeDeps();
    t.flag.v = true;
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/health`));
    const body = await res.json() as { shutting_down: boolean };
    expect(body.shutting_down).toBe(true);
  });
});

describe('POST /index', () => {
  it('enqueues for all registered models when model_key omitted', async () => {
    const t = makeDeps();
    const app = t.app;
    const res = await app.handle(
      new Request(`${URL_BASE}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doc_id: 'doc-X' }),
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json() as { jobs: Array<{ modelKey: string }> };
    expect(body.jobs).toHaveLength(2);
    expect(body.jobs.map((j) => j.modelKey).sort()).toEqual(['bge-m3', 'qwen3']);
  });

  it('enqueues for one model when model_key specified', async () => {
    const t = makeDeps();
    const app = t.app;
    const res = await app.handle(
      new Request(`${URL_BASE}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doc_id: 'doc-X', model_key: 'bge-m3' }),
      }),
    );
    const body = await res.json() as { jobs: Array<{ modelKey: string }> };
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0].modelKey).toBe('bge-m3');
  });

  it('returns 400 when doc_id missing', async () => {
    const t = makeDeps();
    const app = t.app;
    const res = await app.handle(
      new Request(`${URL_BASE}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('doc_id required');
  });

  it('answers 500 { error: "Bad Request" } on invalid JSON (the daemon\'s onError; bare Elysia says 400)', async () => {
    const t = makeDeps();
    const app = t.app;
    const res = await app.handle(
      new Request(`${URL_BASE}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not valid json',
      }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Bad Request' });
  });

  it('returns 503 when shutting down', async () => {
    const t = makeDeps();
    t.flag.v = true;
    const app = t.app;
    const res = await app.handle(
      new Request(`${URL_BASE}/index`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doc_id: 'doc-X' }),
      }),
    );
    expect(res.status).toBe(503);
  });
});

describe('GET /jobs', () => {
  it('lists all jobs without filters', async () => {
    const t = makeDeps();
    t.store.enqueue({ docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    t.store.enqueue({ docId: 'doc-B', modelKey: 'qwen3', models: MODELS });
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/jobs`));
    const body = await res.json() as { jobs: Array<{ doc_id: string; model_key: string }>; count: number };
    expect(body.count).toBe(2);
    expect(body.jobs.map((j) => j.doc_id).sort()).toEqual(['doc-A', 'doc-B']);
  });

  it('filters by status', async () => {
    const t = makeDeps();
    t.store.enqueue({ docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    t.db.exec("UPDATE indexing_jobs SET status = 'done' WHERE doc_id = 'doc-A'");
    t.store.enqueue({ docId: 'doc-B', modelKey: 'bge-m3', models: MODELS });
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/jobs?status=pending`));
    const body = await res.json() as { jobs: Array<{ doc_id: string }>; count: number };
    expect(body.count).toBe(1);
    expect(body.jobs[0].doc_id).toBe('doc-B');
  });

  it('filters by model', async () => {
    const t = makeDeps();
    t.store.enqueue({ docId: 'doc-A', modelKey: 'bge-m3', models: MODELS });
    t.store.enqueue({ docId: 'doc-A', modelKey: 'qwen3', models: MODELS });
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/jobs?model=qwen3`));
    const body = await res.json() as { jobs: Array<{ model_key: string }>; count: number };
    expect(body.count).toBe(1);
    expect(body.jobs[0].model_key).toBe('qwen3');
  });

  it('respects limit param (default 100, capped at 1000)', async () => {
    const t = makeDeps();
    for (let i = 0; i < 5; i++) {
      t.store.enqueue({ docId: `doc-${i}`, modelKey: 'bge-m3', models: MODELS });
    }
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/jobs?limit=3`));
    const body = await res.json() as { jobs: unknown[]; count: number };
    expect(body.count).toBe(3);
  });
});

describe('POST /drain', () => {
  it('flips shutdown flag and returns 200', async () => {
    const t = makeDeps();
    expect(t.flag.v).toBe(false);
    const app = t.app;
    const res = await app.handle(new Request(`${URL_BASE}/drain`, { method: 'POST' }));
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string };
    expect(body.status).toBe('draining');
    expect(t.flag.v).toBe(true);
  });
});

describe('makeEventBus', () => {
  it('publishes to all subscribers; unsubscribe removes', () => {
    const bus = makeEventBus<{ n: number }>();
    const seenA: number[] = [];
    const seenB: number[] = [];
    const unsubA = bus.subscribe((ev) => seenA.push(ev.n));
    const unsubB = bus.subscribe((ev) => seenB.push(ev.n));
    bus.publish({ n: 1 });
    bus.publish({ n: 2 });
    unsubA();
    bus.publish({ n: 3 });
    unsubB();
    bus.publish({ n: 4 });
    expect(seenA).toEqual([1, 2]);
    expect(seenB).toEqual([1, 2, 3]);
  });

  it('one subscriber throwing does not break others', () => {
    const bus = makeEventBus<number>();
    const seen: number[] = [];
    bus.subscribe(() => { throw new Error('boom'); });
    bus.subscribe((n) => seen.push(n));
    bus.publish(42);
    expect(seen).toEqual([42]);
  });
});
