// settings.ts: the `config` block of plugin.json (ctx.config: the manifest values with what the Plugins page saved on top), checked.
// claim:           THE SAFETY FLAG. No worker, no prune starts unless this is the boolean `true`. Default false.
// pollIntervalMs:  sleep between polls of an empty queue (default 1000).
// pruneKeepDays:   finished (done) jobs older than this are removed hourly, only while claiming (default 7).
// leaseMs:         a job another worker claimed longer ago than this is taken over (default 600000, core's 10 minutes).
// models:          model keys to run a worker for, a comma-separated string (the Plugins catalog keeps scalars only) or an array (old configs); unset, "" or [] = every configured model. Unknown keys are refused when claiming starts (daemon.ts).
// batch:           jobs one claim takes, and texts one embed call carries, 1 to 100 (host.indexing.claim's max; default 16).
// compactEvery:    batches written between two compactions of the collection (host.vector compact, SDK 0.2.8), and once when the queue goes idle; 0 = off (default 200).
export interface Settings { claim: boolean; pollIntervalMs: number; pruneKeepDays: number; leaseMs: number; models?: string[]; batch: number; compactEvery: number }

const KNOWN = ['claim', 'pollIntervalMs', 'pruneKeepDays', 'leaseMs', 'models', 'batch', 'compactEvery'];

function integer(name: string, value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`config.${name} must be an integer from ${min} to ${max}, got: ${JSON.stringify(value)}`);
  return value;
}

/** `"a, b"` or `["a", "b"]` to the keys: trimmed, empties dropped, deduplicated; undefined (every model) when none. Anything else throws. */
function modelKeys(models: unknown): string[] | undefined {
  if (models === undefined) return undefined;
  const bad = () => new Error(`config.models must be a comma-separated string of model keys (or an array of them), got: ${JSON.stringify(models)}`);
  let keys: string[];
  if (typeof models === 'string') keys = models.split(',');
  else if (Array.isArray(models) && models.every((key) => typeof key === 'string' && key !== '')) keys = models;
  else throw bad();
  const clean = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
  return clean.length ? clean : undefined;
}

/** Throws with the field that is wrong; the caller (init) then does not claim. `claim` must be a boolean: "true" and 1 are refused, not read as on. */
export function checkSettings(config: Record<string, unknown> = {}): Settings {
  const unknown = Object.keys(config).filter((key) => !KNOWN.includes(key));
  if (unknown.length) throw new Error(`config has no key ${unknown.map((key) => `"${key}"`).join(', ')} (known: ${KNOWN.join(', ')})`);
  if (config.claim !== undefined && typeof config.claim !== 'boolean') throw new Error(`config.claim must be true or false, got: ${JSON.stringify(config.claim)}`);
  return {
    claim: config.claim === true,
    models: modelKeys(config.models),
    batch: integer('batch', config.batch, 16, 1, 100),
    compactEvery: integer('compactEvery', config.compactEvery, 200, 0),
    pollIntervalMs: integer('pollIntervalMs', config.pollIntervalMs, 1000, 10),
    pruneKeepDays: integer('pruneKeepDays', config.pruneKeepDays, 7, 1),
    leaseMs: integer('leaseMs', config.leaseMs, 10 * 60_000, 1000, 24 * 60 * 60_000),
  };
}
