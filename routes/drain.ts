// POST /drain: ask for a graceful shutdown. The body is not read.
import { json, type Handler } from './deps.ts';

export const drain: Handler = (deps) => {
  deps.requestShutdown();
  return json({ status: 'draining' });
};
