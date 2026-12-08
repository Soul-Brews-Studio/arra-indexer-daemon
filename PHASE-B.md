# PHASE-B: take the indexer daemon out of core

Issue #3141, epic #3128. Phase A built this plugin with core untouched (arra `43983c53`, branch `feat/split-indexer-3141`; nothing was
changed in that worktree). All `file:line` below are arra at `43983c53`. Phase B starts when wave 0 has landed (#3132, #3133, #3134, #3135)
and the host API asks in section 0.4 are answered. Do the plugin edits (A) before the core removals (B); keep each box green on its own.

## 0. Decisions to make first

### 0.1 Who owns which file (with #3145, the watcher)

`arra-watcher` phase B is already built on `feat/split-watcher-3145` (`70d4836f`): it runs in arra's process on `ctx.host.documents.index`
and `core kept: watch-utils.ts, learn-doc-source.ts, jobs.ts, learn-watcher.ts`. Its phase A note (`git show acbe913:PHASE-B.md` in
`arra-watcher`; the file was deleted in `685d9ed` when its phase B finished) proposed "one watcher per folder" and "the queue idempotent in core".

| file | lines | owner after the split | how the other side reaches it |
|---|---|---|---|
| `src/indexer/jobs.ts` | 244 | **core**: `indexing_jobs` is core's table; four core writers feed it (`src/tools/learn.ts:26`, `src/services/file-watcher.ts:211` until #3145 lands, `src/indexer/reindex-state.ts:104`, `src/arra/vault-index.ts:108`) plus the CLI | this plugin: `sqlite-store.ts` (the shim, same SQL, pinned by `tests/parity-jobs.test.ts`) until a core call exists (0.4). `arra-watcher`: `host.documents.index` |
| `src/indexer/learn-doc-source.ts` | 204 | **core** (also `collectors.ts:9`, `tests/http/memory/integration-closeout.test.ts:8`, `tests/unit/indexer/structure-derivation.test.ts:6`) | `arra-watcher`: `host.documents.index` (psi/learn only: it refuses other folders). This plugin: `core-bridge.ts` `storeLearnFile`, by path from `ARRA_CORE_SRC`, sunset = `host.documents.index` accepting `ψ/memory/learnings` and project dirs. `learn-paths.ts` keeps 5 pure helpers; `tests/parity-source.test.ts` compares them with core's |
| `src/indexer/watch-utils.ts` | 59 | **core while `tests/unit/indexer/hardening.test.ts:8` uses it** (`learn-watcher.ts:27` leaves with its file; `file-watcher.ts` leaves with #3145). Plugin copies: here (`watch-utils.ts`, verbatim, pinned by a test) and in `arra-watcher` | no host API: 59 lines of `fs`. Two plugin copies is cheaper than a package. Delete core's file when the hardening case that imports it moves out |
| `src/indexer/learn-watcher.ts` | 184 | **this plugin** (`learn-watcher.ts` + `learn-source.ts`), **off by default** (`learnWatcher: false`) | see 0.2 |
| `src/indexer/discovery.ts` | 135 | **core** (`collectors.ts` and others use it) | this plugin copies `discoverProjectPsiDirs` (25 lines, `learn-paths.ts`), pinned by a test |

### 0.2 The learn watcher: one watcher per folder (decision for Nat and the #3145 owner)

Two watchers cover `ψ/learn` once both plugins are installed: `arra-watcher` (`<repoRoot>/ψ/learn` only) and this plugin's (`learnRoots`:
`ψ/memory/learnings`, `ψ/learn`, and each project's `memory/learnings` and `learn`). They overlap on `ψ/learn`. Both queue through "no pending or
claimed job for this doc", which is not one transaction and has no unique key (`src/db/schema.ts:110-121`), so two processes can queue a doc twice.
Phase A therefore ships this watcher off. Recommendation, in order:

1. **Keep it off while `arra-watcher` is installed**, or install only one.
2. **End state: the daemon plugin drops its watcher and `arra-watcher` widens its roots** to `ψ/memory/learnings` and the project dirs. Reason: a side
   process has no `ctx.host`, so this plugin can only index through the `ARRA_CORE_SRC` shim, while `arra-watcher` runs in-process with
   `host.documents.index`. One implementation, in the process that owns the document tables. Needs `host.documents.index` to accept those folders
   (today it refuses a file outside `ψ/learn`). Then delete here: `learn-watcher.ts`, `learn-source.ts`, `watch-utils.ts`, the `learn*` half of
   `learn-paths.ts`, `storeLearnFile` in `core-bridge.ts`, the `learnWatcher` and `repoRoot` config keys; and core deletes `learn-watcher.ts`.
3. If Nat wants the daemon's watcher kept: remove `PSI_LEARN_REL` and the project `learn` dirs from `learnRoots` (`learn-watcher.ts`, `learnRoots`) so
   no folder has two watchers, and say in the README which folders each plugin owns.

### 0.3 The queue must be idempotent in core, not in two watchers

One unique index on `indexing_jobs(doc_id, model_key) WHERE status IN ('pending','claimed')` (a migration after `0048`,
`src/db/migrations/`) and `INSERT ... ON CONFLICT DO NOTHING` in `src/indexer/jobs.ts:62-85` (`enqueueIndexJob`, returning only what was inserted).
Then two writers cannot double-queue, whatever 0.2 decides. Measured on the live database (read-only, 2026-12-08): 0 duplicate active
`(doc_id, model_key)` pairs among 524,191 pending rows, so the index builds. When it lands: change `enqueue` in `sqlite-store.ts` the same way;
`tests/parity-jobs.test.ts` ("enqueue") then compares both.

### 0.4 How a side process reaches core's queue: the host API asks (for #3153)

`host.indexing.enqueue(docIds, models?)` is on #3153's list. It is not enough, for two reasons found while building this:

- **A server-slot process has no `ctx.host`.** `host` is handed to handlers inside arra's process. The daemon is a separate `bun serve.ts`, so it can
  only call core over HTTP, or open the database (what `sqlite-store.ts` does).
- **The daemon needs more than enqueue**: claim (lease, backoff, dead-sweep), done, fail, list, queue depth, prune, and the document's text for embedding.
  And a vector write (`host.vector` on #3153 is `search` and `embed`; the daemon needs `upsert(collection, docs)`).

Options: (a) **recommended**: core serves `/api/indexing/{claim,done,fail,jobs,depth,prune}` and `/api/vector/upsert` on loopback and the daemon is a pure
HTTP client (no `ARRA_CORE_SRC`, no second SQLite writer, no WAL contention, `sqlite-store.ts` and `core-bridge.ts` are deleted; the embedder goes over the
embedder contract, `docs/design/embedder-contract.md`); (b) keep `sqlite-store.ts` as the standing shim (works today, second writer on `oracle.db`);
(c) run the worker in-process (`lifecycle.init` loop) on `host.indexing` + `host.vector`, which drops the side process but puts embedding in the server's
event loop. Until one is chosen the shims stay and are documented in their file headers.

### 0.5 The stale queue

Live `indexing_jobs`: 524,191 rows, all `pending`, all `bge-m3` (`enabled: true`), created 2026-08-20; every one points at a distinct existing document
(0 orphans), so a worker would embed 524,191 real documents. This plugin ships `claim: false` and refuses to claim otherwise (`daemon.ts`
`startWorkers`, `tests/guard.test.ts`). Before anyone sets `claim: true` on that database Nat decides: drain it on purpose (hours of embedding), or
cancel it first (rows kept, never retried: `UPDATE indexing_jobs SET status='error', error='cancelled by CLI', finished_at=strftime('%s','now')*1000 WHERE status='pending'`
is what `arra-indexer cancel` writes per job, `arra-indexer.ts:194-199`, and `claimNextJob` skips that marker, `jobs.ts:97,141`; reverse with
`SET status='pending', error=NULL, finished_at=NULL WHERE error='cancelled by CLI'`). Not done here.

### 0.6 Name, port, health

- **Plugin name `indexer-daemon`** (lead's decision) vs the issue's `arra-indexer-daemon`. The name sets the route prefix `/api/plugins/<name>/server/`
  and the saved on/off. If it changes: `plugin.json`, README, `tests/loader.test.ts`, `tests/contract.test.ts`, the index entry.
- **Port.** The old default 47779 is also `DEFAULT_CANVAS_PORT` (`src/canvas/standalone.ts:12`) and `canvas-serve --port 47779`
  (`packages/canvas-plugins/src/index.ts:124`). This plugin defaults to 47781 (free in the repo; ARRA_PLUGIN_PORT, then INDEXER_PORT, PORT, `config.port`).
  Under the loader the port is a free one. `deploy/pm2/ecosystem.oracle-stack.config.js:36-47` pins `INDEXER_PORT: '47779'` for the old daemon.
- **`GET /health` is shadowed behind arra.** The loader answers `/api/plugins/<name>/server/health` itself (`src/plugins/unified-server.ts`, the
  `.get('/api/plugins/:name/server/health')` route: `{ ok, plugin, healthy, status, healthPath, routePrefix, startedAt }`), so the daemon's `queue_depth` and `models` are
  only on its own port. Measured in `tests/loader.test.ts`. Options: leave it (the loader's check already calls `/health`); add an alias
  (`GET /queue`, same JSON) to the five routes; or let the loader forward when the plugin asks. Not decided; not added (five routes stay five).
- **Error shapes kept as they were.** The old daemon's `onError` turned every error and every unknown path into `500 { error }` (`NOT_FOUND`, a body
  that is not JSON). That is wrong-ish, and kept for parity (`tests/parity-api.test.ts`); a one-line change in `api.ts` if Nat wants 404 and 400.

## A. In this plugin (once 0.4 is answered)

- [ ] `sqlite-store.ts` (whole file) replaced by the core call: `claim`, `done`, `fail`, `queueDepth`, `list`, `prune`, `enqueue`, `docText`,
      `hasActiveJob`, `learningIds` each become one call. Keep the `IndexingStore` interface (`store.ts`); only the implementation changes, the routes,
      the worker and the tests that use `freshStore()` do not. Keep `tests/parity-jobs.test.ts` until core's `jobs.ts` is the only implementation.
- [ ] `core-bridge.ts` replaced by `host.vector` (embed, upsert) and the registry (`getEmbeddingModels`) from #3143 (`depends: ["arra-vector-lancedb"]` in
      `plugin.json`: vector engines first, daemon second). Delete `ARRA_CORE_SRC` from `settings.ts`, `plugin.json`, the README and the `justfile` header.
- [ ] `openDb` (`sqlite-store.ts`) disappears with the file; the WAL and 5,000 ms busy timeout it sets are then core's (one writer).
- [ ] `plugin.json`: add `"host": { "needs": [...] }` and `"depends": ["arra-vector-lancedb"]` for the plugin SDK check; keep `server.autostart: false` and
      `config.claim: false` until Nat has decided 0.5. Autostart `true` is a separate, deliberate release.
- [ ] `index.json` entry in `arra-plugins` (not done in phase A; `bun scripts/plugin-split-gate.ts <dir> --index <arra-plugins>/index.json` says `index: no
      index entry named indexer-daemon`): `{ "name": "indexer-daemon", "repo": "Soul-Brews-Studio/arra-indexer-daemon", "provides": ["server"],
      "description": "Vector indexing worker: claims indexing_jobs, embeds, writes vectors. Claims nothing until config.claim is true.", "minArra": "<first core with the host pieces>" }`.
- [ ] Tag `v0.1.0`, push, create the GitHub repo: Nat's step (nothing was pushed).
- [ ] Verify on a clean temp data dir (not the live DB): install, `GET /api/plugins/indexer-daemon/server/jobs`, `POST .../index` with a doc that has FTS text,
      set `claim: true` with a fake or real embedder, the job reaches `done`, `GET .../jobs?status=done` shows it, the vector row exists in the lancedb
      collection. Phase A did the queue half with a real SQLite file and a fake embedder (`tests/guard.test.ts` "a clean data dir").

## B. In arra core (after A is merged and installed by default)

Remove, 913 lines of `src/` (issue count; this run measured 362 + 551 = 913):

- [ ] `src/routes/indexer-daemon/` (9 files, 362 lines: `deps.ts` 54, `drain.ts` 7, `events.ts` 60, `health.ts` 20, `index.ts` 30, `job-enqueue.ts` 37,
      `jobs-list.ts` 44, `model.ts` 67, `routes.gen.ts` 43); `bun scripts/gen-routes.ts`; `tests/build/routes-generated.test.ts` stays green
- [ ] `src/indexer/daemon.ts` (153), `src/indexer/worker.ts` (144), `src/indexer/learn-watcher.ts` (184), `src/indexer/upsert-vector.ts` (70)
- [ ] `src/indexer/arra-indexer.ts:222-225`: the `daemon` subcommand prints "install the plugin: `maw plugin install Soul-Brews-Studio/arra-indexer-daemon`" and
      returns non-zero instead of `await import('./daemon.ts')`; `:45` (`CliDeps.startDaemon`) goes; `:54` help text says "daemon: moved to the indexer-daemon plugin"
- [ ] `src/indexer/jobs.ts:181` `pruneFinishedJobs` keeps its tests but loses its only caller (`daemon.ts:122`): keep it for the CLI/host call (0.4), say so in the PR
- [ ] `deploy/pm2/ecosystem.oracle-stack.config.js:36-47` (`oracle-indexer`, `args: 'src/indexer/daemon.ts'`, `INDEXER_PORT: '47779'`): run the plugin
      (`bun serve.ts` with `cwd` = the plugin folder, `ARRA_PLUGIN_PORT`), or drop the app if arra's loader runs it
- [ ] `src/config/schema.ts:90-91,171,179`: `INDEXER_HOST` and `INDEXER_PORT` stay (they are plugin overrides now); only the comment, if any, changes
- [ ] Keep: `src/indexer/jobs.ts`, `reindex-state.ts`, `arra-indexer.ts`, `watch-utils.ts` and `discovery.ts` (see 0.1), `learn-doc-source.ts`

Tests (all paths relative to the repo root):

- [ ] Delete `tests/http/indexer-daemon/` (2 files, 281 lines): ported as `tests/edges.test.ts` here
- [ ] Delete `tests/unit/indexer/api.test.ts` (226), `api-harness.ts` (88), `worker.test.ts` (206), `worker-harness.ts` (69), `learn-watcher.test.ts` (221),
      `upsert-vector.test.ts` (152): ported here (`api.test.ts`, `worker.test.ts`, `learn-watcher*.test.ts`, `upsert-vector.test.ts`)
- [ ] `tests/unit/indexer/arra-indexer-daemon.test.ts` (38): rewrite to expect the "install the plugin" message and a non-zero exit
- [ ] `tests/unit/indexer/hardening.test.ts:9` imports `runWorker` and `:8` imports `listDirs, listFiles` from `watch-utils.ts`; the case at `:57-70`
      (observer failures must not poison indexing) moves here (`tests/worker.test.ts` already holds the same rule) and the watch-utils case moves with its file
- [ ] `tests/http/errors/route-cluster-error-paths.test.ts:25` (import) and `:112-120` (the `indexer-daemon` case): delete
- [ ] Keep and run: `tests/unit/indexer/jobs*.test.ts`, `arra-indexer.test.ts`, `reindex*.test.ts`

Docs:

- [ ] `docs/RETIRED.md`: one row. Suggested: `| <date> | src/routes/indexer-daemon/ (5 routes), src/indexer/{daemon,worker,learn-watcher,upsert-vector}.ts | removed from core at <commit>; no core server file mounted
      them, only the daemon did | git checkout <last-commit-with-it> -- src/routes/indexer-daemon src/indexer | plugin indexer-daemon (Soul-Brews-Studio/arra-indexer-daemon) | the worker is a separate
      process already; the claim guard keeps the stale queue from draining on install (issue #3141) |`
- [ ] `AGENTS.md:125`: drop `indexer-daemon` from the cluster list; `docs/design/core-middleware-extensions.md:216`: drop "indexer-daemon: plugin dedupe"
- [ ] `src/catalog/moved.ts`: no entry. Core never served these five paths (no `/api` prefix, daemon only), so there is no old URL to hint at
- [ ] `docs/architecture.md:33` ("daemon jobs") and `docs/DOCKER-MCP-TOOLKIT.md:9,29` (47779 is the vector sidecar there): read, change only if wrong

Gate for B: `bunx tsc --noEmit`; `bun test --isolate tests/unit/indexer/ tests/unit/tools/ tests/build/`; `bun test --isolate tests/http/errors/`;
core `src/` 92,477 to 91,564; `rg "routes/indexer-daemon" src` empty; `src/indexer/daemon.ts` gone.

## Risks that stay open after B

- **A second writer on `oracle.db`** while `sqlite-store.ts` is the shim (core plus the daemon). The shim sets WAL and a 5,000 ms busy timeout; the host call (0.4 a) removes it.
- **Autostart is not a gate.** `autostart:false` only skips the boot start; the first request to `/api/plugins/indexer-daemon/server/*` starts the process
  (`tests/loader.test.ts`). The guard is `claim`. Anything that can edit `plugin.json` can turn it on.
- **Config does not reach a side process from the Plugins page.** arra only passes the environment; `claim` and the rest are read from `plugin.json` at start.
- **`/health` cost.** `queueDepth` reads the partial index only: 168 ms at 524,191 pending rows (temp copy), inside the loader's 500 ms probe but not by much.
  The old query (`GROUP BY status, model_key`) also read every `done` row.
- **No consumer exists in this repo** (no `fetch` to the daemon in `src/` or `frontend/src`): "same URLs" is proven by `tests/parity-api.test.ts` against core's Elysia
  daemon, 42 requests plus SSE frame for frame, not by a client.
- **`ARRA_CORE_SRC` is a path into another checkout.** Until 0.4 is built, `claim: true` and the learn watcher need it, and a core change to `vector/factory.ts` or
  `learn-doc-source.ts` can break the plugin without a test noticing (the parity suites only run with it set).
