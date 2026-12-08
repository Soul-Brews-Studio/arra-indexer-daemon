// settings.ts: the `config` block of plugin.json (ctx.config: the manifest values with what the Plugins page saved on top), checked.
// claim:           THE SAFETY FLAG. No worker, no prune starts unless this is the boolean `true`. Default false.
// pollIntervalMs:  sleep between polls of an empty queue (default 1000).
// pruneKeepDays:   finished (done) jobs older than this are removed hourly, only while claiming (default 7).
// leaseMs:         a job another worker claimed longer ago than this is taken over (default 600000, core's 10 minutes).
export interface Settings { claim: boolean; pollIntervalMs: number; pruneKeepDays: number; leaseMs: number }

const KNOWN = ['claim', 'pollIntervalMs', 'pruneKeepDays', 'leaseMs'];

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
  return {
    claim: config.claim === true,
    pollIntervalMs: integer('pollIntervalMs', config.pollIntervalMs, 1000, 10),
    pruneKeepDays: integer('pruneKeepDays', config.pruneKeepDays, 7, 1),
    leaseMs: integer('leaseMs', config.leaseMs, 10 * 60_000, 1000, 24 * 60 * 60_000),
  };
}
