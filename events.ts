// events.ts: a small pub-sub bus. One subscriber that throws does not stop the others.
export interface EventBus<E> {
  publish: (ev: E) => void;
  subscribe: (cb: (ev: E) => void) => () => void;
}

export function makeEventBus<E>(): EventBus<E> {
  const subs = new Set<(ev: E) => void>();
  return {
    publish: (ev) => { for (const cb of subs) { try { cb(ev); } catch { /* keep delivering */ } } },
    subscribe: (cb) => { subs.add(cb); return () => subs.delete(cb); },
  };
}
