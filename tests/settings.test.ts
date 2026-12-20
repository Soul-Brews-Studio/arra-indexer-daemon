// settings.ts: the config block, checked. claim is the safety flag, so it is strict.
import { describe, expect, test } from 'bun:test';
import { checkSettings } from '../settings.ts';
import manifest from '../plugin.json';

describe('checkSettings', () => {
  test('defaults: not claiming, a second between polls, seven days, core\'s ten-minute lease', () => {
    expect(checkSettings({})).toEqual({ claim: false, pollIntervalMs: 1000, pruneKeepDays: 7, leaseMs: 600_000, models: undefined, batch: 16, compactEvery: 200 });
    expect(checkSettings(undefined)).toEqual(checkSettings({}));
  });

  test('the shipped config block is what the defaults are', () => {
    expect(checkSettings(manifest.config)).toEqual(checkSettings({}));
  });

  test('compactEvery: 0 turns compaction off, a negative or fractional number is refused', () => {
    expect(checkSettings({ compactEvery: 0 }).compactEvery).toBe(0);
    expect(checkSettings({ compactEvery: 50 }).compactEvery).toBe(50);
    for (const compactEvery of [-1, 1.5, '200']) expect(() => checkSettings({ compactEvery })).toThrow('config.compactEvery');
  });

  test('claim is on only for the boolean true', () => {
    expect(checkSettings({ claim: true }).claim).toBe(true);
    expect(checkSettings({ claim: false }).claim).toBe(false);
    for (const claim of ['true', 1, 'yes', null, [], {}]) expect(() => checkSettings({ claim })).toThrow('config.claim must be true or false');
  });

  test('numbers are checked, with the field named', () => {
    expect(checkSettings({ pollIntervalMs: 10, pruneKeepDays: 1, leaseMs: 1000 })).toMatchObject({ pollIntervalMs: 10, pruneKeepDays: 1, leaseMs: 1000 });
    expect(() => checkSettings({ pollIntervalMs: 9 })).toThrow('config.pollIntervalMs must be an integer from 10');
    expect(() => checkSettings({ pruneKeepDays: 0 })).toThrow('config.pruneKeepDays');
    expect(() => checkSettings({ pruneKeepDays: 1.5 })).toThrow('config.pruneKeepDays');
    expect(() => checkSettings({ leaseMs: 999 })).toThrow('config.leaseMs');
    expect(() => checkSettings({ leaseMs: 86_400_001 })).toThrow('config.leaseMs');
    expect(() => checkSettings({ leaseMs: '600000' })).toThrow('config.leaseMs');
  });

  test('models: unset, "" or [] is every model; a comma-separated string is split, trimmed, deduplicated; an array still works', () => {
    for (const models of [undefined, '', '  ', ' , ,', []]) expect(checkSettings({ models }).models).toBeUndefined();
    expect(checkSettings({ models: 'gemma-ane' }).models).toEqual(['gemma-ane']);
    expect(checkSettings({ models: 'gemma-ane, bge-m3' }).models).toEqual(['gemma-ane', 'bge-m3']);
    expect(checkSettings({ models: ' gemma-ane ,,bge-m3,gemma-ane,' }).models).toEqual(['gemma-ane', 'bge-m3']);
    expect(checkSettings({ models: ['gemma-ane', 'gemma-ane', 'bge-m3'] }).models).toEqual(['gemma-ane', 'bge-m3']);
  });

  test('models: anything that is not a string or an array of strings is refused by name', () => {
    for (const models of [1, true, null, {}, [1], [''], ['a', null]]) expect(() => checkSettings({ models })).toThrow('config.models must be a comma-separated string');
  });

  test('plugin.json: models is a string setting (the Plugins catalog drops arrays), with the shipped default ""', () => {
    expect(manifest.configSchema.properties.models).toMatchObject({ type: 'string', default: '' });
    expect(manifest.config.models).toBe('');
  });

  test('batch is an integer from 1 to 100 (host.indexing.claim\'s maximum)', () => {
    expect(checkSettings({ batch: 1 }).batch).toBe(1);
    expect(checkSettings({ batch: 100 }).batch).toBe(100);
    for (const batch of [0, 101, 1.5, '16', null]) expect(() => checkSettings({ batch })).toThrow('config.batch must be an integer from 1 to 100');
  });

  test('a key the plugin does not have (the 0.1.0 side-process keys included) is refused by name', () => {
    expect(() => checkSettings({ port: 47781, learnWatcher: false })).toThrow('config has no key "port", "learnWatcher"');
  });
});
