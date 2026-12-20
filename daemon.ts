// daemon.ts: the daemon inside arra's process: the event bus, the drain flag, and, only when `claim` is true, the workers and the hourly prune.
//
// THE GUARD (lead decision, 2026-12-08): the live queue holds 524,191 pending bge-m3 jobs from 2026-08-20 and nothing may start embedding
// them. `startWorkers()` is the only place a worker or the prune can start, and it does nothing unless `settings.claim === true`. Installing
// the plugin, loading it, reloading it and calling its routes never claim a job: only that setting does.
import { makeEventBus } from './events.ts';
import type { HostIndexing, HostVector } from './plugin-sdk.d.ts';
import type { DaemonApiDeps, DaemonHost } from './routes/deps.ts';
import type { Settings } from './settings.ts';
import { makeUpsertVector, makeUpsertVectors } from './upsert-vector.ts';
import { runWorker, type WorkerEvent } from './worker.ts';

/** What the workers need of `ctx.host` on top of what the routes use. */
export interface DaemonHostFull {
  indexing: DaemonHost['indexing'] & Pick<HostIndexing, 'claim' | 'complete' | 'fail' | 'prune' | 'docText'>;
  vector: Pick<HostVector, 'models' | 'embed' | 'connect'>;
}

export interface DaemonOptions {
  settings: Pick<Settings, 'claim' | 'pollIntervalMs' | 'pruneKeepDays' | 'leaseMs'> & Partial<Pick<Settings, 'models' | 'batch' | 'compactEvery'>>;
  heartbeatMs?: number;
  log?: Pick<Console, 'log' | 'warn'>;
}

export type StartResult = { claiming: false; reason: string } | { claiming: true; models: string[] };
export type Daemon = ReturnType<typeof createDaemon>;

export function createDaemon(options: DaemonOptions) {
  const { settings, log = console } = options;
  const bus = makeEventBus<WorkerEvent>();
  let shuttingDown = false;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  const workers: Promise<unknown>[] = [];

  /** The routes' view of this daemon, with the host of the call in hand. */
  const api = (host: DaemonHost): DaemonApiDeps => ({
    host, isShuttingDown: () => shuttingDown, requestShutdown: () => { shuttingDown = true; }, subscribe: bus.subscribe, heartbeatMs: options.heartbeatMs,
  });

  /** Start claiming. A no-op unless config.claim is true; throws when claim is true but there is no model to embed with. */
  async function startWorkers(host: DaemonHostFull): Promise<StartResult> {
    if (settings.claim !== true) {
      const reason = 'claim is off (config.claim): serving the control API only, no job is claimed, embedded or pruned';
      log.log(`[indexer-daemon] ${reason}`);
      return { claiming: false, reason };
    }
    const models = await host.vector.models();
    const keys = Object.keys(models);
    if (keys.length === 0) throw new Error('config.claim is true but no embedding model is configured (vector-server.json)');
    const wanted = settings.models?.length ? settings.models : keys;
    const unknown = wanted.filter((key) => !keys.includes(key));
    if (unknown.length) throw new Error(`config.models names ${unknown.map((key) => `"${key}"`).join(', ')}, which is not configured; configured models: ${keys.join(', ')}`);
    const upsertDeps = { models, getStore: (modelKey: string) => host.vector.connect(modelKey) };
    const upsertVector = makeUpsertVector(upsertDeps);
    const upsertVectors = makeUpsertVectors(upsertDeps);
    const embedBatch = (modelKey: string, texts: string[]) => host.vector.embed(texts, { model: modelKey, type: 'passage' });
    const embed = async (modelKey: string, text: string) => (await embedBatch(modelKey, [text]))[0];

    // host.vector compact needs SDK 0.2.8: an older host has none, which is said once and the fill goes on uncompacted.
    let compactMissing = false;
    const compact = async (modelKey: string) => {
      if (compactMissing) return undefined;
      const store = await host.vector.connect(modelKey);
      if (typeof store.compact !== 'function') {
        compactMissing = true;
        log.warn('[indexer-daemon] this host has no host.vector compact (SDK 0.2.8): the table is not compacted, a long fill will slow down');
        return undefined;
      }
      return store.compact();
    };

    for (const modelKey of wanted) {
      workers.push(runWorker(modelKey, {
        indexing: host.indexing, embed, embedBatch, batch: settings.batch, compactEvery: settings.compactEvery, compact, upsertVector, upsertVectors, isShuttingDown: () => shuttingDown, onEvent: bus.publish,
        pollIntervalMs: settings.pollIntervalMs, leaseMs: settings.leaseMs, log,
      }));
      log.log(`[indexer-daemon] worker started for model: ${modelKey}`);
    }

    const keepMs = settings.pruneKeepDays * 24 * 60 * 60_000;
    const prune = async () => {
      try {
        const gone = await host.indexing.prune(keepMs);
        if (gone > 0) log.log(`[indexer-daemon] pruned ${gone} finished jobs`);
      } catch (error) { log.warn('[indexer-daemon] prune failed:', error); }
    };
    void prune();
    pruneTimer = setInterval(() => void prune(), 60 * 60_000);
    pruneTimer.unref?.();
    return { claiming: true, models: wanted };
  }

  /** Stop taking work, give in-flight jobs up to `graceMs`, stop the timer. */
  async function shutdown(graceMs = 3000): Promise<void> {
    shuttingDown = true;
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(workers), new Promise((resolve) => { grace = setTimeout(resolve, graceMs); })]);
    clearTimeout(grace);
  }

  return { api, bus, startWorkers, shutdown, isShuttingDown: () => shuttingDown };
}
