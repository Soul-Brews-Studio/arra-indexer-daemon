// GET /health: queue depth per model, whether a drain was asked for, the model keys.
import { json, type Handler } from './deps.ts';

export const health: Handler = (deps) => json({
  status: 'ok',
  service: 'arra-indexer',
  shutting_down: deps.isShuttingDown(),
  queue_depth: deps.store.queueDepth(),
  models: Object.keys(deps.models),
});
