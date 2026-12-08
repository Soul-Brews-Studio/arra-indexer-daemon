// Port of core's tests/http/indexer-daemon/{hardening,queue-and-stream-edges}.test.ts over the plugin's router.
import { afterEach, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { createApi, type DaemonApiDeps } from '../api.ts';
import { makeEventBus } from '../events.ts';
import { createSqliteStore } from '../sqlite-store.ts';
import type { WorkerEvent } from '../worker.ts';
import { MODELS, freshDb } from './helpers.ts';

let openDbs: Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) db.close(); });

function deps(overrides: Partial<DaemonApiDeps> = {}) {
  const db = freshDb();
  openDbs.push(db);
  const base: DaemonApiDeps = { store: createSqliteStore(db), models: MODELS, isShuttingDown: () => false, requestShutdown: () => undefined, subscribe: () => () => undefined, ...overrides };
  return Object.assign(base, { db });
}

function app(d: DaemonApiDeps) { return createApi(d); }
function jsonPost(body: unknown) { return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }; }

describe('indexer daemon input hardening', () => {
  test('trims doc_id/model_key before enqueuing', async () => {
    const wired = deps();
    const res = await app(wired).handle(new Request('http://local/index', jsonPost({ doc_id: ' doc-a ', model_key: ' bge-m3 ' })));
    const body = await res.json() as { jobs: Array<{ id: string; docId: string; modelKey: string; collection: string }> };
    const row = wired.db.query<{ doc_id: string; model_key: string }, []>('SELECT doc_id, model_key FROM indexing_jobs').get();

    expect(res.status).toBe(200);
    expect(body.jobs).toEqual([{ id: expect.any(String), docId: 'doc-a', modelKey: 'bge-m3', collection: MODELS['bge-m3'].collection }]);
    expect(row).toEqual({ doc_id: 'doc-a', model_key: 'bge-m3' });
  });

  test('rejects blank doc ids and invalid model keys', async () => {
    const route = app(deps());
    expect((await route.handle(new Request('http://local/index', jsonPost({ doc_id: '   ' })))).status).toBe(400);
    expect((await route.handle(new Request('http://local/index', jsonPost({ doc_id: 'doc', model_key: '   ' })))).status).toBe(400);
    expect((await route.handle(new Request('http://local/index', jsonPost({ doc_id: 'doc', model_key: 'missing' })))).status).toBe(400);
  });

  test('validates job filters and safe limits', async () => {
    const route = app(deps());
    expect((await route.handle(new Request('http://local/jobs?status=bogus'))).status).toBe(400);
    expect((await route.handle(new Request('http://local/jobs?model=bogus'))).status).toBe(400);
    expect((await route.handle(new Request('http://local/jobs?limit=-1'))).status).toBe(400);
    expect((await route.handle(new Request('http://local/jobs?limit=abc'))).status).toBe(400);
  });

  test('trims valid job filters', async () => {
    const wired = deps();
    await app(wired).handle(new Request('http://local/index', jsonPost({ doc_id: 'doc-a', model_key: 'bge-m3' })));
    const res = await app(wired).handle(new Request('http://local/jobs?status=%20pending%20&model=%20bge-m3%20&limit=%201%20'));
    const body = await res.json() as { count: number; jobs: Array<{ doc_id: string }> };

    expect(res.status).toBe(200);
    expect(body.count).toBe(1);
    expect(body.jobs[0].doc_id).toBe('doc-a');
  });

  test('reports queue depth for pending and claimed jobs only', async () => {
    const wired = deps();
    const insert = wired.db.prepare(
      `INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    );
    insert.run('p1', 'doc-1', 'bge-m3', MODELS['bge-m3'].collection, 'pending', 1);
    insert.run('c1', 'doc-2', 'bge-m3', MODELS['bge-m3'].collection, 'claimed', 2);
    insert.run('d1', 'doc-3', 'bge-m3', MODELS['bge-m3'].collection, 'done', 3);
    insert.run('p2', 'doc-4', 'qwen3', MODELS.qwen3.collection, 'pending', 4);

    const res = await app(wired).handle(new Request('http://local/health'));
    const body = await res.json() as { queue_depth: Record<string, number>; models: string[] };

    expect(body.queue_depth).toEqual({ 'bge-m3': 2, qwen3: 1 });
    expect(body.models).toEqual(['bge-m3', 'qwen3']);
  });

  test('drain marks the daemon unavailable for new index jobs', async () => {
    let shuttingDown = false;
    let drainCalls = 0;
    const wired = deps({
      isShuttingDown: () => shuttingDown,
      requestShutdown: () => { drainCalls += 1; shuttingDown = true; },
    });
    const route = app(wired);

    const drain = await route.handle(new Request('http://local/drain', { method: 'POST' }));
    const health = await route.handle(new Request('http://local/health'));
    const index = await route.handle(new Request('http://local/index', jsonPost({ doc_id: 'doc-a' })));

    expect(await drain.json()).toEqual({ status: 'draining' });
    expect((await health.json() as { shutting_down: boolean }).shutting_down).toBe(true);
    expect(index.status).toBe(503);
    expect(drainCalls).toBe(1);
  });
});

test('indexer daemon event stream unsubscribes when the client cancels', async () => {
  let unsubscribed = 0;
  const wired = deps({ subscribe: (_cb: (ev: WorkerEvent) => void) => () => { unsubscribed += 1; } });
  const res = await app(wired).handle(new Request('http://local/events'));

  await res.body?.cancel();
  expect(res.status).toBe(200);
  expect(unsubscribed).toBe(1);
});

test('indexer daemon event bus isolates throwing subscribers and supports idempotent unsubscribe', () => {
  const events: string[] = [];
  const bus = makeEventBus<{ type: string }>();
  const unsubscribeThrower = bus.subscribe(() => { throw new Error('subscriber failed'); });
  const unsubscribeRecorder = bus.subscribe((event) => events.push(event.type));

  bus.publish({ type: 'claimed' });
  unsubscribeThrower();
  unsubscribeThrower();
  unsubscribeRecorder();
  bus.publish({ type: 'done' });

  expect(events).toEqual(['claimed']);
});

describe('indexer daemon queue route edges', () => {
  test('index route fans out to every model when model_key is omitted', async () => {
    const wired = deps();
    const res = await app(wired).handle(new Request('http://local/index', jsonPost({ doc_id: ' doc-all ' })));
    const body = await res.json() as { jobs: Array<{ id: string; docId: string; modelKey: string; collection: string }> };
    const rows = wired.db
      .query<{ doc_id: string; model_key: string }, []>('SELECT doc_id, model_key FROM indexing_jobs ORDER BY model_key')
      .all();

    expect(res.status).toBe(200);
    expect(body.jobs.map((job) => job.modelKey).sort()).toEqual(['bge-m3', 'qwen3']);
    expect(rows).toEqual([
      { doc_id: 'doc-all', model_key: 'bge-m3' },
      { doc_id: 'doc-all', model_key: 'qwen3' },
    ]);
  });

  test('shutdown short-circuits invalid index bodies without enqueuing', async () => {
    const wired = deps({ isShuttingDown: () => true });
    const res = await app(wired).handle(new Request('http://local/index', jsonPost({ doc_id: '   ' })));
    const count = wired.db.query<{ c: number }, []>('SELECT COUNT(*) as c FROM indexing_jobs').get();

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'shutting down' });
    expect(count?.c).toBe(0);
  });

  test('jobs route rejects blank filters and caps oversized limits', async () => {
    const wired = deps();
    const insert = wired.db.prepare(
      `INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, attempts, created_at)
       VALUES (?, ?, 'bge-m3', ?, 'pending', 0, ?)`,
    );
    for (let i = 0; i < 1001; i++) insert.run(`job-${i}`, `doc-${i}`, MODELS['bge-m3'].collection, i);

    const route = app(wired);
    const blankStatus = await route.handle(new Request('http://local/jobs?status=%20%20'));
    const blankModel = await route.handle(new Request('http://local/jobs?model=%20%20'));
    const zeroLimit = await route.handle(new Request('http://local/jobs?limit=0'));
    const capped = await route.handle(new Request('http://local/jobs?limit=1001'));
    const cappedBody = await capped.json() as { count: number };

    expect(blankStatus.status).toBe(400);
    expect(blankModel.status).toBe(400);
    expect(zeroLimit.status).toBe(400);
    expect(cappedBody.count).toBe(1000);
  });
});

test('indexer daemon event stream serializes published worker events', async () => {
  let publish: ((event: WorkerEvent) => void) | undefined;
  const wired = deps({
    subscribe: (cb) => {
      publish = cb;
      return () => undefined;
    },
  });
  const res = await app(wired).handle(new Request('http://local/events'));
  const reader = res.body!.getReader();

  publish?.({
    type: 'claimed',
    job: { id: 'job-1', docId: 'doc-1', modelKey: 'bge-m3', collection: MODELS['bge-m3'].collection },
  });
  const { value } = await reader.read();
  await reader.cancel();
  const chunk = new TextDecoder().decode(value);

  expect(res.status).toBe(200);
  expect(chunk).toContain('event: claimed\n');
  expect(chunk).toContain('"docId":"doc-1"');
  expect(chunk).toContain('"modelKey":"bge-m3"');
});
