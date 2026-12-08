// daemon.ts: the daemon without a socket or a process: the five routes plus, only when `claim` is true, the workers, the
// hourly prune and the learn watcher. serve.ts opens the database, listens and handles signals around this.
//
// THE GUARD (lead decision, 2026-12-08): the live queue holds 524,191 pending bge-m3 jobs from 2026-08-20 and nothing may
// start embedding them. `startWorkers()` is the only place a worker, the prune or the watcher can start, and it does
// nothing unless `settings.claim === true`. autostart:false is not enough: arra starts a server-slot plugin on the first
// request to /api/plugins/<name>/server/*, so the process can start anyway; the flag is what keeps it from claiming.
import { createApi } from './api.ts';
import { makeEventBus } from './events.ts';
import type { LearnSource, StopWatch } from './learn-watcher.ts';
import { startLearnWatcher } from './learn-watcher.ts';
import type { Settings } from './settings.ts';
import type { IndexingStore, Models } from './store.ts';
import type { UpsertVector } from './upsert-vector.ts';
import { runWorker, type WorkerEvent } from './worker.ts';

export interface VectorBackend {
  embed: (modelKey: string, text: string) => Promise<number[]>;
  upsertVector: UpsertVector;
}

export interface DaemonOptions {
  settings: Pick<Settings, 'claim' | 'pollIntervalMs' | 'pruneKeepDays' | 'learnWatcher' | 'repoRoot'>;
  store: IndexingStore;
  /** model_key -> { collection }. Filled in place when the registry arrives late (serve.ts), so routes always see it. */
  models: Models;
  /** Embedder and vector writer. Without it the daemon cannot claim. */
  vector?: () => VectorBackend | undefined;
  learnSource?: () => LearnSource | undefined;
  heartbeatMs?: number;
  log?: Pick<Console, 'log' | 'warn'>;
}

export type StartResult = { claiming: false; reason: string } | { claiming: true; models: string[] };

export function createDaemon(options: DaemonOptions) {
  const { settings, store, models, log = console } = options;
  const bus = makeEventBus<WorkerEvent>();
  let shuttingDown = false;
  let stopLearn: StopWatch | undefined;
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  const workers: Promise<unknown>[] = [];

  const api = createApi({
    store, models,
    isShuttingDown: () => shuttingDown,
    requestShutdown: () => { shuttingDown = true; },
    subscribe: bus.subscribe,
    heartbeatMs: options.heartbeatMs,
  });

  /** Start claiming. A no-op unless config.claim is true; throws when claim is true but there is no embedder to claim with. */
  function startWorkers(): StartResult {
    if (settings.claim !== true) {
      const reason = 'claim is off (plugin.json config.claim): serving the control API only, no job is claimed, embedded, pruned or watched';
      log.log(`[arra-indexer] ${reason}`);
      return { claiming: false, reason };
    }
    const backend = options.vector?.();
    if (!backend) throw new Error('config.claim is true but there is no embedder or vector store: set ARRA_CORE_SRC to arra\'s src/ folder (the shim in core-bridge.ts)');
    const keys = Object.keys(models);
    if (keys.length === 0) throw new Error('config.claim is true but no model is configured (vector-server.json through ARRA_CORE_SRC, or config.models)');

    for (const modelKey of keys) {
      workers.push(runWorker(modelKey, {
        store, getDocText: (docId) => store.docText(docId), embed: backend.embed, upsertVector: backend.upsertVector,
        isShuttingDown: () => shuttingDown, onEvent: bus.publish, pollIntervalMs: settings.pollIntervalMs,
      }));
      log.log(`[arra-indexer] worker started for model: ${modelKey}`);
    }

    const keepMs = settings.pruneKeepDays * 24 * 60 * 60_000;
    const prune = () => {
      try {
        const gone = store.prune(Date.now(), keepMs);
        if (gone > 0) log.log(`[arra-indexer] pruned ${gone} finished jobs`);
      } catch (error) { log.warn('[arra-indexer] prune failed:', error); }
    };
    prune();
    pruneTimer = setInterval(prune, 60 * 60_000);
    pruneTimer.unref?.();

    const learn = settings.learnWatcher ? options.learnSource?.() : undefined;
    if (settings.learnWatcher && !learn) log.warn('[arra-indexer] config.learnWatcher is true but the learn source is missing (ARRA_CORE_SRC): not watching');
    if (learn) stopLearn = startLearnWatcher({ source: learn, repoRoot: settings.repoRoot, log });
    return { claiming: true, models: keys };
  }

  /** Stop taking work, give in-flight jobs up to 5 s, stop timers and the watcher. */
  async function shutdown(graceMs = 5000): Promise<void> {
    shuttingDown = true;
    stopLearn?.();
    stopLearn = undefined;
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(workers), new Promise((resolve) => { grace = setTimeout(resolve, graceMs); })]);
    clearTimeout(grace);
  }

  return { handle: api.handle, bus, startWorkers, shutdown, isShuttingDown: () => shuttingDown };
}
