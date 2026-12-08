// The event bus and the SSE route's cleanup (ported from core's tests/unit/indexer/api.test.ts and tests/http/indexer-daemon/hardening.test.ts).
import { describe, expect, test } from 'bun:test';
import { makeEventBus } from '../events.ts';
import { createDaemon } from '../daemon.ts';
import { events } from '../routes/events.ts';
import { fakeHost, sleep } from './helpers.ts';

describe('makeEventBus', () => {
  test('publishes to every subscriber; unsubscribe removes one, and twice is harmless', () => {
    const bus = makeEventBus<string>();
    const a: string[] = []; const b: string[] = [];
    const off = bus.subscribe((e) => a.push(e));
    bus.subscribe((e) => b.push(e));
    bus.publish('1');
    off(); off();
    bus.publish('2');
    expect([a, b]).toEqual([['1'], ['1', '2']]);
  });

  test('a subscriber that throws does not stop the others', () => {
    const bus = makeEventBus<string>();
    const seen: string[] = [];
    bus.subscribe(() => { throw new Error('subscriber bug'); });
    bus.subscribe((e) => seen.push(e));
    bus.publish('x');
    expect(seen).toEqual(['x']);
  });
});

describe('GET /events', () => {
  const daemon = () => createDaemon({ settings: { claim: false, pollIntervalMs: 10, pruneKeepDays: 7, leaseMs: 1000 }, heartbeatMs: 10_000 });

  test('a client that cancels is unsubscribed: later events reach nobody', async () => {
    const d = daemon();
    let subscribers = 0;
    const deps = { ...d.api(fakeHost().host), subscribe: (cb: Parameters<typeof d.bus.subscribe>[0]) => { subscribers++; const off = d.bus.subscribe(cb); return () => { subscribers--; off(); }; } };
    const res = await events(deps, { url: new URL('http://local/'), body: undefined });
    expect(subscribers).toBe(1);
    const reader = res.body!.getReader();
    d.bus.publish({ type: 'idle', modelKey: 'bge-m3' });
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: idle\ndata: {"type":"idle","modelKey":"bge-m3"}\n\n');
    await reader.cancel();
    await sleep(10);
    expect(subscribers).toBe(0);
  });

  test('two clients both get every event', async () => {
    const d = daemon();
    const open = async () => (await events(d.api(fakeHost().host), { url: new URL('http://local/'), body: undefined })).body!.getReader();
    const [one, two] = [await open(), await open()];
    d.bus.publish({ type: 'idle', modelKey: 'qwen3' });
    for (const r of [one, two]) expect(new TextDecoder().decode((await r.read()).value)).toContain('event: idle');
    await one.cancel(); await two.cancel();
  });
});
