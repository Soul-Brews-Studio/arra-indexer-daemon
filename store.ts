// store.ts: what the daemon needs from core's side of the queue, as one interface. `indexing_jobs` is core's table (four
// core writers feed it), so the daemon never owns it: it goes through this. Today the implementation is sqlite-store.ts, a
// shim over the same SQL as core's src/indexer/jobs.ts. When the host API gets an indexing call (#3153) only that file changes.
import type { Models } from './settings.ts';

export type { Models };

export interface EnqueuedJob { id: string; docId: string; modelKey: string; collection: string }

export interface ClaimedJob extends EnqueuedJob {
  /** Lease token: pass it back to done/fail so a stale worker cannot overwrite a re-claim. */
  claimedAt: number;
  attempts: number;
}

export interface IndexingJobRow {
  id: string; doc_id: string; model_key: string; collection: string; status: string; attempts: number;
  created_at: number; claimed_at: number | null; finished_at: number | null; error: string | null;
}

export interface JobFilter { status?: string; modelKey?: string; limit: number }

export interface IndexingStore {
  /** One pending row per model (or one model); [] for a model the registry does not know. */
  enqueue(opts: { docId: string; modelKey?: string; models: Models }): EnqueuedJob[];
  /** Atomically claim the next runnable job of a model (pending, expired lease, or error past its backoff). */
  claim(modelKey: string, now?: number): ClaimedJob | null;
  /** false when the lease was lost: the write is skipped. */
  done(id: string, claimedAt?: number): boolean;
  fail(id: string, error: string, claimedAt?: number): boolean;
  /** pending + claimed rows per model_key: what /health reports. */
  queueDepth(): Record<string, number>;
  list(filter: JobFilter): IndexingJobRow[];
  /** Delete `done` rows older than keepMs; returns how many went. */
  prune(now?: number, keepMs?: number): number;
  /** The document's own text (oracle_fts through its content index), or null when it is gone. */
  docText(docId: string): string | null;
  /** The rule the learn watcher uses: a doc with a pending or claimed job is not queued again. */
  hasActiveJob(docId: string): boolean;
  /** Ids of the live learning documents stored for one source file. */
  learningIds(sourceFile: string): string[];
  close(): void;
}
