# indexer-daemon: dev recipes. Bun only.
# ARRA_CORE_SRC: arra's src/ folder. Optional for `test` (the parity suites against core's own code skip without it);
# needed at runtime for `claim: true` (the embedder and vector store come from core's source until #3143 / host.vector).
plugins := env_var_or_default("ARRA_PLUGINS", env_var("HOME") + "/.arra/plugins")

default:
    @just --list

# every file parses and type-checks (tsc needs bun-types: `bun install`), plugin.json is JSON, no file is over 250 lines
check:
    bun build --no-bundle *.ts routes/*.ts --outdir /tmp/indexer-daemon-check >/dev/null
    bun -e 'JSON.parse(require("fs").readFileSync("plugin.json","utf8"))' && echo "ok: plugin files parse, plugin.json is JSON"
    bunx tsc --noEmit
    @bash -c 'bad=$(wc -l *.ts routes/*.ts tests/*.ts | awk "\$1 > 250 && \$2 != \"total\" {print}"); if [ -n "$bad" ]; then echo "over 250 lines:"; echo "$bad"; exit 1; fi; echo "ok: every file is 250 lines or fewer"'

# bun test against temp folders only (setup.ts moves HOME and the data dir). With ARRA_CORE_SRC the parity suites run too.
test:
    bun test --isolate tests/

# run the daemon by hand on a TEMP database (claim stays false unless you edit plugin.json): DB=/tmp/x/oracle.db just serve
serve:
    ORACLE_DB_PATH="${DB:?set DB to a database file, not the live one}" ARRA_PLUGIN_PORT="${PORT:-47781}" bun serve.ts

# copy this checkout into arra's plugin folder (a no-op when it already is that folder)
install:
    #!/usr/bin/env bash
    set -euo pipefail
    dest="{{plugins}}/indexer-daemon"
    if [ "$(cd "$dest" 2>/dev/null && pwd -P)" = "$(pwd -P)" ]; then echo "already installed here: $dest"; exit 0; fi
    mkdir -p "$dest"
    rsync -a --exclude .git --exclude node_modules --exclude tests --exclude scripts ./ "$dest/"
    echo "installed: $dest (claim is false: it serves its API and claims nothing until plugin.json config.claim is true)"
