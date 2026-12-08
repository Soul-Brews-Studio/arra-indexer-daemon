// Fixture for the worker tests (port of core's tests/unit/indexer/worker-harness.ts): the real sqlite store on :memory:.
import type { Database } from 'bun:sqlite';
import { createSqliteStore } from '../sqlite-store.ts';
import type { WorkerDeps, WorkerEvent } from '../worker.ts';

export interface TestHarness {
  db: Database;
  embedded: Array<{ model: string; text: string }>;
  upserted: Array<{ collection: string; docId: string; vectorLen: number }>;
  events: WorkerEvent[];
  shutdownAfter: number; // signal shutdown after this many loop checks
}

export function makeDeps(harness: TestHarness, overrides: Partial<WorkerDeps> = {}): WorkerDeps {
  const docTexts: Record<string, string | null> = {
    'doc-A': 'air quality monitoring with PM2.5 sensors',
    'doc-B': 'flood radar accuracy on JIBCHAIN L1 blockchain',
    'doc-deleted': null,
  };
  let iterations = 0;
  return {
    store: createSqliteStore(harness.db),
    getDocText: (id) => (id in docTexts ? docTexts[id] : `synthetic content for ${id}`),
    embed: async (model, text) => {
      harness.embedded.push({ model, text });
      return new Array(1024).fill(0).map(() => Math.random());
    },
    upsertVector: async (collection, docId, vector) => {
      harness.upserted.push({ collection, docId, vectorLen: vector.length });
    },
    isShuttingDown: () => { iterations++; return iterations > harness.shutdownAfter; },
    pollIntervalMs: 5,
    onEvent: (ev) => harness.events.push(ev),
    ...overrides,
  };
}
