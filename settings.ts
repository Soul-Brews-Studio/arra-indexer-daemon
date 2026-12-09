// settings.ts: the `config` block of plugin.json (ctx.config: the manifest values with what the Plugins page saved on top), checked.
// claim:           THE SAFETY FLAG. No worker, no prune starts unless this is the boolean `true`. Default false.
// pollIntervalMs:  sleep between polls of an empty queue (default 1000).
// pruneKeepDays:   finished (done) jobs older than this are removed hourly, only while claiming (default 7).
// leaseMs:         a job another worker claimed longer ago than this is taken over (default 600000, core's 10 minutes).
// models:          model keys to run a worker for; unset or [] = every configured model. Unknown keys are refused when claiming starts (daemon.ts).
// batch:           jobs one claim takes, and texts one embed call carries, 1 to 100 (host.indexing.claim's max; default 16).
export interface Settings { claim: boolean; pollIntervalMs: number; pruneKeepDays: number; leaseMs: number; models?: string[]; batch: number }

const KNOWN = ['claim', 'pollIntervalMs', 'pruneKeepDays', 'leaseMs', 'models', 'batch'];

function integer(name: string, value: unknown, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(`config.${name} must be an integer from ${min} to ${max}, got: ${JSON.stringify(value)}`);
  return value;
}

/** Throws with the field that is wrong; the caller (init) then does not claim. `claim` must be a boolean: "true" and 1 are refused, not read as on. */
export function checkSettings(config: Record<string, unknown> = {}): Settings {
  const unknown = Object.keys(config).filter((key) => !KNOWN.includes(key));
  if (unknown.length) throw new Error(`config has no key ${unknown.map((key) => `"${key}"`).join(', ')} (known: ${KNOWN.join(', ')})`);
  if (config.claim !== undefined && typeof config.claim !== 'boolean') throw new Error(`config.claim must be true or false, got: ${JSON.stringify(config.claim)}`);
  const { models } = config;
  if (models !== undefined && (!Array.isArray(models) || models.some((key) => typeof key !== 'string' || key === ''))) throw new Error(`config.models must be an array of model keys, got: ${JSON.stringify(models)}`);
  return {
    claim: config.claim === true,
    models: models?.length ? [...new Set(models as string[])] : undefined,
    batch: integer('batch', config.batch, 16, 1, 100),
    pollIntervalMs: integer('pollIntervalMs', config.pollIntervalMs, 1000, 10),
    pruneKeepDays: integer('pruneKeepDays', config.pruneKeepDays, 7, 1),
    leaseMs: integer('leaseMs', config.leaseMs, 10 * 60_000, 1000, 24 * 60 * 60_000),
  };
}
