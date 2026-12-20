# indexer-daemon

The vector indexing worker of [arra-oracle](https://github.com/Soul-Brews-Studio/arra-oracle-v3), as a plugin that runs **inside arra's process** (no side process). It claims jobs from the `indexing_jobs` queue, embeds each document, writes the vector, and answers a small control API (`health`, `index`, `jobs`, `events`, `drain`). **It claims nothing until you set `claim` to `true`.**

## Install

```
maw plugin install Soul-Brews-Studio/arra-indexer-daemon
arra plugin install Soul-Brews-Studio/arra-indexer-daemon
```

Update: `maw plugin update indexer-daemon`

Needs arra with plugin SDK 0.2.8 (`host.indexing` with its worker half, `host.vector` with `compact()`): `GET /api/plugins/sdk` says which.

## Quick start

Installing it changes nothing: `claim` is `false`. Look at a queue without touching it, and add a job:

```
curl -s 'http://127.0.0.1:47778/api/indexer-daemon/health'
curl -s 'http://127.0.0.1:47778/api/indexer-daemon/jobs?status=pending&limit=5'
curl -s -X POST http://127.0.0.1:47778/api/indexer-daemon/index \
  -H 'content-type: application/json' -d '{"doc_id":"some-doc","model_key":"bge-m3"}'
```

To start embedding, set `claim` to `true` on the Plugins page (or in `plugin.json`) and reload the plugin: the workers start in `init` and stop in `destroy`.

| route | answers |
|---|---|
| `GET /api/indexer-daemon/health` | `{ status: "ok", service: "arra-indexer", shutting_down, queue_depth: { <model>: n }, models: [...] }` |
| `POST /api/indexer-daemon/index` | `{ doc_id, model_key? }` gives `{ jobs: [...] }`; `503 { error: "shutting down" }` while draining, `400` on bad input |
| `GET /api/indexer-daemon/jobs` | `?status=pending\|claimed\|done\|error&model=&limit=` (default 100, at most 1000) gives `{ jobs, count }` |
| `GET /api/indexer-daemon/events` | Server-Sent Events: `claimed`, `done`, `error`, `doc_missing`, `idle`, and a `heartbeat` every 15 s |
| `POST /api/indexer-daemon/drain` | `{ status: "draining" }`: stop taking work, finish the job in hand; a reload starts fresh |

The JSON, status codes and SSE frames are the ones arra's own indexer daemon answered before it became a plugin: `tests/golden/` holds what it answered (39 requests and the event stream, recorded before core dropped it) and `tests/golden.test.ts` holds the plugin to it.

## Configuration

`config` of `plugin.json` (checked by its `configSchema`), with what the Plugins page saved on top.

| key | default | meaning |
|---|---|---|
| `claim` | `false` | **must be the boolean `true`** for any worker or prune to start. Anything else (`"true"`, `1`, missing) is off, and a non-boolean is refused by name in the log |
| `pollIntervalMs` | `1000` | sleep between polls of an empty queue |
| `pruneKeepDays` | `7` | finished (`done`) jobs older than this are removed hourly, only while `claim` is true |
| `leaseMs` | `600000` | a job another worker claimed longer ago than this is taken over (core's default, 10 minutes) |
| `models` | `""` | comma-separated model keys to run a worker for (`"gemma-ane, bge-m3"`; spaces and repeats are ignored; the Plugins catalog keeps scalar settings only, hence a string, though a JSON array from an old config is still read); empty means every key of `vector-server.json`. A key that is not configured refuses to claim (logged, with the configured keys listed). Use it to fill one model without starting the pile of another, e.g. `"gemma-ane"` |
| `batch` | `16` | `1` to `100`: a worker claims up to this many jobs in one call and embeds their texts in one `host.vector.embed` call. If that call throws, the batch is retried text by text, so one bad text marks only its own job `error`. A deleted document still completes as `doc_missing`, per job. `1` is one job at a time |
| `compactEvery` | `200` | batches written between two compactions of the vector table (`host.vector` `compact()`, LanceDB `optimize()`), and once when the queue goes idle; `0` is off. Every batch adds a table fragment and thousands of them slow each write (50 to 13 jobs/s at ~5,000); this keeps a long fill's rate flat. Runs between batches, never during a write, and logs `compact <model>: fragments a -> b in N ms`. A host older than SDK 0.2.8 has no `compact`: logged once, the fill goes on |

The models come from arra's own vector config (`vector-server.json`), one worker each (only the ones in `models`, when set). There is no port, database path or `ARRA_CORE_SRC` any more: the plugin uses `ctx.host`, never core's files.

## Safety: why `claim` exists

A queue can hold a long pile of old pending jobs (the one this was built against holds 524,191 from August). The first worker to start would embed every one of them. So:

- `claim` is `false` by default. With it, the plugin serves the API, shows the queue and enqueues on `POST /index`, and claims, embeds and prunes nothing. Turning it on is a deliberate edit.
- The only code path that starts a worker is `startWorkers` in `daemon.ts`, called from `init`, and it returns at once unless `claim === true`. Installing, loading, reloading and calling a route never reach it. `tests/guard.test.ts` counts every host call with `claim` off (none), and `tests/loader.test.ts` runs the same against arra's real queue on a temp database.
- Before turning `claim` on for a database with an old queue, decide: drain it on purpose (hours of embedding), or cancel it first with `arra-indexer cancel` (rows kept, never retried).
- Tests never open a real database: `tests/setup.ts` moves `HOME` and the data dir to a temp folder.

## Notes

- **Where the URLs are.** The old daemon ran on its own port (47779, also arra's canvas default) with no `/api` prefix: `/health`, `/index`, `/jobs`, `/events`, `/drain`. Arra never served those paths itself, and generic root names on a shared server invite clashes, so the plugin serves them under `/api/indexer-daemon/`. To use other paths, edit `apiRoutes` in `plugin.json`: nothing else names them.
- **Answers that differ from the old daemon.** `POST /index` goes through `host.indexing.enqueue`: it queues a document that exists and is not already pending or claimed for the model, and adds `skipped` and `errors` to `{ jobs }` when there is something to say (the old daemon queued any id, even one with no document). A request arra's router refuses before any handler is a 400 `Bad Request` for an unparsable JSON body (the daemon: 500 `{ error }`, and `/drain` with such a body: 200), and `OPTIONS` is 404.
- **The queue is core's.** `indexing_jobs` is a core table. The plugin never writes it: claim, lease, backoff, done, error, prune, list and depth are `host.indexing`, each one call onto core's `src/indexer/jobs.ts`. The text it embeds is `host.indexing.docText`, the stored original from `oracle_fts` (what the old worker embedded), not `host.documents.get`, which reads the file on disk first.
- **Writing vectors.** `host.vector.embed` then `connect(model).addDocuments` with the precomputed vectors and the texts they came from (#2806), one call for the whole batch (one table version, not one per job; if it throws, the rows are written one by one so only the failing job errors); the engine is whatever `vector-server.json` names.
- **Learn watcher.** Gone from this plugin: `arra-watcher` owns watching `ψ/learn`, so no folder has two watchers.
- **More than one process.** The stdio MCP server and short CLI commands load plugins too, so each runs `init`. A claim is atomic, so two workers share the queue instead of repeating work; keep `claim` off where you do not want a worker.
- **Errors.** Like the old daemon, an error inside a route answers `500 { "error": "..." }`; a body the old validator rejected gives a 500 whose message starts the same way (`type`, `on`, `property`, `message`, `summary`).

## Development

```
git clone https://github.com/Soul-Brews-Studio/arra-indexer-daemon
cd arra-indexer-daemon
just test      # bun test --isolate tests/ , temp folders only
just check     # files parse, tsc, plugin.json, no file over 250 lines
ARRA_CORE_SRC=/path/to/arra-oracle-v3/src just test   # adds tests/loader.test.ts: arra's own loader and real queue on a temp database
```

`scripts/record-golden.ts` records what a core that still had `src/routes/indexer-daemon` answered; it cannot run against a core that dropped it, which is why its output is checked in.

Versioning: CalVer `yy.m.d-alpha.HMM`, `just calver` to bump.
