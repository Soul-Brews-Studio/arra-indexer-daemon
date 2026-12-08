// The real entry point as a child process (`bun serve.ts`), the way arra's loader starts it: a port in the environment,
// cwd = the plugin folder, config from plugin.json. Temp database only; the process never sees the real data folder.
import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { loadSettings } from '../settings.ts';
import { startDaemon } from '../serve.ts';
import { tempDbFile, tempDir } from './helpers.ts';

const ROOT = path.join(import.meta.dir, '..');
const children: Array<ReturnType<typeof Bun.spawn>> = [];
afterEach(() => { for (const c of children.splice(0)) c.kill(); });

/** The plugin folder copied to a temp dir, with `config` merged into plugin.json (the way an operator edits it). */
function copyPlugin(config: Record<string, unknown>): string {
  const dir = tempDir('indexer-daemon-plugin-');
  for (const f of fs.readdirSync(ROOT)) if (f.endsWith('.ts')) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  fs.cpSync(path.join(ROOT, 'routes'), path.join(dir, 'routes'), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  manifest.config = { ...manifest.config, ...config };
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
  return dir;
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') });
  const { port } = s;
  await s.stop(true);
  return port!;
}

async function spawnDaemon(dir: string, dbPath: string, env: Record<string, string> = {}) {
  const port = await freePort();
  const child = Bun.spawn(['bun', 'serve.ts'], { cwd: dir, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ORACLE_DB_PATH: dbPath, ARRA_PLUGIN_PORT: String(port), PORT: String(port), ...env } });
  children.push(child);
  return { child, port, base: `http://127.0.0.1:${port}` };
}

async function waitFor(fn: () => Promise<boolean>, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return true; } catch { /* not up yet */ } await Bun.sleep(50); }
  return false;
}

const states = (file: string) => { const db = new Database(file, { readonly: true }); const rows = db.query('SELECT id, status, attempts, claimed_at FROM indexing_jobs ORDER BY id').all(); db.close(); return JSON.stringify(rows); };

describe('bun serve.ts, as the loader starts it', () => {
  test('on the port the loader gives, with the shipped config (claim false): /health answers, the queue is untouched, drain and SIGTERM work', async () => {
    const dbPath = tempDbFile(40);
    const before = states(dbPath);
    const { child, base } = await spawnDaemon(copyPlugin({}), dbPath);
    expect(await waitFor(async () => (await fetch(`${base}/health`)).ok)).toBe(true);
    const health = await (await fetch(`${base}/health`)).json() as Record<string, unknown>;
    expect(health).toMatchObject({ status: 'ok', service: 'arra-indexer', shutting_down: false, models: [] });
    expect(health.queue_depth).toEqual({ 'bge-m3': 40 }); // visible, and untouched below
    const jobs = await (await fetch(`${base}/jobs?limit=5`)).json() as { count: number };
    expect(jobs.count).toBe(5);
    await Bun.sleep(300);
    expect(states(dbPath)).toBe(before); // nothing claimed, nothing embedded
    expect(await (await fetch(`${base}/drain`, { method: 'POST' })).json()).toEqual({ status: 'draining' });
    child.kill('SIGTERM');
    expect(await child.exited).toBe(0);
  });

  test('config models make /health list them and count the pending jobs per model', async () => {
    const dbPath = tempDbFile(7);
    const { base } = await spawnDaemon(copyPlugin({ models: { 'bge-m3': { collection: 'oracle_knowledge_bge_m3' } } }), dbPath);
    expect(await waitFor(async () => (await fetch(`${base}/health`)).ok)).toBe(true);
    expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ queue_depth: { 'bge-m3': 7 }, models: ['bge-m3'] });
  });

  test('claim true but no embedder (no ARRA_CORE_SRC): it exits 1 with the reason and the queue is untouched', async () => {
    const dbPath = tempDbFile(40);
    const before = states(dbPath);
    const { child } = await spawnDaemon(copyPlugin({ claim: true, models: { 'bge-m3': { collection: 'c' } } }), dbPath, { ARRA_CORE_SRC: '' });
    expect(await child.exited).toBe(1);
    expect(await new Response(child.stderr as ReadableStream).text()).toContain('ARRA_CORE_SRC');
    expect(states(dbPath)).toBe(before);
  });

  test('a database path that does not exist is an error, not an empty database', async () => {
    const dir = tempDir();
    const { child } = await spawnDaemon(copyPlugin({}), path.join(dir, 'missing.db'));
    expect(await child.exited).toBe(1);
    expect(fs.existsSync(path.join(dir, 'missing.db'))).toBe(false);
  });
});

describe('startDaemon in-process', () => {
  test('claim true with no embedder rejects and leaves no listener behind', async () => {
    const dbPath = tempDbFile(3);
    const settings = { ...loadSettings({ ORACLE_DB_PATH: dbPath, ARRA_PLUGIN_PORT: '0' }), claim: true, models: { m: { collection: 'c' } } };
    await expect(startDaemon(settings, { log: () => {}, warn: () => {} })).rejects.toThrow('ARRA_CORE_SRC');
  });

  test('claim false: listens on the port, answers, stops cleanly', async () => {
    const dbPath = tempDbFile(3);
    const running = await startDaemon(loadSettings({ ORACLE_DB_PATH: dbPath, ARRA_PLUGIN_PORT: '0' }), { log: () => {}, warn: () => {} });
    expect((await fetch(`http://127.0.0.1:${running.port}/health`)).status).toBe(200);
    await running.stop();
    await expect(fetch(`http://127.0.0.1:${running.port}/health`)).rejects.toBeDefined();
  });
});
