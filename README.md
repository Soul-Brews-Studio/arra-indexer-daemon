# indexer-daemon

The vector indexing worker of [arra-oracle](https://github.com/Soul-Brews-Studio/arra-oracle-v3), as a plugin. It runs as a side process (the `server` slot): it claims jobs from the `indexing_jobs` queue, embeds each document, writes the vector, and answers a small control API (`/health`, `/index`, `/jobs`, `/events`, `/drain`) on a port of its own. **It claims nothing until you set `claim` to `true`.**

## Install

```
maw plugin install Soul-Brews-Studio/arra-indexer-daemon
arra plugin install Soul-Brews-Studio/arra-indexer-daemon
```

Update: `maw plugin update indexer-daemon`

## Quick start

Installing it changes nothing: `autostart` is off and `claim` is `false`. Look at a queue without touching it (the first request to the plugin's path starts the process, and with `claim: false` it only serves the API):

```
curl -s 'http://127.0.0.1:47778/api/plugins/indexer-daemon/server/jobs?status=pending&limit=5'
curl -s -X POST http://127.0.0.1:47778/api/plugins/indexer-daemon/server/index \
  -H 'content-type: application/json' -d '{"doc_id":"some-doc","model_key":"bge-m3"}'
```

To start embedding, point it at arra's source (the embedder and vector store come from there until the host API has them), then edit `plugin.json` and restart the plugin:

```
export ARRA_CORE_SRC=/path/to/arra-oracle-v3/src
# plugin.json: "config": { "claim": true, ... }
```

| route | answers |
|---|---|
| `GET /health` | `{ status: "ok", service: "arra-indexer", shutting_down, queue_depth: { <model>: n }, models: [...] }` |
| `POST /index` | `{ doc_id, model_key? }` gives `{ jobs: [...] }`; `503 { error: "shutting down" }` while draining, `400` on bad input |
| `GET /jobs` | `?status=pending\|claimed\|done\|error&model=&limit=` (default 100, at most 1000) gives `{ jobs, count }` |
| `GET /events` | Server-Sent Events: `claimed`, `done`, `error`, `doc_missing`, `idle`, and a `heartbeat` every 15 s |
| `POST /drain` | `{ status: "draining" }`: stop taking work, finish the job in hand |

The paths, verbs, JSON and status codes are the ones arra's own daemon answered before it became a plugin (`tests/parity-api.test.ts` runs both side by side). There is no `/api` prefix on the daemon's own port.

## Configuration

Read from the `config` block of `plugin.json` (checked by its `configSchema`) at start. A side process does not receive the values the Plugins page saves, so edit the file and restart the plugin.

| key | default | meaning |
|---|---|---|
| `claim` | `false` | **must be the boolean `true`** for any worker, prune or watcher to start. Anything else (`"true"`, `1`, missing) is off |
| `port` | `47781` | used when run by hand. Under arra the loader's `ARRA_PLUGIN_PORT` wins, then `INDEXER_PORT`, `PORT`, this |
| `host` | `127.0.0.1` | `INDEXER_HOST` overrides |
| `dbPath` | `ORACLE_DB_PATH`, else `<ORACLE_DATA_DIR>/oracle.db` | the database; it is opened read-write and must exist (a wrong path does not create an empty one) |
| `models` | from `vector-server.json` (needs `ARRA_CORE_SRC`) | `{ "<model_key>": { "collection": "..." } }` |
| `pollIntervalMs` | `1000` | sleep between empty-queue polls |
| `pruneKeepDays` | `7` | finished (`done`) jobs older than this are removed hourly, only while `claim` is true |
| `learnWatcher` | `false` | also watch `ψ/learn`, `ψ/memory/learnings` and project `ψ` dirs (needs `ARRA_CORE_SRC` and `claim`) |
| `repoRoot` | `ORACLE_REPO_ROOT`, else the data dir | where `ψ/` lives, for the learn watcher |

Environment: `ARRA_CORE_SRC` (arra's `src/` folder), `ORACLE_DB_PATH`, `ORACLE_DATA_DIR`, `ARRA_PLUGIN_PORT`, `INDEXER_PORT`, `INDEXER_HOST`.

## Safety: why `claim` exists

A queue can hold a long pile of old pending jobs. The first worker to start would embed every one of them. So:

- `autostart` is `false`. That is not enough on its own: arra starts a server-slot plugin on the first request to `/api/plugins/indexer-daemon/server/*`, so the process can start anyway.
- `claim` is `false`. With it, the process serves the API, shows the queue and enqueues on `POST /index`, and claims, embeds, prunes and watches nothing. Turning it on is a deliberate edit of `plugin.json`.
- `claim: true` without an embedder (no `ARRA_CORE_SRC`) refuses to start and exits 1 instead of guessing.
- Tests never open a real database: `tests/setup.ts` moves `HOME` and the data dir to a temp folder.

## Notes

- **Port.** The old daemon listened on 47779, which is also arra's canvas default (`DEFAULT_CANVAS_PORT`). The default here is 47781. Under arra the loader gives a free port and the routes are at `/api/plugins/indexer-daemon/server/...`. By hand, `INDEXER_PORT` still works.
- **`/health` behind arra.** The loader answers `/api/plugins/indexer-daemon/server/health` itself (its own status: `{ ok, healthy, ... }`), so the daemon's `queue_depth` is read from its own port, or from `/jobs`.
- **The queue is core's.** `indexing_jobs` is a core table (four core writers feed it). The daemon reaches it through one file, `sqlite-store.ts`, which runs the same SQL as core's `src/indexer/jobs.ts`; `tests/parity-jobs.test.ts` fails if core's claim, lease or backoff rules move.
- **Errors.** Like the old daemon, any error and any unknown path answers `500 { "error": "..." }` (including `NOT_FOUND`), and a body Elysia's validator rejects gives a 500 whose message starts the same way (`type`, `on`, `property`, `message`, `summary`).
- **Learn watcher.** Off by default. `arra-watcher` already watches `ψ/learn`; two watchers of one folder can double-queue. See `PHASE-B.md`.

## Development

```
git clone https://github.com/Soul-Brews-Studio/arra-indexer-daemon
cd arra-indexer-daemon
just test      # bun test --isolate tests/ , temp folders only
just check     # files parse, tsc, plugin.json, no file over 250 lines
ARRA_CORE_SRC=/path/to/arra-oracle-v3/src just test   # adds the parity suites against core's own code
```
