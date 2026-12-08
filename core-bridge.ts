// core-bridge.ts: THE SECOND SHIM. Two things the daemon needs that only core's source can do today:
//   - the vector registry and store: getEmbeddingModels() reads vector-server.json, createVectorStoreForModel() builds the
//     LanceDB (or other) store with its embedder (src/vector/factory.ts). Sunset: #3143 (engines as plugins) + host.vector.
//   - storing one learn file's documents (src/indexer/learn-doc-source.ts: chunking, FTS, pointer index). Sunset: host.documents.index.
// It imports them by path from ARRA_CORE_SRC (arra's src/ folder). Without it the daemon still serves its control API; it
// cannot claim (no embedder) and cannot run the learn watcher, and it says so instead of guessing.
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';
import type { Models } from './store.ts';
import type { UpsertCapableStore } from './upsert-vector.ts';

export type Embedder = { embed: (texts: string[], type?: 'query' | 'passage') => Promise<number[][]> };
export type VectorStore = UpsertCapableStore & { connect(): Promise<void>; ensureCollection(): Promise<void>; embedder?: Embedder };

export interface CoreBridge {
  /** The enabled models, `{ model_key: { collection, ... } }`. */
  models(): Models;
  /** The (lazy, cached) connected store of one model. */
  getStore(modelKey: string): Promise<VectorStore>;
  /** Read one learn file into documents and store them; the ids. */
  storeLearnFile(db: Database, repoRoot: string, filePath: string): string[];
}

export async function loadCoreBridge(coreSrc: string): Promise<CoreBridge> {
  const factory = await import(join(coreSrc, 'vector', 'factory.ts'));
  const learn = await import(join(coreSrc, 'indexer', 'learn-doc-source.ts'));
  const models = factory.getEmbeddingModels() as Record<string, { collection: string }>;
  const stores = new Map<string, Promise<VectorStore>>();
  return {
    models: () => models,
    getStore(modelKey) {
      const preset = models[modelKey];
      if (!preset) return Promise.reject(new Error(`Unknown model_key: ${modelKey}`));
      let store = stores.get(modelKey);
      if (!store) {
        store = (async () => {
          const s = factory.createVectorStoreForModel(preset) as VectorStore;
          await s.connect();
          await s.ensureCollection();
          return s;
        })();
        store.catch(() => stores.delete(modelKey)); // a failed connect is retried on the next job
        stores.set(modelKey, store);
      }
      return store;
    },
    storeLearnFile: (db, repoRoot, filePath) => learn.storeSqliteDocuments(db, learn.readLearningDocuments(repoRoot, filePath)),
  };
}
