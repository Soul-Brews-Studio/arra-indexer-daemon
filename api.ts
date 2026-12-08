// api.ts: the five routes of the daemon, as one `handle(Request) -> Response` (no framework: the plugin has no dependency).
// Same paths and verbs as core's src/routes/indexer-daemon/ (no /api prefix). Behaviour copied from the Elysia daemon:
//  - a trailing slash is ignored; HEAD answers like GET without a body
//  - any error, and any unknown path or verb, answers 500 { error } (the daemon's onError turned NOT_FOUND into a 500 too)
import { drain } from './routes/drain.ts';
import { events } from './routes/events.ts';
import { health } from './routes/health.ts';
import { jobEnqueue } from './routes/job-enqueue.ts';
import { jobsList } from './routes/jobs-list.ts';
import { json, type DaemonApiDeps, type Handler } from './routes/deps.ts';

export type { DaemonApiDeps } from './routes/deps.ts';

const ROUTES: Record<string, Handler> = {
  'GET /health': health,
  'POST /index': jobEnqueue,
  'GET /jobs': jobsList,
  'GET /events': events,
  'POST /drain': drain,
};

export function createApi(deps: DaemonApiDeps) {
  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    const head = req.method === 'HEAD';
    const route = ROUTES[`${head ? 'GET' : req.method} ${path}`];
    try {
      if (!route) return json({ error: 'NOT_FOUND' }, 500);
      const res = await route(deps, req, url);
      if (!head) return res;
      void res.body?.cancel(); // HEAD /events must not leave a subscriber behind
      return new Response(null, { status: res.status, headers: res.headers });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
  return { handle };
}
