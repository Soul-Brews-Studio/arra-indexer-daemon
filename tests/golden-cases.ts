// The requests recorded from core's daemon (scripts/record-golden.ts) and replayed against the plugin (tests/golden.test.ts).
// Paths are the OLD daemon paths; the plugin serves them under /api/indexer-daemon (see PREFIX in tests/golden.test.ts).
export const MODELS = { 'bge-m3': { collection: 'oracle_knowledge_bge_m3' }, qwen3: { collection: 'oracle_knowledge_qwen3' } };

/** Twelve jobs, every status, two models: what every case starts from. */
export const JOB_ROWS = Array.from({ length: 12 }, (_, i) => {
  const n = i + 1;
  const model = n % 3 ? 'bge-m3' : 'qwen3';
  return { id: `j${n}`, doc_id: `doc-${n}`, model_key: model, collection: MODELS[model as keyof typeof MODELS].collection, status: ['pending', 'claimed', 'done', 'error'][n % 4], attempts: n % 4, created_at: n, error: n % 4 === 3 ? 'boom' : null };
});

const post = (body: unknown, type = 'application/json'): RequestInit => ({ method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body) });

export interface Case { label: string; path: string; init?: RequestInit; shutdown?: boolean }
export const CASES: Case[] = [
  { label: 'health', path: '/health' }, { label: 'health trailing slash', path: '/health/' }, { label: 'health HEAD', path: '/health', init: { method: 'HEAD' } },
  { label: 'health while draining', path: '/health', shutdown: true },
  { label: 'jobs all', path: '/jobs' }, { label: 'jobs status', path: '/jobs?status=pending' }, { label: 'jobs status trimmed', path: '/jobs?status=%20done%20&model=%20qwen3%20&limit=%202%20' },
  { label: 'jobs model', path: '/jobs?model=bge-m3&limit=3' }, { label: 'jobs bad status', path: '/jobs?status=bogus' }, { label: 'jobs blank status', path: '/jobs?status=' },
  { label: 'jobs blank model', path: '/jobs?model=%20' }, { label: 'jobs unknown model', path: '/jobs?model=nope' }, { label: 'jobs limit 0', path: '/jobs?limit=0' },
  { label: 'jobs limit -1', path: '/jobs?limit=-1' }, { label: 'jobs limit abc', path: '/jobs?limit=abc' }, { label: 'jobs limit huge', path: '/jobs?limit=99999' },
  { label: 'jobs empty limit', path: '/jobs?limit=' }, { label: 'jobs repeated limit', path: '/jobs?limit=1&limit=2' }, { label: 'jobs repeated status', path: '/jobs?status=pending&status=done' },
  { label: 'jobs while draining', path: '/jobs', shutdown: true },
  { label: 'index all models', path: '/index', init: post({ doc_id: 'new-doc' }) }, { label: 'index one model', path: '/index', init: post({ doc_id: ' new ', model_key: ' qwen3 ' }) },
  { label: 'index no doc_id', path: '/index', init: post({}) }, { label: 'index blank doc_id', path: '/index', init: post({ doc_id: '   ' }) },
  { label: 'index blank model', path: '/index', init: post({ doc_id: 'x', model_key: '  ' }) }, { label: 'index unknown model', path: '/index', init: post({ doc_id: 'x', model_key: 'nope' }) },
  { label: 'index extra fields', path: '/index', init: post({ doc_id: 'x', extra: 1 }) }, { label: 'index array body', path: '/index', init: post('[]') },
  { label: 'index text body', path: '/index', init: post('doc_id=a', 'text/plain') }, { label: 'index urlencoded', path: '/index', init: post('doc_id=from-form', 'application/x-www-form-urlencoded') },
  { label: 'index number doc_id', path: '/index', init: post({ doc_id: 5 }) }, { label: 'index number model_key', path: '/index', init: post({ doc_id: 'a', model_key: 7 }) },
  { label: 'index null model_key', path: '/index', init: post({ doc_id: 'a', model_key: null }) }, { label: 'index null body', path: '/index', init: post('null') },
  { label: 'index no body', path: '/index', init: { method: 'POST' } },
  { label: 'index while draining', path: '/index', init: post({ doc_id: 'x' }), shutdown: true }, { label: 'index blank while draining', path: '/index', init: post({ doc_id: '  ' }), shutdown: true },
  { label: 'drain', path: '/drain', init: { method: 'POST' } }, { label: 'drain with junk body', path: '/drain', init: post('garbage') },
];

export const SSE_EVENTS = [
  { type: 'claimed', job: { id: 'j1', docId: 'doc-1', modelKey: 'bge-m3', collection: 'c' } },
  { type: 'done', job: { id: 'j1', docId: 'doc-1', modelKey: 'bge-m3', collection: 'c' }, durationMs: 12 },
  { type: 'error', job: { id: 'j2', docId: 'doc-2', modelKey: 'bge-m3', collection: 'c' }, error: 'Ollama timeout' },
  { type: 'doc_missing', job: { id: 'j3', docId: 'doc-3', modelKey: 'bge-m3', collection: 'c' } },
  { type: 'idle', modelKey: 'bge-m3' },
];
