import { json, type Handler } from './deps.ts';
import { parseOptionalModelKey, parseRequiredString } from './model.ts';

/** t.Object({ doc_id: t.Optional(t.String()), model_key: t.Optional(t.String()) }) of core's route: the message keeps core's first fields. */
function validate(body: unknown): Record<string, unknown> {
  const fail = (property: string, summary: string, found?: unknown) => new Error(JSON.stringify({
    type: 'validation', on: 'body', property, message: property === 'root' ? 'Expected object' : 'Expected string', summary, expected: {}, ...(found === undefined ? {} : { found }),
  }, null, 2));
  if (typeof body === 'string') return {}; // a text body has no fields
  if (body === null || body === undefined || typeof body !== 'object') throw fail('root', 'Expected object');
  for (const key of ['doc_id', 'model_key']) {
    const value = (body as Record<string, unknown>)[key];
    if (value !== undefined && typeof value !== 'string') throw fail(`/${key}`, `Expected property '${key}' to be string but found: ${JSON.stringify(value)}`, body);
  }
  return body as Record<string, unknown>;
}

/**
 * Same answers as core's `POST /index`, with one difference the queue makes: core's `host.indexing.enqueue` queues a document that exists
 * and is not already pending or claimed for the model. So `{ jobs }` is what was queued; `skipped` (already queued) and `errors` (no such
 * document, a failed insert) are added only when they are not empty.
 */
export const jobEnqueue: Handler = async (deps, { body: raw }) => {
  const body = validate(raw);
  if (deps.isShuttingDown()) return json({ error: 'shutting down' }, 503);
  const docId = parseRequiredString(body.doc_id, 'doc_id');
  if (!docId.ok) return json({ error: docId.error }, 400);
  const modelKey = parseOptionalModelKey(body.model_key, await deps.host.vector.models());
  if (!modelKey.ok) return json({ error: modelKey.error }, 400);
  const queued = await deps.host.indexing.enqueue([docId.value], modelKey.value ? [modelKey.value] : undefined);
  return json({ jobs: queued.jobs, ...(queued.skipped ? { skipped: queued.skipped } : {}), ...(queued.errors.length ? { errors: queued.errors } : {}) });
};
