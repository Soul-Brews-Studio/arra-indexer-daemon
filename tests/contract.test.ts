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
  test('one plugin, no warnings, status ok, five routes and a lifecycle, and no side process', async () => {
    const { loadUnifiedPlugins } = await import(join(CORE!, 'plugins', 'unified-loader.ts'));
    const warnings: string[] = [];
    const { base } = stage();
    const runtime = await loadUnifiedPlugins({ dirs: [base], warn: (m: string) => warnings.push(m), timeoutMs: 2000 });
    expect(warnings).toEqual([]);
    expect(runtime.pluginStatuses()).toEqual([{ name: 'indexer-daemon', status: 'ok' }]);
    expect(runtime.servers).toEqual([]);
    expect(runtime.routes).toHaveLength(5);
    await runtime.stop?.();
  });

  test('the catalog reader keeps what it provides: api routes, no server, no pages, no menu', async () => {
    const { readInstalled } = await import(join(CORE!, 'catalog', 'installed.ts'));
    const found = readInstalled(stage().dir);
    expect(found).not.toBeNull();
    expect(found.def.name).toBe('indexer-daemon');
    expect([...found.def.provides]).toEqual(['api']);
    expect(found.def.pages ?? []).toEqual([]);
  });
});
