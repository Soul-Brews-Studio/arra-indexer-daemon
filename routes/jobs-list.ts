// GET /jobs?status&model&limit: newest first, at most 1,000.
import { json, type Handler } from './deps.ts';
import { parseJobsQuery } from './model.ts';

/** Elysia hands a repeated query key's last value to a t.String(): so do we. */
const last = (url: URL, key: string) => url.searchParams.getAll(key).at(-1);

export const jobsList: Handler = (deps, _req, url) => {
  const parsed = parseJobsQuery({ status: last(url, 'status'), model: last(url, 'model'), limit: last(url, 'limit') }, deps.models);
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const jobs = deps.store.list(parsed.value);
  return json({ jobs, count: jobs.length });
};
