/** (verbatim port of core src/indexer/upsert-vector.ts)
 * The daemon's vector-write step, extracted so it can be tested without LanceDB or Ollama.
 *
 * It lived as a closure inside `startDaemon`, which needs a real SQLite handle, real model
 * presets, a live LanceDB table and a running Ollama — so nothing covered it, and #2806
 * survived on both `main` and `alpha` for months while every pipeline metric read green.
 * Berlin's report asked for "a test asserting a stored vector ≠ embed('')"; that test is
 * only writable if this function can be reached with a fake store.
 *
 * See `__tests__/upsert-vector.test.ts`.
 */

/** The slice of `VectorStoreAdapter` this step needs. */
export interface UpsertCapableStore {
  addDocuments(
    docs: Array<{ id: string; document: string; metadata: Record<string, string | number>; vector?: number[] }>,
  ): Promise<void>;
}

export interface UpsertVectorDeps {
  /** Model presets keyed by model key; only `collection` is read. */
  models: Record<string, { collection: string }>;
  getStore: (modelKey: string) => Promise<UpsertCapableStore>;
  /** Injectable for tests. Defaults to `Date.now`. */
  now?: () => number;
}

export type UpsertVector = (
  collection: string,
  docId: string,
  vector: number[],
  text: string,
) => Promise<void>;

/** One row of a batch write: the vector and the text it came from. */
export interface UpsertRow { docId: string; vector: number[]; text: string }
/** Write many rows of one collection in ONE `addDocuments` call (one LanceDB mergeInsert = one table version, not one per row). */
export type UpsertVectors = (collection: string, rows: UpsertRow[]) => Promise<void>;

/**
 * Build the batch writer. Each row gets the checks `makeUpsertVector` always had (an unusable vector is refused), and ALL rows are checked
 * before the single `addDocuments` call: one bad row throws and writes nothing, so the caller can retry row by row and fail only that row.
 *
 * Two properties this guarantees, both violated before #2806:
 *
 * 1. **The row stores the text the vector came from.** The old code passed `document: ''`
 *    and dropped the vector with `void vector`, so the store embedded the empty string and
 *    every daemon-indexed document got the same meaningless embedding.
 * 2. **An unusable vector fails the job.** A thrown error is marked on the queue row; a
 *    stored bad vector is invisible. Loud beats silent.
 *
 * Row *identity* is deliberately not handled here. `addDocuments` used to append on a
 * duplicate id — a re-index took one deployment from 3,325 to 3,953 rows — but that is an
 * adapter concern, and the LanceDB adapter now does a native `mergeInsert` upsert
 * (@DUMPDUMPY, #2796). Papering over it here would have fixed one caller and left every
 * other one broken.
 */
export function makeUpsertVectors(deps: UpsertVectorDeps): UpsertVectors {
  const now = deps.now ?? Date.now;

  return async function upsertVectors(collection, rows) {
    if (rows.length === 0) return;
    const entry = Object.entries(deps.models).find(([, model]) => model.collection === collection);
    if (!entry) throw new Error(`No registered model has collection: ${collection}`);
    const [modelKey] = entry;

    for (const { docId, vector } of rows) {
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error(`Refusing to store ${docId} in ${collection}: embedder returned no vector`);
      }
    }

    const store = await deps.getStore(modelKey);
    const indexedAt = now();
    await store.addDocuments(rows.map(({ docId, vector, text }) => (
      { id: docId, document: text, vector, metadata: { id: docId, indexed_at: indexedAt } }
    )));
  };
}

/** The single-row writer: `makeUpsertVectors` with one row. */
export function makeUpsertVector(deps: UpsertVectorDeps): UpsertVector {
  const upsertVectors = makeUpsertVectors(deps);
  return (collection, docId, vector, text) => upsertVectors(collection, [{ docId, vector, text }]);
}
