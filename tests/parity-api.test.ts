// The five routes against core's Elysia daemon (src/routes/indexer-daemon/ wrapped with the daemon's own onError), request
// by request, on identical data: status, content type, body bytes. Needs ARRA_CORE_SRC; skips without.
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { createApi } from '../api.ts';
import { makeEventBus } from '../events.ts';
import { createSqliteStore } from '../sqlite-store.ts';
import type { WorkerEvent } from '../worker.ts';
import { CORE, MODELS, freshDb, insertJob } from './helpers.ts';

const suite = CORE ? describe : describe.skip;
const { Elysia } = CORE ? await import(Bun.resolveSync('elysia', CORE)) : ({} as { Elysia: never });
const coreRoutes = CORE ? await import(join(CORE, 'routes', 'indexer-daemon', 'index.ts')) : undefined;

function pair(shutdown = false) {
  const dbs = [freshDb(), freshDb()];
  for (const db of dbs) {
    for (let i = 1; i <= 12; i++) insertJob(db, { id: `j${i}`, doc_id: `doc-${i}`, model_key: i % 3 ? 'bge-m3' : 'qwen3', collection: i % 3 ? MODELS['bge-m3'].collection : MODELS.qwen3.collection, status: ['pending', 'claimed', 'done', 'error'][i % 4], created_at: i, attempts: i % 4, error: i % 4 === 3 ? 'boom' : null });
  }
  let coreDrain = false; let plugDrain = false;
  const coreBus = makeEventBus<WorkerEvent>(); const plugBus = makeEventBus<WorkerEvent>();
  const common = { models: MODELS };
  const coreApp = new Elysia().onError(({ error, set }: { error: { message?: string }; set: { status: number } }) => { set.status = 500; return { error: error?.message ?? String(error) }; })
    .use(coreRoutes!.daemonApiPlugin({ ...common, db: dbs[0], isShuttingDown: () => shutdown || coreDrain, requestShutdown: () => { coreDrain = true; }, subscribe: coreBus.subscribe }));
  const plug = createApi({ ...common, store: createSqliteStore(dbs[1]), isShuttingDown: () => shutdown || plugDrain, requestShutdown: () => { plugDrain = true; }, subscribe: plugBus.subscribe });
  return { dbs, coreApp, plug, coreBus, plugBus, drained: () => [coreDrain, plugDrain] };
}

const json = (body: unknown, type = 'application/json') => ({ method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const normalise = (text: string) => text.replace(/idx-\d+-([a-z0-9]+)-[a-z0-9]+/g, 'idx-N-$1-R');

type Case = [label: string, path: string, init?: RequestInit];
const CASES: Case[] = [
  ['health', '/health'], ['health trailing slash', '/health/'], ['health HEAD', '/health', { method: 'HEAD' }],
  ['jobs all', '/jobs'], ['jobs status', '/jobs?status=pending'], ['jobs status trimmed', '/jobs?status=%20done%20&model=%20qwen3%20&limit=%202%20'],
  ['jobs model', '/jobs?model=bge-m3&limit=3'], ['jobs bad status', '/jobs?status=bogus'], ['jobs blank status', '/jobs?status='], ['jobs blank model', '/jobs?model=%20'],
  ['jobs unknown model', '/jobs?model=nope'], ['jobs limit 0', '/jobs?limit=0'], ['jobs limit -1', '/jobs?limit=-1'], ['jobs limit abc', '/jobs?limit=abc'],
  ['jobs limit huge', '/jobs?limit=99999'], ['jobs empty limit', '/jobs?limit='], ['jobs repeated limit', '/jobs?limit=1&limit=2'], ['jobs repeated status', '/jobs?status=pending&status=done'],
  ['index all models', '/index', json({ doc_id: 'new-doc' })], ['index one model', '/index', json({ doc_id: ' new ', model_key: ' qwen3 ' })],
  ['index no doc_id', '/index', json({})], ['index blank doc_id', '/index', json({ doc_id: '   ' })], ['index blank model', '/index', json({ doc_id: 'x', model_key: '  ' })],
  ['index unknown model', '/index', json({ doc_id: 'x', model_key: 'nope' })], ['index extra fields', '/index', json({ doc_id: 'x', extra: 1 })], ['index array body', '/index', json('[]')],
  ['index invalid JSON', '/index', json('{not json')], ['index whitespace body', '/index', json('  ')],
  ['index text body', '/index', json('doc_id=a', 'text/plain')], ['index urlencoded', '/index', json('doc_id=from-form', 'application/x-www-form-urlencoded')],
  ['index octet-stream', '/index', json('x', 'application/octet-stream')],
  ['drain', '/drain', { method: 'POST' }], ['drain with junk body', '/drain', json('garbage')],
  ['unknown path', '/nope'], ['wrong verb on /index', '/index'], ['wrong verb on /health', '/health', { method: 'POST' }], ['OPTIONS', '/health', { method: 'OPTIONS' }], ['root', '/'],
];

/** Elysia's validation text carries TypeBox internals (expected, errors[]); only its first fields are kept here. */
function validationHead(text: string) {
  try {
    const inner = JSON.parse(JSON.parse(text).error);
    return { type: inner.type, on: inner.on, property: inner.property, message: inner.message, summary: inner.summary };
  } catch { return undefined; }
}

suite('against core\'s Elysia daemon', () => {
  for (const [label, path, init] of CASES) {
    test(label, async () => {
      const p = pair();
      const want = await p.coreApp.handle(new Request(`http://local${path}`, init));
      const got = await p.plug.handle(new Request(`http://local${path}`, init));
      expect(got.status).toBe(want.status);
      expect(got.headers.get('content-type')).toBe(want.headers.get('content-type'));
      const [wantText, gotText] = [await want.text(), await got.text()];
      const head = validationHead(wantText);
      if (head) expect(validationHead(gotText)).toEqual(head);
      else expect(normalise(gotText)).toBe(normalise(wantText));
      // writes land the same
      const rows = (db: (typeof p.dbs)[number]) => db.query('SELECT doc_id, model_key, collection, status, attempts FROM indexing_jobs ORDER BY doc_id, model_key, id').all();
      expect(rows(p.dbs[1])).toEqual(rows(p.dbs[0]));
    });
  }

  test('validation failures answer 500 with the same first fields as core (the long tail of TypeBox internals is not reproduced)', async () => {
    const p = pair();
    for (const body of [json({ doc_id: 5 }), json({ doc_id: 'a', model_key: 7 }), json({ doc_id: 'a', model_key: null }), json('null'), { method: 'POST' }] as RequestInit[]) {
      const want = await p.coreApp.handle(new Request('http://local/index', body));
      const got = await p.plug.handle(new Request('http://local/index', body));
      expect([got.status, validationHead(await got.text())]).toEqual([want.status, validationHead(await want.text())]);
    }
  });

  test('while draining: /index is 503 before the body is checked, /health says so, in both', async () => {
    const p = pair(true);
    for (const [path, init] of [['/index', json({ doc_id: 'x' })], ['/index', json({ doc_id: '  ' })], ['/health', undefined], ['/jobs', undefined]] as Array<[string, RequestInit | undefined]>) {
      const want = await p.coreApp.handle(new Request(`http://local${path}`, init));
      const got = await p.plug.handle(new Request(`http://local${path}`, init));
      expect([got.status, await got.text()]).toEqual([want.status, await want.text()]);
    }
  });

  test('drain flips the flag in both', async () => {
    const p = pair();
    await p.coreApp.handle(new Request('http://local/drain', { method: 'POST' }));
    await p.plug.handle(new Request('http://local/drain', { method: 'POST' }));
    expect(p.drained()).toEqual([true, true]);
  });

  test('SSE: same headers, same frames byte for byte, in the same order', async () => {
    const p = pair();
    const events: WorkerEvent[] = [
      { type: 'claimed', job: { id: 'j1', docId: 'doc-1', modelKey: 'bge-m3', collection: 'c' } },
      { type: 'done', job: { id: 'j1', docId: 'doc-1', modelKey: 'bge-m3', collection: 'c' }, durationMs: 12 },
      { type: 'error', job: { id: 'j2', docId: 'doc-2', modelKey: 'bge-m3', collection: 'c' }, error: 'Ollama timeout' },
      { type: 'doc_missing', job: { id: 'j3', docId: 'doc-3', modelKey: 'bge-m3', collection: 'c' } },
      { type: 'idle', modelKey: 'bge-m3' },
    ];
    const read = async (res: Response, publish: (e: WorkerEvent) => void) => {
      const reader = res.body!.getReader();
      for (const e of events) publish(e);
      let text = '';
      while (text.split('\n\n').length <= events.length) text += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      return text;
    };
    const want = await p.coreApp.handle(new Request('http://local/events'));
    const got = await p.plug.handle(new Request('http://local/events'));
    for (const h of ['content-type', 'cache-control', 'connection']) expect(got.headers.get(h)).toBe(want.headers.get(h));
    expect(got.status).toBe(want.status);
    const [wantText, gotText] = [await read(want, p.coreBus.publish), await read(got, p.plugBus.publish)];
    expect(gotText).toBe(wantText);
    expect(gotText.split('\n\n').filter(Boolean).map((f) => f.split('\n')[0])).toEqual(['event: claimed', 'event: done', 'event: error', 'event: doc_missing', 'event: idle']);
  });
});
