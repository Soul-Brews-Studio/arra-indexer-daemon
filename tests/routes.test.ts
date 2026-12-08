// The routes beyond the recorded answers (golden.test.ts): what they ask of the host, what they do with its answers, and the one place the
// queue changes the answer of core's old daemon: /index goes through host.indexing.enqueue (a document that exists, not queued twice).
import { afterEach, describe, expect, test } from 'bun:test';
import { destroy, drain, enqueue, health, jobs } from '../index.ts';
import { fakeHost } from './helpers.ts';

afterEach(() => destroy());
const post = (body: unknown) => ({ request: new Request('http://local/index', { method: 'POST' }), body });
const ctx = (fake: ReturnType<typeof fakeHost>, extra: Record<string, unknown> = {}) => ({ config: {}, host: fake.host, ...extra }) as never;
const read = async (res: Response) => ({ status: res.status, body: await res.json() as Record<string, unknown> });

describe('POST /index', () => {
  test('hands the trimmed doc id and the one model to host.indexing.enqueue', async () => {
    const fake = fakeHost({ docs: new Set(['doc-a']) });
    const calls: unknown[][] = [];
    const real = fake.indexing.enqueue;
    fake.indexing.enqueue = async (...args) => { calls.push(args); return real(...args); };
    const res = await read(await enqueue(ctx(fake, post({ doc_id: ' doc-a ', model_key: ' qwen3 ' }))));
    expect(calls).toEqual([[['doc-a'], ['qwen3']]]);
    expect(res).toEqual({ status: 200, body: { jobs: [{ id: expect.any(String), docId: 'doc-a', modelKey: 'qwen3', collection: 'oracle_knowledge_qwen3' }] } });
  });

  test('without model_key it asks for every model (undefined, core\'s default)', async () => {
    const fake = fakeHost();
    const calls: unknown[][] = [];
    const real = fake.indexing.enqueue;
    fake.indexing.enqueue = async (...args) => { calls.push(args); return real(...args); };
    const res = await read(await enqueue(ctx(fake, post({ doc_id: 'x' }))));
    expect(calls).toEqual([[['x'], undefined]]);
    expect((res.body.jobs as unknown[]).length).toBe(2);
  });

  test('a document that is not there, or already queued, is told in `errors` and `skipped`, only when there is something to tell', async () => {
    const fake = fakeHost({ docs: new Set(['known']) });
    expect(await read(await enqueue(ctx(fake, post({ doc_id: 'ghost' }))))).toEqual({ status: 200, body: { jobs: [], errors: ['ghost: no such document'] } });
    await enqueue(ctx(fake, post({ doc_id: 'known', model_key: 'bge-m3' })));
    expect(await read(await enqueue(ctx(fake, post({ doc_id: 'known', model_key: 'bge-m3' }))))).toEqual({ status: 200, body: { jobs: [], skipped: 1 } });
    expect(fake.rows.length).toBe(1);
  });

  test('while draining it is 503 and touches nothing, whatever the body', async () => {
    const fake = fakeHost();
    await drain(ctx(fake));
    for (const body of [{ doc_id: 'x' }, { doc_id: '  ' }, { model_key: 'nope' }]) expect(await read(await enqueue(ctx(fake, post(body))))).toEqual({ status: 503, body: { error: 'shutting down' } });
    expect(fake.calls.enqueue ?? 0).toBe(0);
  });

  test('a host that throws answers 500 { error }, as core\'s daemon did for every error', async () => {
    const fake = fakeHost();
    fake.indexing.enqueue = async () => { throw new Error('database is locked'); };
    expect(await read(await enqueue(ctx(fake, post({ doc_id: 'x' }))))).toEqual({ status: 500, body: { error: 'database is locked' } });
  });
});

describe('GET /jobs and /health', () => {
  test('/jobs passes status, model and the capped limit to host.indexing.list, and counts what it got', async () => {
    const fake = fakeHost({ rows: [{ id: 'a', created_at: 1 }, { id: 'b', created_at: 2, status: 'done' }] });
    const calls: unknown[] = [];
    const real = fake.indexing.list;
    fake.indexing.list = async (filter) => { calls.push(filter); return real(filter); };
    const res = await read(await jobs(ctx(fake, { request: new Request('http://local/jobs?status=%20pending%20&model=bge-m3&limit=99999') })));
    expect(calls).toEqual([{ status: 'pending', modelKey: 'bge-m3', limit: 1000 }]);
    expect(res.body).toMatchObject({ count: 1, jobs: [{ id: 'a', status: 'pending' }] });
  });

  test('the query comes from ctx.query when there is no request', async () => {
    const fake = fakeHost({ rows: [{ id: 'a' }, { id: 'b', created_at: 2 }] });
    expect((await read(await jobs(ctx(fake, { query: { limit: '1' } })))).body.count).toBe(1);
  });

  test('/health: queue depth from the queue, models from the registry, the drain flag', async () => {
    const fake = fakeHost({ rows: [{ id: 'a' }, { id: 'b', status: 'claimed' }, { id: 'c', model_key: 'qwen3' }, { id: 'd', status: 'done' }] });
    expect((await read(await health(ctx(fake)))).body).toEqual({ status: 'ok', service: 'arra-indexer', shutting_down: false, queue_depth: { 'bge-m3': 2, qwen3: 1 }, models: ['bge-m3', 'qwen3'] });
    await drain(ctx(fake));
    expect((await read(await health(ctx(fake)))).body.shutting_down).toBe(true);
  });

  test('an arra without host.indexing answers 500 with what to do, not a crash', async () => {
    const res = await read(await health({ config: {}, host: { sdk: {}, log: {} } } as never));
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('no host.indexing or host.vector');
  });
});
