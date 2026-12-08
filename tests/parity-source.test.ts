// The files copied from core stay copies: compared with core's own, minus the header lines and import specifiers that differ.
// Also the path helpers against core's, on a table. Needs ARRA_CORE_SRC; skips without.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { join } from 'node:path';
import { discoverProjectPsiDirs, isMarkdownFile, isMemoryLearningSource, isPsiLearnSource, normalizeSourceFile } from '../learn-paths.ts';
import { CORE, tempDir } from './helpers.ts';

const suite = CORE ? describe : describe.skip;
const read = (...p: string[]) => fs.readFileSync(join(...p), 'utf8');
const body = (s: string) => s.split('\n').filter((l) => !/^\s*(import|\/\/)/.test(l) && !/^\/?\*/.test(l.trim())).join('\n').trim();

suite('copies of core files', () => {
  test('watch-utils.ts is core\'s src/indexer/watch-utils.ts', () => {
    expect(body(read(import.meta.dir, '..', 'watch-utils.ts'))).toBe(body(read(CORE!, 'indexer', 'watch-utils.ts')));
  });
  test('upsert-vector.ts is core\'s src/indexer/upsert-vector.ts', () => {
    expect(body(read(import.meta.dir, '..', 'upsert-vector.ts'))).toBe(body(read(CORE!, 'indexer', 'upsert-vector.ts')));
  });
  test('routes/model.ts is core\'s src/routes/indexer-daemon/model.ts', () => {
    expect(body(read(import.meta.dir, '..', 'routes', 'model.ts'))).toBe(body(read(CORE!, 'routes', 'indexer-daemon', 'model.ts')));
  });
});

suite('learn path helpers against core', () => {
  const core = CORE ? require(join(CORE, 'indexer', 'learn-doc-source.ts')) : undefined;
  const discovery = CORE ? require(join(CORE, 'indexer', 'discovery.ts')) : undefined;
  const SOURCES = ['ψ/learn/a.md', 'ψ/learn/security-corpus/x.md', 'ψ/memory/learnings/n.md', 'github.com/o/r/ψ/learn/q.md', 'github.com/o/r/ψ/memory/learnings/q.md',
    'gitlab.com/o/r/ψ/learn/z.md', 'other.com/o/r/ψ/learn/z.md', 'ψ/inbox/a.md', 'README.md', 'ψ/learn', 'a/b/c.md'];

  test('isPsiLearnSource / isMemoryLearningSource / isMarkdownFile / normalizeSourceFile give core\'s answers', () => {
    for (const s of SOURCES) {
      expect([s, isPsiLearnSource(s)]).toEqual([s, core.isPsiLearnSource(s)]);
      expect([s, isMemoryLearningSource(s)]).toEqual([s, core.isMemoryLearningSource(s)]);
      expect([s, isMarkdownFile(s)]).toEqual([s, core.isMarkdownFile(s)]);
    }
    for (const f of ['/r/ψ/learn/a.md', '/r/x.md', '/elsewhere/y.md']) expect(normalizeSourceFile('/r', f)).toBe(core.normalizeSourceFile('/r', f));
  });

  test('discoverProjectPsiDirs finds the same dirs', () => {
    const root = tempDir('discover-');
    for (const d of ['github.com/o/r/ψ', 'gitlab.com/o/q/ψ', 'bitbucket.org/o/p/ψ', 'github.com/o/none', 'other.com/o/r/ψ']) fs.mkdirSync(path.join(root, d), { recursive: true });
    const quiet = console.log; console.log = () => {};
    try { expect(discoverProjectPsiDirs(root, fs).sort()).toEqual(discovery.discoverProjectPsiDirs(root).sort()); } finally { console.log = quiet; }
  });
});
