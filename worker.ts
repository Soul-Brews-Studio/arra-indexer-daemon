// worker.ts: one worker loop per model. Port of core's src/indexer/worker.ts with the queue handed in as `store` (claim,
// done, fail) instead of core's jobs.ts functions on a database handle. Dependency-injected: no Ollama, no vector store here.
// On error the row is kept with the message; claim() decides the retry (backoff, MAX_ATTEMPTS).
import type { ClaimedJob, EnqueuedJob, IndexingStore } from './store.ts';

export interface WorkerDeps {
  store: Pick<IndexingStore, 'claim' | 'done' | 'fail'>;
  /** The document text, or null if it was deleted between enqueue and claim (the job is then marked done, a no-op). */
  getDocText: (docId: string) => string | null;
  /** Embed text for `modelKey`. Throws on embedder errors, which marks the job error. */
  embed: (modelKey: string, text: string) => Promise<number[]>;
  /** Upsert into the model's collection, with the text the vector came from (#2806). Throws, which marks the job error. */
  upsertVector: (collection: string, docId: string, vector: number[], text: string) => Promise<void>;
  /** true when the worker should exit cleanly. */
  isShuttingDown: () => boolean;
  /** Sleep between empty-queue polls (default 1000 ms). */
  pollIntervalMs?: number;
  /** Called on every state change: the SSE stream. */
  onEvent?: (ev: WorkerEvent) => void;
}

export type WorkerEvent =
  | { type: 'claimed'; job: EnqueuedJob }
  | { type: 'done'; job: EnqueuedJob; durationMs: number }
  | { type: 'error'; job: EnqueuedJob; error: string }
  | { type: 'doc_missing'; job: EnqueuedJob }
  | { type: 'idle'; modelKey: string };

export interface WorkerStats { modelKey: string; processed: number; errors: number; emptyPolls: number }

const DEFAULT_POLL_MS = 1000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function emit(deps: WorkerDeps, ev: WorkerEvent): void {
  try { deps.onEvent?.(ev); } catch { /* an observer must not poison queue processing */ }
}

/** Run a worker loop for one model. Returns when `isShuttingDown()` is true. */
export async function runWorker(modelKey: string, deps: WorkerDeps): Promise<WorkerStats> {
  const stats: WorkerStats = { modelKey, processed: 0, errors: 0, emptyPolls: 0 };
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;

  while (!deps.isShuttingDown()) {
    const job: ClaimedJob | null = deps.store.claim(modelKey);
    if (!job) {
      stats.emptyPolls++;
      emit(deps, { type: 'idle', modelKey });
      await sleep(pollMs);
      continue;
    }
    emit(deps, { type: 'claimed', job });
    try {
      const text = deps.getDocText(job.docId);
      if (text === null) {
        deps.store.done(job.id, job.claimedAt);
        emit(deps, { type: 'doc_missing', job });
        stats.processed++;
        continue;
      }
      const t0 = performance.now();
      const vector = await deps.embed(job.modelKey, text);
      await deps.upsertVector(job.collection, job.docId, vector, text);
      deps.store.done(job.id, job.claimedAt);
      stats.processed++;
      emit(deps, { type: 'done', job, durationMs: Math.round(performance.now() - t0) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.store.fail(job.id, msg, job.claimedAt);
      stats.errors++;
      emit(deps, { type: 'error', job, error: msg });
    }
  }
  return stats;
}
