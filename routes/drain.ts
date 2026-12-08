import { json, type Handler } from './deps.ts';

export const drain: Handler = (deps) => {
  deps.requestShutdown();
  return json({ status: 'draining' });
};
