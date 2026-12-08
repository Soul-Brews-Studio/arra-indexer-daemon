// worker.ts: one worker loop per model, in arra's process. It claims through `host.indexing`, embeds through `host.vector`, and finishes the
// job through `host.indexing`: the queue, its lease and its backoff are core's (src/indexer/jobs.ts), never this file's. Dependency-injected, as
// core's was, so a test drives it with fakes. Nothing here runs unless the plugin's `claim` setting is true (daemon.ts).
import type { HostIndexing, HostIndexingJob } from './plugin-sdk.d.ts';

export interface WorkerDeps {
  indexing: Pick<HostIndexing, 'claim' | 'complete' | 'fail' | 'docText'>;
  /** Embed text for `modelKey`. Throws on embedder errors, which marks the job error. */
  embed: (modelKey: string, text: string) => Promise<number[]>;
  /** Upsert into the model's collection, with the text the vector came from (#2806). Throws, which marks the job error. */
  upsertVector: (collection: string, docId: string, vector: number[], text: string) => Promise<void>;
  /** true when the worker should exit cleanly. */
  isShuttingDown: () => boolean;
  /** Sleep between empty-queue polls (default 1000 ms). */
  pollIntervalMs?: number;
  /** How long another worker waits before taking a claimed job over (default: core's 10 minutes). */
  leaseMs?: number;
  /** Called on every state change: the SSE stream. */
  onEvent?: (ev: WorkerEvent) => void;
  log?: Pick<Console, 'warn'>;
}

export type JobRef = Pick<HostIndexingJob, 'id' | 'docId' | 'modelKey' | 'collection'>;
export type WorkerEvent =
  | { type: 'claimed'; job: JobRef }
  | { type: 'done'; job: JobRef; durationMs: number }
  | { type: 'error'; job: JobRef; error: string }
  | { type: 'doc_missing'; job: JobRef }
  | { type: 'idle'; modelKey: string };

export interface WorkerStats { modelKey: string; processed: number; errors: number; emptyPolls: number }

const DEFAULT_POLL_MS = 1000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function emit(deps: WorkerDeps, ev: WorkerEvent): void {
  try { deps.onEvent?.(ev); } catch { /* an observer must not poison queue processing */ }
}

/** Run a worker loop for one model. Returns when `isShuttingDown()` is true. */
export async function runWorker(modelKey: string, deps: WorkerDeps): Promise<WorkerStats> {
  const stats: WorkerStats = { modelKey, processed: 0, errors: 0, emptyPolls: 0 };
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;
  const warn = (what: string, error: unknown) => { try { deps.log?.warn(`[indexer-daemon] ${modelKey}: ${what}: ${message(error)}`); } catch { /* logging must not stop the loop */ } };

  while (!deps.isShuttingDown()) {
    let job: HostIndexingJob | undefined;
    try { [job] = await deps.indexing.claim(modelKey, 1, deps.leaseMs); } catch (error) { warn('claim failed', error); }
    if (!job) {
      stats.emptyPolls++;
      emit(deps, { type: 'idle', modelKey });
      await sleep(pollMs);
      continue;
    }

    emit(deps, { type: 'claimed', job });
    try {
      const text = await deps.indexing.docText(job.docId);
      if (text === null) {
        // The document went between enqueue and claim: the job is done (a no-op); FTS-first, vector-later survives a deleted document.
        await deps.indexing.complete(job.id, job.claimedAt);
        emit(deps, { type: 'doc_missing', job });
        stats.processed++;
        continue;
      }
      const t0 = performance.now();
      const vector = await deps.embed(job.modelKey, text);
      await deps.upsertVector(job.collection, job.docId, vector, text);
      await deps.indexing.complete(job.id, job.claimedAt);
      stats.processed++;
      emit(deps, { type: 'done', job, durationMs: Math.round(performance.now() - t0) });
    } catch (error) {
      const msg = message(error);
      try { await deps.indexing.fail(job.id, msg, job.claimedAt); } catch (failError) { warn(`could not mark ${job.id} failed`, failError); }
      stats.errors++;
      emit(deps, { type: 'error', job, error: msg });
    }
  }
  return stats;
}
