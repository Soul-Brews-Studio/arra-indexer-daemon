// Through arra's own plugin loader and the REAL host.indexing / host.vector.connect of arra, on a temp database (setup.ts moves the data dir):
// plugin.json is accepted, the five routes answer under /api/indexer-daemon, and the safety rule holds against core's real queue: with claim
// false nothing is claimed (the job count and every row are unchanged after the wait), with claim true three jobs on a temp database reach
// done with a stub embedder. Only the embedder and the vector store are stubbed (core's setHostVectorBackend). Needs arra's source; skips without.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CORE, sleep, waitFor } from './helpers.ts';

const PLUGIN_DIR = join(import.meta.dir, '..');
const BASE = '/api/indexer-daemon';
const stored: Array<{ id: string; document: string; vector?: number[] }> = [];
let embedCalls = 0;

type Staged = { runtime: any; app: any; dir: string };
const warnings: string[] = [];
const staged: Staged[] = [];

async function stage(config: Record<string, unknown>): Promise<Staged> {
  const dir = mkdtempSync(join(tmpdir(), 'indexer-daemon-plugins-'));
  cpSync(PLUGIN_DIR, join(dir, 'indexer-daemon'), { recursive: true, filter: (src) => !/\/(\.git|tests|node_modules)(\/|$)/.test(src) });
  const file = join(dir, 'indexer-daemon', 'plugin.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...manifest, config: { ...manifest.config, ...config } }));
  const { loadUnifiedPlugins } = await import(join(CORE!, 'plugins/unified-loader.ts'));
  const { Elysia } = await import(Bun.resolveSync('elysia', CORE!));
  const runtime = await loadUnifiedPlugins({ dirs: [dir], warn: (m: string) => warnings.push(m) });
  const app = new Elysia();
  for (const route of runtime.routes) app.use(route);
  const out = { runtime, app, dir };
  staged.push(out);
  return out;
}

describe.skipIf(!CORE)('through the arra loader, core\'s real queue', () => {
  let sqlite: any;
  const rows = () => sqlite.query('SELECT id, status, attempts, error FROM indexing_jobs ORDER BY id').all();
  const seedJob = (id: string, doc: string, at: number) => sqlite.prepare("INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, created_at) VALUES (?, ?, 'bge-m3', 'col_stub', 'pending', ?)").run(id, doc, at);
  const call = async (app: any, method: string, path: string, init: RequestInit = {}) => {
    const res = await app.handle(new Request(`http://local${path}`, { method, ...init }));
    return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
  };

  beforeAll(async () => {
    ({ sqlite } = await import(join(CORE!, 'db/index.ts')));
    const { setHostVectorBackend } = await import(join(CORE!, 'plugins/sdk/vector.ts'));
    setHostVectorBackend({
      models: () => ({ 'bge-m3': { collection: 'col_stub', model: 'stub' } }),
      store: async () => ({ query: async () => ({ ids: [], documents: [], metadatas: [], distances: [] }), addDocuments: async (docs: any[]) => { stored.push(...docs); } }),
      embedder: () => ({ embed: async (texts: string[]) => { embedCalls += texts.length; return texts.map((t) => [t.length, 1]); } }),
    });
    const now = Date.now();
    for (const [id, text] of [['doc-1', 'first document'], ['doc-2', 'second document'], ['doc-3', 'third document']]) {
      sqlite.prepare('INSERT INTO oracle_documents (id, type, source_file, concepts, created_at, updated_at, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, 'learning', `ψ/${id}.md`, '[]', now, now, now);
      sqlite.prepare('INSERT INTO oracle_fts (id, content, concepts) VALUES (?, ?, ?)').run(id, text, '');
    }
  });
  afterAll(async () => {
    for (const s of staged) { await s.runtime?.stop(); rmSync(s.dir, { recursive: true, force: true }); }
    const { setHostVectorBackend } = await import(join(CORE!, 'plugins/sdk/vector.ts'));
    setHostVectorBackend(null);
  });

  test('claim false: one healthy plugin, five routes, no side process, and after a wait no job is touched', async () => {
    const { runtime, app } = await stage({ claim: false, pollIntervalMs: 10 });
    expect(warnings).toEqual([]);
    expect(runtime.pluginStatuses()).toEqual([{ name: 'indexer-daemon', status: 'ok' }]);
    expect(runtime.servers).toEqual([]);
    expect(runtime.routes.length).toBe(5);
    seedJob('j1', 'doc-1', 1); seedJob('j2', 'doc-2', 2); seedJob('j3', 'doc-3', 3);
    const before = JSON.stringify(rows());
    await runtime.init();
    await sleep(1500); // ~150 polls of a 10 ms worker, if there were one
    expect(JSON.stringify(rows())).toBe(before);
    expect(embedCalls).toBe(0);
    expect(stored).toEqual([]);

    const health = await call(app, 'GET', `${BASE}/health`);
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text)).toEqual({ status: 'ok', service: 'arra-indexer', shutting_down: false, queue_depth: { 'bge-m3': 3 }, models: ['bge-m3'] });
    const list = JSON.parse((await call(app, 'GET', `${BASE}/jobs?status=pending&limit=2`)).text);
    expect(list.count).toBe(2);
    expect(list.jobs.map((j: any) => j.id)).toEqual(['j3', 'j2']);
    expect(JSON.stringify(rows())).toBe(before); // reading the queue claims nothing
  });

  test('POST /index through core: a document that exists is queued once, a missing one is told, a bad body is a 400', async () => {
    const { app } = staged[0];
    const json = (body: unknown): RequestInit => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const first = JSON.parse((await call(app, 'POST', `${BASE}/index`, json({ doc_id: 'doc-1', model_key: 'bge-m3' }))).text);
    expect(first).toEqual({ jobs: [], skipped: 1 }); // doc-1 already has a pending job
    sqlite.prepare("DELETE FROM indexing_jobs WHERE id = 'j1'").run();
    const second = JSON.parse((await call(app, 'POST', `${BASE}/index`, json({ doc_id: 'doc-1' }))).text);
    expect(second.jobs).toEqual([{ id: expect.stringMatching(/^idx-\d+-bgem3-/), docId: 'doc-1', modelKey: 'bge-m3', collection: 'col_stub' }]);
    expect(JSON.parse((await call(app, 'POST', `${BASE}/index`, json({ doc_id: 'ghost' }))).text)).toEqual({ jobs: [], errors: ['ghost: no such document'] });
    expect(await call(app, 'POST', `${BASE}/index`, json({ doc_id: '   ' }))).toMatchObject({ status: 400, text: '{"error":"doc_id required"}' });
    expect((await call(app, 'POST', `${BASE}/index`, json({ doc_id: 'x', model_key: 'nope' }))).status).toBe(400);
  });

  test('three places where arra\'s router answers before any handler, so not core\'s old daemon bytes: an unparsable JSON body is 400 Bad Request (the daemon: 500 { error }), the same on /drain (the daemon: 200), OPTIONS is 404', async () => {
    const { app } = staged[0];
    const json = { headers: { 'content-type': 'application/json' } };
    expect(await call(app, 'POST', `${BASE}/index`, { ...json, body: '{not json' })).toMatchObject({ status: 400, text: 'Bad Request' });
    expect(await call(app, 'POST', `${BASE}/drain`, { ...json, body: 'garbage' })).toMatchObject({ status: 400, text: 'Bad Request' });
    expect((await call(app, 'OPTIONS', `${BASE}/health`)).status).toBe(404);
    expect((await call(app, 'GET', `${BASE}/health/`)).status).toBe(200); // a trailing slash and HEAD still work
    expect((await call(app, 'HEAD', `${BASE}/health`)).status).toBe(200);
    expect(await call(app, 'POST', `${BASE}/drain`, { headers: { 'content-type': 'text/plain' }, body: 'garbage' })).toMatchObject({ status: 200, text: '{"status":"draining"}' });
  });

  test('the host router answers what the plugin does not: a wrong verb is a 404, and the old root paths are not served', async () => {
    const { app } = staged[0];
    expect((await call(app, 'POST', `${BASE}/health`)).status).toBe(404);
    expect((await call(app, 'GET', `${BASE}/index`)).status).toBe(404);
    for (const old of ['/health', '/jobs', '/index', '/events', '/drain']) expect((await call(app, 'GET', old)).status).toBe(404);
  });

  test('claim true: three jobs on a temp database reach done, the vectors are stored with their text, and /events shows it frame by frame', async () => {
    sqlite.exec('DELETE FROM indexing_jobs');
    const { runtime, app } = await stage({ claim: true, pollIntervalMs: 10 });
    await runtime.init();
    const sse = await app.handle(new Request(`http://local${BASE}/events`));
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toBe('text/event-stream');
    const reader = sse.body!.getReader();
    seedJob('k1', 'doc-1', 1); seedJob('k2', 'doc-2', 2); seedJob('k3', 'doc-3', 3);
    let text = '';
    const started = Date.now();
    while ((text.match(/^event: done$/gm) ?? []).length < 3 && Date.now() - started < 5000) {
      const read = await Promise.race([reader.read(), sleep(1000).then(() => undefined)]);
      if (read && !read.done) text += new TextDecoder().decode(read.value);
    }
    await reader.cancel();
    expect((text.match(/^event: done$/gm) ?? []).length).toBe(3);
    expect((text.match(/^event: claimed$/gm) ?? []).length).toBe(3);
    await waitFor(() => rows().every((r: any) => r.status === 'done'));
    expect(rows()).toEqual([{ id: 'k1', status: 'done', attempts: 1, error: null }, { id: 'k2', status: 'done', attempts: 1, error: null }, { id: 'k3', status: 'done', attempts: 1, error: null }]);
    expect(stored.map((s) => [s.id, s.document, s.vector])).toEqual([['doc-1', 'first document', [14, 1]], ['doc-2', 'second document', [15, 1]], ['doc-3', 'third document', [14, 1]]]);
    const done = JSON.parse((await call(app, 'GET', `${BASE}/jobs?status=done`)).text);
    expect(done.count).toBe(3);
    expect(JSON.parse((await call(app, 'GET', `${BASE}/health`)).text).queue_depth).toEqual({});
  }, 15_000);

  test('a drain stops the workers: a job queued afterwards stays pending', async () => {
    const { app } = staged[1];
    expect(JSON.parse((await call(app, 'POST', `${BASE}/drain`)).text)).toEqual({ status: 'draining' });
    await sleep(100);
    seedJob('late', 'doc-1', 9);
    await sleep(300);
    expect(rows().find((r: any) => r.id === 'late')).toMatchObject({ status: 'pending', attempts: 0 });
    expect((await call(app, 'POST', `${BASE}/index`, { headers: { 'content-type': 'application/json' }, body: '{"doc_id":"doc-2"}' })).status).toBe(503);
  });

  test('not installed: the routes are 404, never a crash', async () => {
    const { loadUnifiedPlugins } = await import(join(CORE!, 'plugins/unified-loader.ts'));
    const { Elysia } = await import(Bun.resolveSync('elysia', CORE!));
    const empty = await loadUnifiedPlugins({ dirs: [mkdtempSync(join(tmpdir(), 'indexer-daemon-none-'))] });
    const bare = new Elysia();
    for (const route of empty.routes) bare.use(route);
    expect((await bare.handle(new Request(`http://local${BASE}/health`))).status).toBe(404);
  });
});
