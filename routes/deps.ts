// routes/deps.ts: what the five routes are built with. The same shape as core's DaemonApiDeps, with `store` in place of a
// raw database handle: the routes never see a table.
import type { IndexingStore, Models } from '../store.ts';
import type { WorkerEvent } from '../worker.ts';

export interface DaemonApiDeps {
  store: Pick<IndexingStore, 'enqueue' | 'queueDepth' | 'list'>;
  models: Models;
  isShuttingDown: () => boolean;
  requestShutdown: () => void;
  /** Subscribe to live worker events. Returns an unsubscribe function. */
  subscribe: (cb: (ev: WorkerEvent) => void) => () => void;
  /** SSE heartbeat period; core's is 15,000 ms. */
  heartbeatMs?: number;
}

export type Handler = (deps: DaemonApiDeps, req: Request, url: URL) => Response | Promise<Response>;

/** Elysia answers JSON with this content type: kept, so the bytes and headers match. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json;charset=utf-8' } });
}
