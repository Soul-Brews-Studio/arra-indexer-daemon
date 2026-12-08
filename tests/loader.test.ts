// Through arra's own plugin-server loader (src/plugins/unified-server.ts), against a temp database holding a big pending
// queue. Shows two things the safety rule rests on: autostart:false only skips the boot start (the first request to
// /api/plugins/indexer-daemon/server/* starts the process anyway), and the process then claims nothing. Needs ARRA_CORE_SRC.
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import path from 'node:path';
import { join } from 'node:path';
import { JOBS_SQL, CORE, tempDir } from './helpers.ts';

const ROOT = path.join(import.meta.dir, '..');
const suite = CORE ? describe : describe.skip;
const loader = CORE ? await import(join(CORE, 'plugins', 'unified-server.ts')) : undefined;
const { Elysia } = CORE ? await import(Bun.resolveSync('elysia', CORE)) : ({} as { Elysia: never });

const PENDING = 200_000;
const dbPath = path.join(tempDir('loader-'), 'oracle.db');
const server = { plugin: 'indexer-daemon', dir: ROOT, routePrefix: '/api/plugins/indexer-daemon/server', command: 'bun', args: ['serve.ts'], healthPath: '/health', autostart: false };

function seed() {
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(JOBS_SQL);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${PENDING})
    INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, created_at) SELECT 'p' || i, 'doc-' || i, 'bge-m3', 'oracle_knowledge_bge_m3', 'pending', i FROM n`);
  db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
    INSERT INTO indexing_jobs (id, doc_id, model_key, collection, status, created_at, finished_at) SELECT 'd' || i, 'doc-d' || i, 'bge-m3', 'oracle_knowledge_bge_m3', 'done', i, i FROM n`);
  db.close();
}
const counts = () => { const db = new Database(dbPath, { readonly: true }); const r = db.query("SELECT status, count(*) AS n, sum(attempts) AS a FROM indexing_jobs GROUP BY status ORDER BY status").all(); db.close(); return JSON.stringify(r); };

afterAll(async () => { await loader?.stopUnifiedPluginServers([server]); });

suite('arra\'s loader', () => {
  test('autostart:false does not start it at boot, the first proxied request does, and it claims nothing', async () => {
    process.env.ORACLE_DB_PATH = dbPath;
    process.env.ARRA_PLUGIN_START_TIMEOUT_MS = '8000';
    seed();
    const before = counts();
    const runtime = await loader.startUnifiedPluginServers([server], () => {});
    expect(runtime.started).toBe(0); // autostart:false: the boot start skipped it
    const app = new Elysia().use(loader.unifiedPluginServerRoutes([server]));

    const t0 = performance.now();
    const health = await app.handle(new Request('http://local/api/plugins/indexer-daemon/server/health'));
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, healthy: true, plugin: 'indexer-daemon' });

    // /health on the real queue shape answers inside the loader's 500 ms health timeout (it reads the partial index)
    // The loader answers /server/health itself (its own status JSON), so the daemon's own GET /health (queue_depth, models)
    // is NOT reachable through arra: only on the daemon's port. Everything else is proxied.
    expect(await (await app.handle(new Request('http://local/api/plugins/indexer-daemon/server/health/'))).json()).toMatchObject({ ok: true, healthy: true, healthPath: '/health' });
    console.log(`loader: first request (spawn + health) ${Math.round(performance.now() - t0)} ms, queue ${PENDING} pending + 100000 done`);

    const jobs = await app.handle(new Request('http://local/api/plugins/indexer-daemon/server/jobs?status=pending&limit=3'));
    expect(((await jobs.json()) as { count: number }).count).toBe(3);

    await Bun.sleep(1500); // many poll periods (1000 ms) if a worker were running
    expect(counts()).toBe(before);
  }, 30_000);
});
