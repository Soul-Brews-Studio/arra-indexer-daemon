/**
 * indexer-daemon: arra's vector indexing worker as a plugin server (the `server` slot).
 *
 *   GET  /health        { status: "ok", service: "arra-indexer", shutting_down, queue_depth, models }
 *   POST /index         { doc_id, model_key? } -> { jobs }            503 while draining, 400 on bad input
 *   GET  /jobs          ?status&model&limit -> { jobs, count }
 *   GET  /events        Server-Sent Events: claimed, done, error, doc_missing, idle, heartbeat
 *   POST /drain         -> { status: "draining" }
 *
 * It claims jobs only when plugin.json `config.claim` is true (see daemon.ts). Behind arra the routes are at
 * /api/plugins/indexer-daemon/server/... The port: ARRA_PLUGIN_PORT (arra sets it), else INDEXER_PORT, PORT, config.port, 47781.
 */
import { createDaemon } from './daemon.ts';
import { loadCoreBridge, type CoreBridge } from './core-bridge.ts';
import { makeLearnSource } from './learn-source.ts';
import { loadSettings, type Settings } from './settings.ts';
import { createSqliteStore, openDb } from './sqlite-store.ts';
import { makeUpsertVector } from './upsert-vector.ts';

export { createDaemon } from './daemon.ts';
export { loadSettings } from './settings.ts';

/** Open the database, listen, then (late, so /health answers at once) load the shim and start the workers if claim is true. */
export async function startDaemon(settings: Settings, log: Pick<Console, 'log' | 'warn'> = console) {
  const db = openDb(settings.dbPath);
  const store = createSqliteStore(db);
  const models = { ...(settings.models ?? {}) };
  let bridge: CoreBridge | undefined;

  const daemon = createDaemon({
    settings, store, models, log,
    vector: () => {
      if (!bridge) return undefined;
      const getStore = (modelKey: string) => bridge!.getStore(modelKey);
      return {
        upsertVector: makeUpsertVector({ models, getStore }),
        embed: async (modelKey, text) => {
          const embedder = (await getStore(modelKey)).embedder;
          if (!embedder) throw new Error(`No embedder on store for ${modelKey}`);
          return (await embedder.embed([text], 'passage'))[0];
        },
      };
    },
    learnSource: () => bridge && makeLearnSource({ store, db, models, bridge }),
  });

  const server = Bun.serve({ hostname: settings.host, port: settings.port, fetch: daemon.handle, idleTimeout: 30 });
  log.log(`[arra-indexer] listening on http://${settings.host}:${server.port}`);

  if (settings.coreSrc) {
    try { bridge = await loadCoreBridge(settings.coreSrc); if (!settings.models) Object.assign(models, bridge.models()); }
    catch (error) { log.warn(`[arra-indexer] could not load arra's source at ARRA_CORE_SRC: ${error instanceof Error ? error.message : error}`); }
  }
  log.log(`[arra-indexer] models: ${Object.keys(models).join(', ') || '(none)'}`);
  const stop = async () => {
    await daemon.shutdown();
    await server.stop();
    store.close();
  };
  try { daemon.startWorkers(); } catch (error) { await stop(); throw error; }
  return { server, daemon, stop, port: server.port };
}

if (import.meta.main) {
  try {
    const running = await startDaemon(loadSettings());
    const onSignal = (signal: string) => {
      console.log(`[arra-indexer] ${signal}: draining`);
      void running.stop().then(() => { console.log('[arra-indexer] stopped.'); process.exit(0); });
    };
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('SIGINT', () => onSignal('SIGINT'));
  } catch (error) {
    console.error('[arra-indexer] fatal:', error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
