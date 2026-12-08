// watch-utils.ts: verbatim copy of core's src/indexer/watch-utils.ts (59 lines of fs, no core import). Same copy as arra-watcher's.
import fs from 'node:fs';
import path from 'node:path';

export function safeClose(watchers: Array<{ close: () => void }>): void {
  for (const watcher of watchers) {
    try { watcher.close(); } catch {}
  }
}

export function safeClearTimeout(id: ReturnType<typeof setTimeout> | undefined): void {
  if (id !== undefined) clearTimeout(id);
}

export function isWithinRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readDir(root: string): fs.Dirent[] | null {
  try {
    return fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
}

export function listDirs(root: string): string[] {
  const entries = readDir(root);
  if (!entries) return [];
  const dirs = [root];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    dirs.push(...listDirs(path.join(root, entry.name)));
  }
  return dirs;
}

export function listFiles(root: string, include: (filePath: string) => boolean): string[] {
  const files: string[] = [];
  const entries = readDir(root);
  if (!entries) return files;
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(fullPath, include));
    else if (entry.isFile() && include(fullPath)) files.push(fullPath);
  }
  return files;
}

export function watchDir(dir: string, onFileEvent: (filePath: string) => void): fs.FSWatcher | null {
  try {
    return fs.watch(dir, { persistent: false }, (_event, filename) => {
      if (filename) onFileEvent(path.join(dir, filename));
    });
  } catch {
    return null;
  }
}
