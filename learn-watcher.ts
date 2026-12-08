// learn-watcher.ts: re-index learn Markdown when it changes under psi/memory/learnings, psi/learn and each project's psi dir.
// Port of core's src/indexer/learn-watcher.ts. What core owns is handed in as `source`: reading a file into documents and
// storing them (learn-doc-source.ts: chunking, FTS, pointers) and the queue rules. OFF by default (config.learnWatcher):
// arra-watcher already watches psi/learn, and two watchers of one folder can double-queue (see PHASE-B.md, section 0).
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_LEARN_REL, PSI_LEARN_REL, discoverProjectPsiDirs, isMarkdownFile, isMemoryLearningSource, isPsiLearnSource, normalizeSourceFile } from './learn-paths.ts';
import { isWithinRoot, listDirs, listFiles, safeClearTimeout, safeClose, watchDir } from './watch-utils.ts';

export interface LearnSource {
  /** Ids of the live learning documents of one source file (already indexed by the main indexer or an earlier pass). */
  existingIds(sourceFile: string): string[];
  /** Read one file into documents and store them (SQLite + FTS). Core's readLearningDocuments + storeSqliteDocuments. */
  store(repoRoot: string, filePath: string): string[];
  /** Queue vector jobs for these ids, skipping a doc that already has a pending or claimed job. Returns jobs queued. */
  enqueue(ids: string[]): number;
}

export interface LearnWatcherOptions {
  source: LearnSource;
  /** Repo root that owns the psi memory and learn sources. */
  repoRoot: string;
  /** Debounce window in ms to collapse bursty editor saves (default 250, core's). */
  debounceMs?: number;
  log?: Pick<Console, 'log' | 'warn'>;
}

export type StopWatch = () => void;

const DEFAULT_DEBOUNCE_MS = 250;

/** The folders watched: memory/learnings and psi/learn at the root, and the same two under every project psi dir. */
export function learnRoots(root: string): string[] {
  const roots = [path.join(root, MEMORY_LEARN_REL), path.join(root, PSI_LEARN_REL)];
  for (const psiDir of discoverProjectPsiDirs(root, fs)) roots.push(path.join(psiDir, 'memory', 'learnings'), path.join(psiDir, 'learn'));
  return roots.filter((dir, index, all) => all.indexOf(dir) === index);
}

const shouldAutoStore = (sourceFile: string) => isPsiLearnSource(sourceFile) || isMemoryLearningSource(sourceFile);

/** Start watching. Returns a stop function that closes every fs watcher and clears pending timers. */
export function startLearnWatcher({ source, repoRoot, debounceMs = DEFAULT_DEBOUNCE_MS, log = console }: LearnWatcherOptions): StopWatch {
  const root = path.resolve(repoRoot);
  const roots = learnRoots(root).filter((dir) => {
    try { fs.mkdirSync(dir, { recursive: true }); return true; } catch { return false; }
  });
  if (roots.length === 0) return () => {};

  const watchers: fs.FSWatcher[] = [];
  const watchedDirs = new Set<string>();
  const pending = new Map<string, ReturnType<typeof setTimeout>>();

  const timerFor = (filePath: string, fn: () => void) => {
    safeClearTimeout(pending.get(filePath));
    pending.set(filePath, setTimeout(() => { pending.delete(filePath); fn(); }, debounceMs));
  };

  const indexOrQueue = (filePath: string) => {
    const fullPath = path.resolve(filePath);
    if (!roots.some((sourceRoot) => isWithinRoot(sourceRoot, fullPath))) return;
    let stat: fs.Stats;
    try { stat = fs.statSync(fullPath); } catch { return; }
    if (stat.isDirectory()) { addWatchers(fullPath); indexTree(fullPath); return; }
    if (!stat.isFile() || !isMarkdownFile(fullPath)) return;

    const sourceFile = normalizeSourceFile(root, fullPath);
    let ids = source.existingIds(sourceFile);
    if (ids.length === 0 && shouldAutoStore(sourceFile)) {
      try { ids = source.store(root, fullPath); } catch (error) {
        log.warn(`[learn-watch] failed to index ${sourceFile}:`, error);
        return;
      }
    }
    if (ids.length === 0) { log.log(`[learn-watch] no oracle_documents rows for ${sourceFile}`); return; }
    try { source.enqueue(ids); } catch (error) { log.warn(`[learn-watch] failed to queue ${sourceFile}:`, error); }
  };

  function indexTree(dir: string): void {
    for (const filePath of listFiles(dir, isMarkdownFile)) indexOrQueue(filePath);
  }

  function addWatchers(dir: string): void {
    for (const childDir of listDirs(dir)) {
      if (watchedDirs.has(childDir)) continue;
      const watcher = watchDir(childDir, (candidate) => timerFor(candidate, () => indexOrQueue(candidate)));
      if (!watcher) continue;
      watchedDirs.add(childDir);
      watchers.push(watcher);
    }
  }

  for (const sourceRoot of roots) addWatchers(sourceRoot);
  // Boot scan: only files with no document yet (indexed ones are queued when they change, not on every start).
  for (const sourceRoot of roots) {
    for (const filePath of listFiles(sourceRoot, isMarkdownFile)) {
      if (source.existingIds(normalizeSourceFile(root, filePath)).length === 0) indexOrQueue(filePath);
    }
  }

  return () => {
    for (const [p, timer] of pending) { safeClearTimeout(timer); pending.delete(p); }
    safeClose(watchers);
  };
}
