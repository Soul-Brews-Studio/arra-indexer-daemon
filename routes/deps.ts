import type { HostIndexing, HostVector } from '../plugin-sdk.d.ts';
import type { WorkerEvent } from '../worker.ts';

/** The part of `ctx.host` the routes use: the queue (core's) and the model registry (core's). */
export interface DaemonHost {
  indexing: Pick<HostIndexing, 'enqueue' | 'depth' | 'list'>;
  vector: Pick<HostVector, 'models'>;
}

export interface DaemonApiDeps {
  host: DaemonHost;
  isShuttingDown: () => boolean;
  requestShutdown: () => void;
  /** Subscribe to live worker events. Returns an unsubscribe function. */
  subscribe: (cb: (ev: WorkerEvent) => void) => () => void;
  /** SSE heartbeat period; core's daemon used 15,000 ms. */
  heartbeatMs?: number;
}

/** What a route reads of the request: its URL (query string) and the body the host already parsed (JSON, urlencoded or text). */
export interface RouteInput { url: URL; body: unknown }
export type Handler = (deps: DaemonApiDeps, input: RouteInput) => Response | Promise<Response>;

/** Elysia answers JSON with this content type: kept, so the bytes and headers match what core's daemon sent. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json;charset=utf-8' } });
}
