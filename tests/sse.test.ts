import { expect, test } from 'bun:test';
import { createApi } from '../api.ts';
import { makeEventBus } from '../events.ts';
import { createSqliteStore } from '../sqlite-store.ts';
import type { WorkerEvent } from '../worker.ts';
import { MODELS, freshDb } from './helpers.ts';

function app(overrides: Record<string, unknown> = {}) {
  const bus = makeEventBus<WorkerEvent>();
  let draining = false;
  const api = createApi({ store: createSqliteStore(freshDb()), models: MODELS, isShuttingDown: () => draining, requestShutdown: () => { draining = true; }, subscribe: bus.subscribe, ...overrides });
  return { api, bus, drain: () => { draining = true; } };
}

test('a heartbeat frame arrives on the period (core: 15,000 ms; here 20)', async () => {
  const { api } = app({ heartbeatMs: 20 });
  const res = await api.handle(new Request('http://local/events'));
  const reader = res.body!.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  expect(chunk).toBe('event: heartbeat\ndata: {}\n\n');
});

test('the stream ends at the next heartbeat after a drain, and unsubscribes', async () => {
  let unsubscribed = 0;
  const { api, drain } = app({ heartbeatMs: 20, subscribe: () => () => { unsubscribed++; } });
  const res = await api.handle(new Request('http://local/events'));
  const reader = res.body!.getReader();
  drain();
  const end = await reader.read();
  expect(end.done).toBe(true);
  expect(unsubscribed).toBe(1);
});

test('HEAD /events leaves no subscriber behind', async () => {
  let live = 0;
  const { api } = app({ subscribe: () => { live++; return () => { live--; }; } });
  const res = await api.handle(new Request('http://local/events', { method: 'HEAD' }));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe('');
  await Bun.sleep(10);
  expect(live).toBe(0);
});
