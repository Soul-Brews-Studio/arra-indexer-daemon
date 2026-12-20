// worker.ts: one worker loop per model, in arra's process. It claims through `host.indexing`, embeds through `host.vector`, and finishes the
// job through `host.indexing`: the queue, its lease and its backoff are core's (src/indexer/jobs.ts), never this file's. Dependency-injected, as
// core's was, so a test drives it with fakes. Nothing here runs unless the plugin's `claim` setting is true (daemon.ts).
import type { HostIndexing, HostIndexingJob } from './plugin-sdk.d.ts';
import type { UpsertRow } from './upsert-vector.ts';

export interface WorkerDeps {
  indexing: Pick<HostIndexing, 'claim' | 'complete' | 'fail' | 'docText'>;
  /** Embed text for `modelKey`. Throws on embedder errors, which marks the job error. */
  embed: (modelKey: string, text: string) => Promise<number[]>;
  /** Embed several texts in ONE call, one vector per text in order. Default: `embed` text by text. A throw makes the worker retry that batch one text at a time through `embed`. */
  embedBatch?: (modelKey: string, texts: string[]) => Promise<number[][]>;
  /** How many jobs one claim takes, and how many texts one embed call carries (default 1; host.indexing.claim's max is 100). */
  batch?: number;
  /** Upsert into the model's collection, with the text the vector came from (#2806). Throws, which marks the job error. */
  upsertVector: (collection: string, docId: string, vector: number[], text: string) => Promise<void>;
  /** Upsert many rows of one collection in ONE store call. Default: `upsertVector` row by row. A throw makes the worker retry that batch row by row through `upsertVector`. */
  upsertVectors?: (collection: string, rows: UpsertRow[]) => Promise<void>;
  /** true when the worker should exit cleanly. */
  isShuttingDown: () => boolean;
  /** Sleep between empty-queue polls (default 1000 ms). */
  pollIntervalMs?: number;
  /** How long another worker waits before taking a claimed job over (default: core's 10 minutes). */
  leaseMs?: number;
  /** Batches written between compactions (0 or unset = never, idle compaction included). */
  compactEvery?: number;
  /** Compact `modelKey`'s collection; the answer is logged. Awaited between batches only, so never while a write is in flight. A throw is logged and the loop goes on. */
  compact?: (modelKey: string) => Promise<{ before?: number; after?: number; ms: number; skipped?: boolean } | undefined>;
  /** Called on every state change: the SSE stream. */
  onEvent?: (ev: WorkerEvent) => void;
  log?: Partial<Pick<Console, 'log' | 'warn'>>;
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
  const batch = deps.batch ?? 1;
  const warn = (what: string, error: unknown) => { try { deps.log?.warn?.(`[indexer-daemon] ${modelKey}: ${what}: ${message(error)}`); } catch { /* logging must not stop the loop */ } };
  const embedMany = deps.embedBatch ?? (async (key: string, texts: string[]) => { const out: number[][] = []; for (const text of texts) out.push(await deps.embed(key, text)); return out; });

  /** The job is lost to an error: mark it, count it, announce it. */
  async function failJob(job: HostIndexingJob, error: unknown): Promise<void> {
    const msg = message(error);
    try { await deps.indexing.fail(job.id, msg, job.claimedAt); } catch (failError) { warn(`could not mark ${job.id} failed`, failError); }
    stats.errors++;
    emit(deps, { type: 'error', job, error: msg });
  }

  /** Finish one job whose vector is stored: mark it done, announce it. A throw is this job's alone. */
  async function completeJob(job: HostIndexingJob, t0: number): Promise<void> {
    try {
      await deps.indexing.complete(job.id, job.claimedAt);
      stats.processed++;
      emit(deps, { type: 'done', job, durationMs: Math.round(performance.now() - t0) });
    } catch (error) { await failJob(job, error); }
  }

  /**
   * Store the vectors, then complete each job. Several rows go in ONE store call (one table version, not one per job); if that call throws
   * the rows are written one by one, so only the row that cannot be stored marks its own job error. All jobs of a claim share one model,
   * so one collection.
   */
  async function store(ready: Array<{ job: HostIndexingJob; text: string; vector: number[]; t0: number }>): Promise<void> {
    let stored = false;
    if (deps.upsertVectors && ready.length > 1) {
      try { await deps.upsertVectors(ready[0].job.collection, ready.map(({ job, text, vector }) => ({ docId: job.docId, vector, text }))); stored = true; } catch (error) {
        warn(`batch of ${ready.length} failed to store, writing one by one`, error);
      }
    }
    for (const { job, text, vector, t0 } of ready) {
      if (!stored) {
        try { await deps.upsertVector(job.collection, job.docId, vector, text); } catch (error) { await failJob(job, error); continue; }
      }
      await completeJob(job, t0);
    }
  }

  /** One claimed batch: missing documents complete as no-ops, the rest embed in one call (or one by one if that call throws). */
  async function processBatch(jobs: HostIndexingJob[]): Promise<void> {
    const present: Array<{ job: HostIndexingJob; text: string }> = [];
    for (const job of jobs) {
      emit(deps, { type: 'claimed', job });
      try {
        const text = await deps.indexing.docText(job.docId);
        if (text === null) {
          // The document went between enqueue and claim: the job is done (a no-op); FTS-first, vector-later survives a deleted document.
          await deps.indexing.complete(job.id, job.claimedAt);
          emit(deps, { type: 'doc_missing', job });
          stats.processed++;
        } else present.push({ job, text });
      } catch (error) { await failJob(job, error); }
    }
    if (present.length === 0) return;

    const t0 = performance.now();
    let vectors: number[][] | undefined;
    try {
      vectors = await embedMany(modelKey, present.map((p) => p.text));
      if (!Array.isArray(vectors) || vectors.length !== present.length) throw new Error(`embedder returned ${Array.isArray(vectors) ? vectors.length : 'no'} vectors for ${present.length} texts`);
    } catch (error) {
      if (present.length === 1) { await failJob(present[0].job, error); return; }
      warn(`batch of ${present.length} failed to embed, retrying one by one`, error);
      vectors = undefined;
    }
    const ready: Array<{ job: HostIndexingJob; text: string; vector: number[]; t0: number }> = [];
    for (const [i, { job, text }] of present.entries()) {
      if (vectors) { ready.push({ job, text, vector: vectors[i], t0 }); continue; }
      const t1 = performance.now();
      try { ready.push({ job, text, vector: await deps.embed(modelKey, text), t0: t1 }); } catch (error) { await failJob(job, error); }
    }
    await store(ready);
  }

  /**
   * Merge the table's fragments (#3185): every batch is a table version and a fragment, and ~5,000 of them took a fill from 50 to 13 jobs/s.
   * Called from the loop only, after a batch has finished or on an empty poll, so it never overlaps a write.
   */
  let sinceCompact = 0;
  async function compactNow(): Promise<void> {
    sinceCompact = 0;
    if (!deps.compact) return;
    try {
      const r = await deps.compact(modelKey);
      if (!r || r.skipped) return;
      const counts = r.before !== undefined && r.after !== undefined ? `fragments ${r.before} -> ${r.after} in ${r.ms} ms` : `${r.ms} ms`;
      try { deps.log?.log?.(`[indexer-daemon] compact ${modelKey}: ${counts}`); } catch { /* logging must not stop the loop */ }
    } catch (error) { warn('compact failed', error); }
  }
  const compactEvery = deps.compactEvery ?? 0;

  while (!deps.isShuttingDown()) {
    let jobs: HostIndexingJob[] = [];
    try { jobs = (await deps.indexing.claim(modelKey, batch, deps.leaseMs)) ?? []; } catch (error) { warn('claim failed', error); }
    if (jobs.length === 0) {
      stats.emptyPolls++;
      emit(deps, { type: 'idle', modelKey });
      if (compactEvery > 0 && sinceCompact > 0) await compactNow(); // the queue went idle after writes: once, not on every empty poll
      await sleep(pollMs);
      continue;
    }
    await processBatch(jobs);
    if (compactEvery > 0 && ++sinceCompact >= compactEvery) await compactNow();
  }
  return stats;
}
