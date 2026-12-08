// The shape rules the loader does not enforce but every plugin of this family keeps (arra-plugin-template), for a server-slot plugin.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', 'plugin.json'), 'utf8'));

describe('plugin.json shape', () => {
  test('identity: a catalog name, a semver version, a description, tier extra, an entry that exists', () => {
    expect(manifest.name).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(manifest.description.length).toBeGreaterThan(20);
    expect(manifest.description.length).toBeLessThanOrEqual(500);
    expect(manifest.tier).toBe('extra');
    expect(fs.existsSync(path.join(import.meta.dir, '..', manifest.entry))).toBe(true);
  });

  test('the server slot: bun serve.ts, /health, not autostarted; no routes, tools or pages (the API is on its own port)', () => {
    expect(manifest.server).toEqual({ command: 'bun', args: ['serve.ts'], healthPath: '/health', autostart: false });
    expect(manifest.apiRoutes ?? []).toEqual([]);
    expect(manifest.mcpTools ?? []).toEqual([]);
    expect(manifest.pages ?? []).toEqual([]);
  });

  test('settings: configSchema describes every key, and config only sets keys the schema knows', () => {
    const known = Object.keys(manifest.configSchema.properties);
    for (const key of known) expect(manifest.configSchema.properties[key].description?.length).toBeGreaterThan(0);
    for (const key of Object.keys(manifest.config)) expect(known).toContain(key);
    expect(manifest.configSchema.additionalProperties).toBe(false);
  });
});
