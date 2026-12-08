// POST /index { doc_id, model_key? }: queue one job per model (or one model). 503 while draining, 400 on bad input.
import { json, type Handler } from './deps.ts';
import { parseOptionalModelKey, parseRequiredString } from './model.ts';

class Validation extends Error {}

/** The body the way core's Elysia route sees it: JSON or urlencoded parse, anything else is a string with no fields. */
async function readBody(req: Request): Promise<unknown> {
  const type = req.headers.get('content-type') ?? '';
  const raw = await req.text();
  if (type.includes('application/json')) {
    if (raw === '') return undefined;
    try { return JSON.parse(raw); } catch { throw new Error('Bad Request'); }
  }
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(raw));
  return raw === '' ? undefined : raw;
}

/** t.Object({ doc_id: t.Optional(t.String()), model_key: t.Optional(t.String()) }): the message keeps core's first fields. */
function validate(body: unknown): Record<string, unknown> {
  const fail = (property: string, summary: string, found?: unknown) => new Validation(JSON.stringify({
    type: 'validation', on: 'body', property, message: property === 'root' ? 'Expected object' : 'Expected string', summary, expected: {}, ...(found === undefined ? {} : { found }),
  }, null, 2));
  if (typeof body === 'string') return {};
  if (body === null || typeof body !== 'object') throw fail('root', 'Expected object');
  for (const key of ['doc_id', 'model_key']) {
    const value = (body as Record<string, unknown>)[key];
    if (value !== undefined && typeof value !== 'string') throw fail(`/${key}`, `Expected property '${key}' to be string but found: ${JSON.stringify(value)}`, body);
  }
  return body as Record<string, unknown>;
}

export const jobEnqueue: Handler = async (deps, req) => {
  const body = validate(await readBody(req));
  if (deps.isShuttingDown()) return json({ error: 'shutting down' }, 503);
  const docId = parseRequiredString(body.doc_id, 'doc_id');
  if (!docId.ok) return json({ error: docId.error }, 400);
  const modelKey = parseOptionalModelKey(body.model_key, deps.models);
  if (!modelKey.ok) return json({ error: modelKey.error }, 400);
  return json({ jobs: deps.store.enqueue({ docId: docId.value, modelKey: modelKey.value, models: deps.models }) });
};
