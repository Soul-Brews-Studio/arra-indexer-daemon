// Shared fixtures. No test opens a real database: setup.ts moves HOME and the data dir to a temp folder, and the fake host below keeps its
// queue in an array. The tests that need core's real queue (loader.test.ts) run through arra's own loader on a temp database.
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { HostIndexingJob, HostIndexingRow } from '../plugin-sdk.d.ts';
import type { DaemonHostFull } from '../daemon.ts';
import { JOB_ROWS, MODELS } from './golden-cases.ts';

export { JOB_ROWS, MODELS };
export const quiet = { log: () => {}, warn: () => {} };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const tempDir = (prefix = 'indexer-daemon-') => mkdtempSync(join(tmpdir(), prefix));

/** arra's src/ folder for the loader test: ARRA_CORE_SRC, else the checkout next to this repo; undefined when neither has the SDK this needs. */
export function findCoreSrc(): string | undefined {
  const candidates = [process.env.ARRA_CORE_SRC, resolve(import.meta.dir, '../../arra-oracle-v3/src')];
  return candidates.find((dir): dir is string => !!dir && ['plugins/unified-loader.ts', 'indexer/jobs-queue.ts'].every((f) => existsSync(join(dir, f))));
}
export const CORE = findCoreSrc();

export async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) { if (check()) return; await sleep(10); }
  throw new Error('timed out waiting');
}

type Row = HostIndexingRow;
export interface FakeOptions { rows?: Array<Partial<Row> & Pick<Row, 'id'>>; texts?: Record<string, string | null>; docs?: 'all' | Set<string> }

/**
 * A stand-in for ctx.host: core's queue in an array (claim oldest pending first, a lease token, done and error as core's markJob* do) and a
 * vector side that records what was embedded and stored. `calls` counts every touch, so a test can say "nothing was touched".
 */
export function fakeHost(options: FakeOptions = {}) {
  const rows: Row[] = (options.rows ?? []).map((r) => ({ doc_id: `doc-${r.id}`, model_key: 'bge-m3', collection: MODELS['bge-m3'].collection, status: 'pending', attempts: 0, created_at: 1, claimed_at: null, finished_at: null, error: null, ...r }));
  const calls: Record<string, number> = {};
  const touch = (name: string) => { calls[name] = (calls[name] ?? 0) + 1; };
  const embedded: Array<{ model: string; text: string; type?: string }> = [];
  const stored: Array<{ model: string; id: string; document: string; vector?: number[] }> = [];
  let tick = 1_000_000;
  const texts = options.texts ?? {};
  const known = (id: string) => options.docs === undefined || options.docs === 'all' || options.docs.has(id);
  const ref = (r: Row) => ({ id: r.id, docId: r.doc_id, modelKey: r.model_key, collection: r.collection });

  const indexing: DaemonHostFull['indexing'] = {
    async enqueue(docIds, models) {
      touch('enqueue');
      const jobs: ReturnType<typeof ref>[] = []; const errors: string[] = []; let skipped = 0;
      for (const doc of docIds) {
        if (!known(doc)) { errors.push(`${doc}: no such document`); continue; }
        for (const key of models ?? Object.keys(MODELS)) {
          if (rows.some((r) => r.doc_id === doc && r.model_key === key && (r.status === 'pending' || r.status === 'claimed'))) { skipped++; continue; }
          const row: Row = { id: `idx-${Date.now()}-${key.replace(/[^a-z0-9]/gi, '')}-${Math.random().toString(36).slice(2, 8)}`, doc_id: doc, model_key: key, collection: MODELS[key as keyof typeof MODELS].collection, status: 'pending', attempts: 0, created_at: Date.now(), claimed_at: null, finished_at: null, error: null };
          rows.push(row); jobs.push(ref(row));
        }
      }
      return { jobs, skipped, errors };
    },
    async claim(model, limit = 1) {
      touch('claim');
      const out: HostIndexingJob[] = [];
      for (const r of rows.filter((x) => x.model_key === model && x.status === 'pending').sort((a, b) => a.created_at - b.created_at).slice(0, limit)) {
        r.status = 'claimed'; r.claimed_at = ++tick; r.attempts++;
        out.push({ ...ref(r), claimedAt: r.claimed_at, attempts: r.attempts });
      }
      return out;
    },
    async complete(id, claimedAt) { touch('complete'); return finish(id, claimedAt, 'done', null); },
    async fail(id, error, claimedAt) { touch('fail'); return finish(id, claimedAt, 'error', error); },
    async prune() { touch('prune'); const gone = rows.filter((r) => r.status === 'done'); for (const r of gone) rows.splice(rows.indexOf(r), 1); return gone.length; },
    async list({ status, modelKey, limit = 100 } = {}) { touch('list'); return rows.filter((r) => (!status || r.status === status) && (!modelKey || r.model_key === modelKey)).sort((a, b) => b.created_at - a.created_at).slice(0, limit).map((r) => ({ id: r.id, doc_id: r.doc_id, model_key: r.model_key, collection: r.collection, status: r.status, attempts: r.attempts, created_at: r.created_at, claimed_at: r.claimed_at, finished_at: r.finished_at, error: r.error })); },
    async depth() { touch('depth'); const out: Record<string, number> = {}; for (const r of [...rows].sort((a, b) => a.model_key.localeCompare(b.model_key))) if (r.status === 'pending' || r.status === 'claimed') out[r.model_key] = (out[r.model_key] ?? 0) + 1; return out; },
    async docText(id) { touch('docText'); return id in texts ? texts[id] : `synthetic content for ${id}`; },
  };
  function finish(id: string, claimedAt: number | undefined, status: string, error: string | null): boolean {
    const r = rows.find((x) => x.id === id);
    if (!r || (claimedAt !== undefined && (r.status !== 'claimed' || r.claimed_at !== claimedAt))) return false;
    r.status = status; r.error = error; r.finished_at = Date.now();
    return true;
  }

  const vector: DaemonHostFull['vector'] = {
    async models() { touch('models'); return Object.fromEntries(Object.entries(MODELS).map(([k, m]) => [k, { ...m, model: k }])); },
    async embed(textsIn, opts) { touch('embed'); for (const text of textsIn) embedded.push({ model: opts?.model ?? '', text, type: opts?.type }); return textsIn.map(() => [0.5, 0.25, 0.125]); },
    async connect(model = 'bge-m3') {
      touch('connect');
      return {
        query: async () => ({ ids: [], documents: [], metadatas: [], distances: [] }), queryById: async () => ({ ids: [], documents: [], metadatas: [], distances: [] }),
        addDocuments: async (docs) => { touch('addDocuments'); for (const d of docs) stored.push({ model, id: d.id, document: d.document, vector: d.vector }); },
        deleteDocuments: async () => {},
        compact: async () => { touch('compact'); return { before: 9, after: 1, ms: 3 }; },
      };
    },
  };
  return { rows, calls, embedded, stored, indexing, vector, host: { indexing, vector } satisfies DaemonHostFull, touched: () => Object.keys(calls).length > 0 };
}
