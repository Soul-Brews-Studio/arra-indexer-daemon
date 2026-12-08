// settings.ts: what the daemon is told. Read from the `config` block of plugin.json plus a few environment overrides.
// A side process does not get the values the Plugins page saves (arra only hands it its environment), so edit plugin.json
// and restart the plugin to change one.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type Models = Record<string, { collection: string }>;

export interface Settings {
  /** The safety flag. The daemon claims jobs only when this is literally `true`. */
  claim: boolean;
  host: string;
  port: number;
  dbPath: string;
  repoRoot: string;
  models: Models | undefined;
  pollIntervalMs: number;
  pruneKeepDays: number;
  learnWatcher: boolean;
  /** arra's `src/` folder: the shim for the vector store and the learn document store. Optional. */
  coreSrc: string | undefined;
}

const DEFAULT_PORT = 47781; // NOT 47779: that is arra's canvas default (src/canvas/standalone.ts) and the old daemon default.
const DATA_DIR_NAME = '.arra-oracle-v2';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function integer(name: string, value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`config.${name} must be an integer from ${min} to ${max}, got: ${JSON.stringify(value)}`);
  return value;
}

function flag(name: string, value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new Error(`config.${name} must be true or false, got: ${JSON.stringify(value)}`);
  return value;
}

function models(value: unknown): Models | undefined {
  if (value === undefined) return undefined;
  const entries = value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value as Record<string, unknown>) : [];
  const out: Models = {};
  for (const [key, entry] of entries) {
    const collection = text((entry as { collection?: unknown } | null)?.collection);
    if (!collection) throw new Error(`config.models.${key}.collection must be a non-empty string`);
    out[key] = { collection };
  }
  if (entries.length !== Object.keys(out).length || !entries.length) throw new Error('config.models must be an object of { model_key: { collection } }');
  return out;
}

/** The port: the loader's (ARRA_PLUGIN_PORT) wins, then INDEXER_PORT, PORT, config.port, 47781. Port 0 picks a free one. */
export function resolvePort(env: Record<string, string | undefined>, configPort: unknown): number {
  for (const raw of [env.ARRA_PLUGIN_PORT, env.INDEXER_PORT, env.PORT]) {
    if (raw === undefined || raw === '') continue;
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`port must be an integer from 0 to 65535, got: ${raw}`);
    return port;
  }
  return integer('port', configPort, DEFAULT_PORT, 0, 65535);
}

/** Read and check the `config` block of a plugin.json. Throws with the field that is wrong. */
export function loadSettings(
  env: Record<string, string | undefined> = process.env,
  path = join(import.meta.dir, 'plugin.json'),
): Settings {
  const config = (JSON.parse(readFileSync(path, 'utf8')).config ?? {}) as Record<string, unknown>;
  const dataDir = text(env.ORACLE_DATA_DIR) ?? join(text(env.HOME) ?? homedir(), DATA_DIR_NAME);
  return {
    claim: flag('claim', config.claim),
    host: text(env.INDEXER_HOST) ?? text(config.host) ?? '127.0.0.1',
    port: resolvePort(env, config.port),
    dbPath: text(config.dbPath) ?? text(env.ORACLE_DB_PATH) ?? join(dataDir, 'oracle.db'),
    repoRoot: text(config.repoRoot) ?? text(env.ORACLE_REPO_ROOT) ?? dataDir,
    models: models(config.models),
    pollIntervalMs: integer('pollIntervalMs', config.pollIntervalMs, 1000, 10),
    pruneKeepDays: integer('pruneKeepDays', config.pruneKeepDays, 7, 1),
    learnWatcher: flag('learnWatcher', config.learnWatcher),
    coreSrc: text(env.ARRA_CORE_SRC),
  };
}
