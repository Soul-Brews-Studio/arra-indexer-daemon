// indexer-daemon: arra's vector indexing worker, as a plugin that runs inside arra's process (the watcher's shape: routes plus init and
// destroy, no side process). Routes (the old daemon's five, under /api/indexer-daemon):
//   GET  /api/indexer-daemon/health   { status: "ok", service: "arra-indexer", shutting_down, queue_depth, models }
//   POST /api/indexer-daemon/index    { doc_id, model_key? } -> { jobs }       503 while draining, 400 on bad input
//   GET  /api/indexer-daemon/jobs     ?status&model&limit -> { jobs, count }
//   GET  /api/indexer-daemon/events   Server-Sent Events: claimed, done, error, doc_missing, idle, heartbeat
//   POST /api/indexer-daemon/drain    -> { status: "draining" }
// The worker loop starts in `init` ONLY when config.claim is true (default false), and stops in `destroy`. The queue, the lease, the backoff
// and the text of a document are core's (ctx.host.indexing); the embedder and the vector store are core's (ctx.host.vector).
import { createDaemon, type Daemon, type DaemonHostFull } from './daemon.ts';
import type { PluginHandlerContext } from './plugin-sdk.d.ts';
import { drain as drainRoute } from './routes/drain.ts';
import { events as eventsRoute } from './routes/events.ts';
import { health as healthRoute } from './routes/health.ts';
import { jobEnqueue } from './routes/job-enqueue.ts';
import { jobsList } from './routes/jobs-list.ts';
import { json, type DaemonHost, type Handler } from './routes/deps.ts';
import { checkSettings } from './settings.ts';

let current: Daemon | undefined;

/** The one daemon of this process. Built on first use with the settings of that moment; `init` replaces it. */
function daemonOf(ctx: PluginHandlerContext): Daemon {
  if (current) return current;
  let settings;
  try { settings = checkSettings(ctx.config); } catch { settings = checkSettings({}); } // a bad setting must not take the routes down; init says so
  return current = createDaemon({ settings });
}

function hostOf(ctx: PluginHandlerContext): DaemonHost {
  const { indexing, vector } = ctx.host;
  if (!indexing || !vector) throw new Error('this arra has no host.indexing or host.vector (SDK 0.2.4): update arra');
  return { indexing, vector };
}

/** A route as plugin.json names it: any error answers 500 { error }, as core's daemon did (its onError). */
function serve(route: Handler) {
  return async (ctx: PluginHandlerContext): Promise<Response> => {
    try {
      const url = new URL(ctx.request?.url ?? 'http://local/');
      if (!ctx.request) for (const [key, value] of Object.entries(ctx.query ?? {})) url.searchParams.set(key, String(value));
      return await route(daemonOf(ctx).api(hostOf(ctx)), { url, body: ctx.body });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  };
}

export const health = serve(healthRoute);
export const enqueue = serve(jobEnqueue);
export const jobs = serve(jobsList);
export const events = serve(eventsRoute);
export const drain = serve(drainRoute);

const log = (ctx: PluginHandlerContext) => ({
  log: (message: string) => ctx.host.log.info(message),
  warn: (message: string, error?: unknown) => ctx.host.log.warn(error === undefined ? message : `${message} ${error instanceof Error ? error.message : String(error)}`),
});

/**
 * Plugin start (boot, reload, enabling): a fresh daemon, and workers only when config.claim is true. Never fatal: a bad setting or a missing
 * embedder is logged and the plugin keeps serving its routes without claiming anything. Returns at once; the workers run in the background.
 */
export async function init(ctx: PluginHandlerContext) {
  await current?.shutdown(0);
  current = undefined;
  try {
    const settings = checkSettings(ctx.config);
    current = createDaemon({ settings, log: log(ctx) });
    const result = await current.startWorkers(ctx.host as DaemonHostFull);
    return { ok: true, ...result };
  } catch (error) {
    ctx.host.log.warn(`[indexer-daemon] not claiming: ${error instanceof Error ? error.message : error}`);
    return { ok: true, claiming: false };
  }
}

/** Plugin stop (shutdown, reload, disabled): stop the workers (in-flight jobs get a few seconds) and the prune timer, and forget the daemon. */
export async function destroy() {
  await current?.shutdown();
  current = undefined;
  return { ok: true };
}

export default () => ({ ok: true });
