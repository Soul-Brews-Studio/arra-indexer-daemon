// record-golden.ts: records what core's own indexer daemon answered (src/routes/indexer-daemon/, wrapped with the daemon's onError) into
// tests/golden/*.json, request by request on a fixed set of jobs. Run it ONCE against an arra checkout that still has those routes:
//   ARRA_CORE_SRC=/path/to/arra/src bun scripts/record-golden.ts
// After core removed them (#3141) the recording is all that is left of "what core answered": tests/golden.test.ts holds the plugin to it.
import { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CASES, JOB_ROWS, MODELS, SSE_EVENTS } from '../tests/golden-cases.ts';

const core = process.env.ARRA_CORE_SRC;
if (!core) throw new Error('set ARRA_CORE_SRC to an arra src/ folder that still has routes/indexer-daemon');
const { Elysia } = await import(Bun.resolveSync('elysia', core));
const { daemonApiPlugin, makeEventBus } = await import(join(core, 'routes', 'indexer-daemon', 'index.ts'));
const { enqueueIndexJob } = await import(join(core, 'indexer', 'jobs.ts'));
void enqueueIndexJob;

const normalise = (text: string) => text.replace(/idx-\d+-([a-z0-9]+)-[a-z0-9]+/g, 'idx-N-$1-R');
/** Elysia's validation text carries TypeBox internals; only its first fields are recorded. */
function validationHead(text: string) {
  try { const inner = JSON.parse(JSON.parse(text).error); return { type: inner.type, on: inner.on, property: inner.property, message: inner.message, summary: inner.summary }; } catch { return undefined; }
}

function build(shutdown: boolean) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE indexing_jobs (id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, model_key TEXT NOT NULL, collection TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')*1000), claimed_at INTEGER, finished_at INTEGER, error TEXT);`);
  for (const r of JOB_ROWS) db.query('INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, attempts, created_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(r.id, r.doc_id, r.model_key, r.collection, r.status, r.attempts, r.created_at, r.error);
  let drained = false;
  const bus = makeEventBus();
  const app = new Elysia().onError(({ error, set }: { error: { message?: string }; set: { status: number } }) => { set.status = 500; return { error: error?.message ?? String(error) }; })
    .use(daemonApiPlugin({ db, models: MODELS, isShuttingDown: () => shutdown || drained, requestShutdown: () => { drained = true; }, subscribe: bus.subscribe }));
  return { db, app, bus, drained: () => drained };
}
const rowsOf = (db: Database) => db.query('SELECT doc_id, model_key, collection, status, attempts FROM indexing_jobs ORDER BY doc_id, model_key, id').all();

const out: unknown[] = [];
for (const c of CASES) {
  const t = build(c.shutdown === true);
  const res = await t.app.handle(new Request(`http://local${c.path}`, c.init));
  const text = await res.text();
  const head = validationHead(text);
  out.push({ label: c.label, shutdown: c.shutdown ?? false, status: res.status, contentType: res.headers.get('content-type'), ...(head ? { validation: head } : { body: normalise(text) }), drained: t.drained(), rows: rowsOf(t.db) });
}
writeFileSync(join(import.meta.dir, '..', 'tests', 'golden', 'routes.json'), `[\n${out.map((o) => JSON.stringify(o)).join(',\n')}\n]\n`);

const t = build(false);
const res = await t.app.handle(new Request('http://local/events'));
const reader = res.body!.getReader();
for (const e of SSE_EVENTS) t.bus.publish(e);
let text = '';
while (text.split('\n\n').length <= SSE_EVENTS.length) text += new TextDecoder().decode((await reader.read()).value);
await reader.cancel();
writeFileSync(join(import.meta.dir, '..', 'tests', 'golden', 'sse.json'), `${JSON.stringify({ status: res.status, headers: Object.fromEntries(['content-type', 'cache-control', 'connection'].map((h) => [h, res.headers.get(h)])), frames: text }, null, 1)}\n`);
console.log(`recorded ${out.length} cases and the SSE stream`);
process.exit(0);
