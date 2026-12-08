// learn-source.ts: the learn watcher's three calls, wired to the shims: the document lookups and the queue rules from the
// SQL store, the document store from core's source (core-bridge.ts).
import type { Database } from 'bun:sqlite';
import type { CoreBridge } from './core-bridge.ts';
import type { LearnSource } from './learn-watcher.ts';
import type { IndexingStore, Models } from './store.ts';

export function makeLearnSource(deps: { store: IndexingStore; db: Database; models: Models; bridge: Pick<CoreBridge, 'storeLearnFile'> }): LearnSource {
  const { store, db, models, bridge } = deps;
  return {
    existingIds: (sourceFile) => store.learningIds(sourceFile),
    store: (repoRoot, filePath) => bridge.storeLearnFile(db, repoRoot, filePath),
    // A doc that already has a pending or claimed job is not queued again (core's rule); one bad id does not stop the rest.
    enqueue: (ids) => ids.reduce((n, docId) => {
      if (store.hasActiveJob(docId)) return n;
      try { return n + store.enqueue({ docId, models }).length; } catch { return n; }
    }, 0),
  };
}
