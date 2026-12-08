// The shape rules the loader does not enforce but every plugin of this family keeps (arra-plugin-template), for an in-process plugin.
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import * as handlers from '../index.ts';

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

  test('in process: no server slot (no side process), routes and a lifecycle, every handler a named export', () => {
    expect(manifest.server).toBeUndefined();
    expect(manifest.mcpTools ?? []).toEqual([]);
    expect(manifest.pages ?? []).toEqual([]);
    expect(manifest.apiRoutes.length).toBe(5);
    for (const name of [...manifest.apiRoutes.map((r: { handler: string }) => r.handler), manifest.lifecycle.init, manifest.lifecycle.destroy]) expect(typeof (handlers as Record<string, unknown>)[name]).toBe('function');
  });

  test('the host block asks for exactly what the code uses, and the sdk pin is the patch that has it (host.indexing\'s worker half: 0.2.4)', () => {
    expect(manifest.host).toEqual({ needs: ['indexing', 'vector'], write: ['indexing', 'vector'] });
    expect(manifest.sdk).toBe('^0.2.4');
  });

  test('settings: configSchema describes every key, and config only sets keys the schema knows', () => {
    const known = Object.keys(manifest.configSchema.properties);
    for (const key of known) expect(manifest.configSchema.properties[key].description?.length).toBeGreaterThan(0);
    for (const key of Object.keys(manifest.config)) expect(known).toContain(key);
    expect(manifest.configSchema.additionalProperties).toBe(false);
  });
});
