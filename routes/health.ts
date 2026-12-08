import { json, type Handler } from './deps.ts';

export const health: Handler = async (deps) => {
  const [queueDepth, models] = await Promise.all([deps.host.indexing.depth(), deps.host.vector.models()]);
  return json({ status: 'ok', service: 'arra-indexer', shutting_down: deps.isShuttingDown(), queue_depth: queueDepth, models: Object.keys(models) });
};
