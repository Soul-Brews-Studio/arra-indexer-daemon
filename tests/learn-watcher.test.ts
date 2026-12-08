// The learn watcher over a fake source: which folders it watches, what it stores, what it queues. No core, no database.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { learnRoots, startLearnWatcher, type LearnSource } from '../learn-watcher.ts';
import { tempDir } from './helpers.ts';

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitFor(check: () => boolean, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await wait(20); }
  throw new Error('timed out waiting for the learn watcher');
}

let root: string;
let stops: Array<() => void> = [];
const quiet = { log: () => {}, warn: () => {} };

function fakeSource(known: Record<string, string[]> = {}) {
  const calls = { stored: [] as string[], queued: [] as string[][] };
  const source: LearnSource = {
    existingIds: (sourceFile) => known[sourceFile] ?? [],
    store: (_root, filePath) => { calls.stored.push(path.relative(root, filePath).split(path.sep).join('/')); return [`doc:${path.basename(filePath)}`]; },
    enqueue: (ids) => { calls.queued.push(ids); return ids.length; },
  };
  return { source, calls };
}
function watch(source: LearnSource) {
  const stop = startLearnWatcher({ source, repoRoot: root, debounceMs: 20, log: quiet });
  stops.push(stop);
  return stop;
}

beforeEach(() => { root = tempDir('learn-watcher-'); });
afterEach(() => { for (const s of stops.splice(0)) s(); fs.rmSync(root, { recursive: true, force: true }); });

describe('startLearnWatcher', () => {
  it('re-queues the ids of an already-indexed learning file when it changes, without storing again', async () => {
    const dir = path.join(root, 'ψ', 'memory', 'learnings');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'note.md');
    fs.writeFileSync(file, 'initial');
    const { source, calls } = fakeSource({ 'ψ/memory/learnings/note.md': ['learning-note'] });
    watch(source);
    await wait(100); // fs.watch on macOS can miss a write made in the same instant it was registered
    fs.writeFileSync(file, 'updated');
    await waitFor(() => calls.queued.length > 0);
    expect(calls.queued[0]).toEqual(['learning-note']);
    expect(calls.stored).toEqual([]);
  });

  it('stores and queues a new ψ/learn file, and one created under a directory made after start', async () => {
    const { source, calls } = fakeSource();
    watch(source);
    await wait(50);
    const file = path.join(root, 'ψ', 'learn', 'Soul-Brews-Studio', 'demo', 'new-tree.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '# New Tree');
    await waitFor(() => calls.queued.length > 0);
    expect(calls.stored).toEqual(['ψ/learn/Soul-Brews-Studio/demo/new-tree.md']);
    expect(calls.queued[0]).toEqual(['doc:new-tree.md']);
  });

  it('boot scan stores a memory/learnings file that has no document yet, and a project-first vault ψ/learn file', async () => {
    const mem = path.join(root, 'ψ', 'memory', 'learnings', 'fresh.md');
    const proj = path.join(root, 'github.com', 'Soul-Brews-Studio', 'demo', 'ψ', 'learn', 'codex', 'note.md');
    for (const f of [mem, proj]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '# x\n\n## y\n\nz'); }
    const { source, calls } = fakeSource();
    watch(source);
    await waitFor(() => calls.queued.length === 2);
    expect(calls.stored.sort()).toEqual(['github.com/Soul-Brews-Studio/demo/ψ/learn/codex/note.md', 'ψ/memory/learnings/fresh.md']);
  });

  it('ignores non-markdown files', async () => {
    const dir = path.join(root, 'ψ', 'memory', 'learnings');
    fs.mkdirSync(dir, { recursive: true });
    const { source, calls } = fakeSource();
    watch(source);
    await wait(100);
    fs.writeFileSync(path.join(dir, 'note.txt'), 'changed');
    await wait(200);
    expect(calls).toEqual({ stored: [], queued: [] });
  });

  it('a store that throws is warned about and nothing is queued; the watcher keeps going', async () => {
    const warned: unknown[][] = [];
    const calls = { queued: 0 };
    const source: LearnSource = { existingIds: () => [], store: () => { throw new Error('disk full'); }, enqueue: () => { calls.queued++; return 0; } };
    const dir = path.join(root, 'ψ', 'learn');
    fs.mkdirSync(dir, { recursive: true });
    stops.push(startLearnWatcher({ source, repoRoot: root, debounceMs: 20, log: { log: () => {}, warn: (...a) => { warned.push(a); } } }));
    await wait(100);
    fs.writeFileSync(path.join(dir, 'a.md'), '# a');
    await waitFor(() => warned.length > 0);
    expect(String(warned[0][0])).toContain('failed to index');
    expect(calls.queued).toBe(0);
  });

  it('stop() ends the watching: a write after it queues nothing', async () => {
    const dir = path.join(root, 'ψ', 'learn');
    fs.mkdirSync(dir, { recursive: true });
    const { source, calls } = fakeSource();
    const stop = watch(source);
    stop();
    fs.writeFileSync(path.join(dir, 'late.md'), '# late');
    await wait(200);
    expect(calls.queued).toEqual([]);
  });
});

describe('learnRoots', () => {
  it('memory/learnings and ψ/learn at the root, then the same two under each project ψ dir', () => {
    fs.mkdirSync(path.join(root, 'github.com', 'org', 'repo', 'ψ'), { recursive: true });
    fs.mkdirSync(path.join(root, 'gitlab.com', 'org', 'other', 'ψ'), { recursive: true });
    const rel = learnRoots(root).map((r) => path.relative(root, r).split(path.sep).join('/'));
    expect(rel).toEqual([
      'ψ/memory/learnings', 'ψ/learn',
      'github.com/org/repo/ψ/memory/learnings', 'github.com/org/repo/ψ/learn',
      'gitlab.com/org/other/ψ/memory/learnings', 'gitlab.com/org/other/ψ/learn',
    ]);
  });
});
