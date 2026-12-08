// Fixture for the API tests (port of core's tests/unit/indexer/api-harness.ts): the plugin's router over the real store on :memory:.
import { createApi, type DaemonApiDeps } from '../api.ts';
import { makeEventBus } from '../events.ts';
import { createSqliteStore } from '../sqlite-store.ts';
import type { WorkerEvent } from '../worker.ts';
import { MODELS, freshDb } from './helpers.ts';

export { MODELS };
export const URL_BASE = 'http://localhost';

export function makeDeps(overrides: Partial<DaemonApiDeps> = {}) {
  const db = freshDb();
  const flag = { v: false };
  const bus = makeEventBus<WorkerEvent>();
  const deps: DaemonApiDeps = {
    store: createSqliteStore(db), models: MODELS,
    isShuttingDown: () => flag.v, requestShutdown: () => { flag.v = true; }, subscribe: bus.subscribe, ...overrides,
  };
  return { db, deps, flag, bus, store: createSqliteStore(db), app: createApi(deps) };
}
