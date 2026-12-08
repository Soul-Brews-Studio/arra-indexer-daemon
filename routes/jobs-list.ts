import { json, type Handler } from './deps.ts';
import { parseJobsQuery } from './model.ts';

/** Elysia hands a repeated query key's last value to a t.String(): so do we. */
const last = (url: URL, key: string) => url.searchParams.getAll(key).at(-1);

export const jobsList: Handler = async (deps, { url }) => {
  const parsed = parseJobsQuery({ status: last(url, 'status'), model: last(url, 'model'), limit: last(url, 'limit') }, await deps.host.vector.models());
  if (!parsed.ok) return json({ error: parsed.error }, 400);
  const jobs = await deps.host.indexing.list(parsed.value);
  return json({ jobs, count: jobs.length });
};
