// The loader contract: this plugin goes through arra's REAL loader (src/plugins/unified-loader.ts) and the catalog reader
// (src/catalog/installed.ts, what installPlugin runs on a fresh clone). Needs ARRA_CORE_SRC; skips without.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { join } from 'node:path';
import { CORE, tempDir } from './helpers.ts';

const ROOT = path.join(import.meta.dir, '..');
const suite = CORE ? describe : describe.skip;

function stage(): { base: string; dir: string } {
  const base = tempDir('indexer-daemon-contract-');
  const dir = join(base, 'indexer-daemon');
  fs.cpSync(ROOT, dir, { recursive: true, filter: (src) => !/(^|\/)(\.git|node_modules|tests)(\/|$)/.test(src.slice(ROOT.length)) });
  return { base, dir };
}

suite('arra\'s loader and catalog reader', () => {
  test('one plugin, no warnings, status ok, a server entry that is not autostarted', async () => {
    const { loadUnifiedPlugins } = await import(join(CORE!, 'plugins', 'unified-loader.ts'));
    const warnings: string[] = [];
    const { base } = stage();
    const runtime = await loadUnifiedPlugins({ dirs: [base], warn: (m: string) => warnings.push(m), timeoutMs: 2000 });
    expect(warnings).toEqual([]);
    expect(runtime.pluginStatuses()).toEqual([{ name: 'indexer-daemon', status: 'ok' }]);
    expect(runtime.servers).toHaveLength(1);
    expect(runtime.servers[0]).toMatchObject({ plugin: 'indexer-daemon', command: 'bun', args: ['serve.ts'], healthPath: '/health', autostart: false, routePrefix: '/api/plugins/indexer-daemon/server' });
    expect(runtime.servers[0].port).toBeUndefined(); // nothing was started by loading it
    await runtime.stop?.();
  });

  test('the catalog reader keeps what it provides: a server, no pages, no menu', async () => {
    const { readInstalled } = await import(join(CORE!, 'catalog', 'installed.ts'));
    const found = readInstalled(stage().dir);
    expect(found).not.toBeNull();
    expect(found.def.name).toBe('indexer-daemon');
    expect([...found.def.provides]).toContain('server');
    expect(found.def.pages ?? []).toEqual([]);
  });
});
