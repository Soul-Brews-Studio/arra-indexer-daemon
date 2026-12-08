// What core's own daemon answered (tests/golden/*.json, recorded by scripts/record-golden.ts before core dropped it), replayed against the
// plugin's handlers: status, content type, body bytes and the job rows each request left behind, then the SSE stream frame by frame.
// The handlers are called the way arra's loader calls them: ctx.request, and ctx.body as core's Elysia parsed it (JSON, urlencoded, text).
import { afterEach, describe, expect, test } from 'bun:test';
import { destroy, drain, enqueue, events, health, jobs } from '../index.ts';
import { createDaemon } from '../daemon.ts';
import { events as eventsRoute } from '../routes/events.ts';
import manifest from '../plugin.json';
import { CASES } from './golden-cases.ts';
import { fakeHost, JOB_ROWS } from './helpers.ts';

const golden = async (name: string) => (await import(`./golden/${name}.json`)).default;
const OLD_TO_HANDLER: Record<string, (ctx: never) => Promise<Response>> = { '/health': health, '/index': enqueue, '/jobs': jobs, '/events': events, '/drain': drain };
const prefix = '/api/indexer-daemon';
afterEach(() => destroy());

const normalise = (text: string) => text.replace(/idx-\d+-([a-z0-9]+)-[a-z0-9]+/g, 'idx-N-$1-R');
function validationHead(text: string) {
  try { const inner = JSON.parse(JSON.parse(text).error); return { type: inner.type, on: inner.on, property: inner.property, message: inner.message, summary: inner.summary }; } catch { return undefined; }
}

/** The body as arra's Elysia hands it to a plugin route: JSON parsed, urlencoded as an object, anything else the text. */
async function parsedBody(init?: RequestInit): Promise<unknown> {
  if (!init?.body) return undefined;
  const type = new Headers(init.headers).get('content-type') ?? '';
  const raw = String(init.body);
  if (type.includes('application/json')) { try { return JSON.parse(raw); } catch { return undefined; } } // arra's router answers a body it cannot parse before any handler: tests/loader.test.ts
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  return raw;
}

describe('the plugin declares the five old routes, same verbs', () => {
  test('under /api/indexer-daemon, each handler exported by name', () => {
    expect(manifest.apiRoutes.map((r) => `${r.methods.join()} ${r.path.replace(prefix, '')} ${r.handler}`).sort()).toEqual(['GET /events events', 'GET /health health', 'GET /jobs jobs', 'POST /drain drain', 'POST /index enqueue']);
  });
});

describe('the recorded answers of core\'s daemon', async () => {
  const recorded: Array<{ label: string; shutdown: boolean; status: number; contentType: string | null; body?: string; validation?: unknown; drained: boolean; rows: unknown[] }> = await golden('routes');
  expect(recorded.length).toBe(CASES.length);
  recorded.forEach((want, i) => {
    const c = CASES[i];
    if (/HEAD|trailing slash/.test(c.label)) return; // the host's router answers these, not the plugin: tests/loader.test.ts
    test(c.label, async () => {
      const fake = fakeHost({ rows: JOB_ROWS.map((r) => ({ ...r })) });
      const handler = OLD_TO_HANDLER[c.path.replace(/\?.*$/, '')];
      const ctxOf = async (path: string, init?: RequestInit) => ({ request: new Request(`http://local${prefix}${path}`, init), body: await parsedBody(init), host: fake.host, config: {} }) as never;
      if (c.shutdown) await drain(await ctxOf('/drain', { method: 'POST' }));
      const res = await handler(await ctxOf(c.path, c.init));
      const text = await res.text();
      expect([c.label, res.status]).toEqual([c.label, want.status]);
      expect([c.label, res.headers.get('content-type')]).toEqual([c.label, want.contentType as never]);
      if (want.validation) expect([c.label, validationHead(text)]).toEqual([c.label, want.validation as never]);
      else expect([c.label, normalise(text)]).toEqual([c.label, want.body as string]);
      const after = fake.rows.map((r) => ({ doc_id: r.doc_id, model_key: r.model_key, collection: r.collection, status: r.status, attempts: r.attempts }))
        .sort((a, b) => a.doc_id.localeCompare(b.doc_id) || a.model_key.localeCompare(b.model_key));
      expect([c.label, after]).toEqual([c.label, want.rows as never]);
      const draining = ((await (await health(await ctxOf('/health'))).json()) as { shutting_down: boolean }).shutting_down;
      expect([c.label, draining]).toEqual([c.label, want.drained || c.shutdown === true]);
    });
  });
});

describe('the recorded SSE stream', () => {
  test('same headers, same frames byte for byte, in the same order', async () => {
    const want = await golden('sse');
    const daemon = createDaemon({ settings: { claim: false, pollIntervalMs: 10, pruneKeepDays: 7, leaseMs: 1000 } });
    const res = await eventsRoute(daemon.api(fakeHost().host), { url: new URL('http://local/'), body: undefined });
    expect(res.status).toBe(want.status);
    for (const [name, value] of Object.entries(want.headers)) expect([name, res.headers.get(name)]).toEqual([name, value as never]);
    const reader = res.body!.getReader();
    const { SSE_EVENTS } = await import('./golden-cases.ts');
    for (const e of SSE_EVENTS) daemon.bus.publish(e as never);
    let text = '';
    while (text.split('\n\n').length <= SSE_EVENTS.length) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(text).toBe(want.frames);
    expect(text.split('\n\n').filter(Boolean).map((f) => f.split('\n')[0])).toEqual(['event: claimed', 'event: done', 'event: error', 'event: doc_missing', 'event: idle']);
  });

  test('the stream ends on its own when a drain was asked for (heartbeat notices)', async () => {
    const daemon = createDaemon({ settings: { claim: false, pollIntervalMs: 10, pruneKeepDays: 7, leaseMs: 1000 }, heartbeatMs: 10 });
    const res = await eventsRoute(daemon.api(fakeHost().host), { url: new URL('http://local/'), body: undefined });
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: heartbeat\ndata: {}\n\n');
    await daemon.shutdown(0);
    let done = false;
    for (let i = 0; i < 50 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
  });
});
