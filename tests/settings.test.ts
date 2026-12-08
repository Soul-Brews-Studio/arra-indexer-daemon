import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadSettings, resolvePort } from '../settings.ts';
import { tempDir } from './helpers.ts';

function manifest(config: unknown): string {
  const file = path.join(tempDir(), 'plugin.json');
  fs.writeFileSync(file, JSON.stringify({ name: 'indexer-daemon', config }));
  return file;
}

describe('defaults (the shipped plugin.json)', () => {
  const settings = loadSettings({ HOME: process.env.HOME });
  test('claim is OFF, learn watcher is OFF, autostart is off', () => {
    expect(settings.claim).toBe(false);
    expect(settings.learnWatcher).toBe(false);
    const plugin = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '..', 'plugin.json'), 'utf8'));
    expect(plugin.server.autostart).toBe(false);
    expect(plugin.config.claim).toBe(false);
  });
  test('the port is 47781, not 47779 (arra\'s canvas default and the old daemon default)', () => {
    expect(settings.port).toBe(47781);
  });
  test('the data folder comes from HOME / ORACLE_DATA_DIR, which the test setup points at a temp folder', () => {
        expect(settings.dbPath).toBe(path.join(process.env.HOME!, '.arra-oracle-v2', 'oracle.db'));
    expect(settings.dbPath.startsWith(os.tmpdir())).toBe(true);
    expect(loadSettings({ ORACLE_DATA_DIR: process.env.ORACLE_DATA_DIR }).dbPath).toBe(path.join(process.env.ORACLE_DATA_DIR!, 'oracle.db'));
  });
});

describe('claim', () => {
  test('only the boolean true turns it on', () => {
    expect(loadSettings({}, manifest({ claim: true })).claim).toBe(true);
    expect(loadSettings({}, manifest({ claim: false })).claim).toBe(false);
    expect(loadSettings({}, manifest({})).claim).toBe(false);
  });
  test('"true", 1 and "yes" are refused, not read as on', () => {
    for (const claim of ['true', 1, 'yes', null]) expect(() => loadSettings({}, manifest({ claim }))).toThrow('config.claim must be true or false');
  });
  test('no environment variable turns it on', () => {
    expect(loadSettings({ ARRA_INDEXER_CLAIM: '1', INDEXER_CLAIM: 'true', CLAIM: 'true' }, manifest({})).claim).toBe(false);
  });
});

describe('port', () => {
  test('arra\'s loader port wins, then INDEXER_PORT, then PORT, then config, then 47781', () => {
    expect(resolvePort({ ARRA_PLUGIN_PORT: '5001', INDEXER_PORT: '5002', PORT: '5003' }, 5004)).toBe(5001);
    expect(resolvePort({ INDEXER_PORT: '5002', PORT: '5003' }, 5004)).toBe(5002);
    expect(resolvePort({ PORT: '5003' }, 5004)).toBe(5003);
    expect(resolvePort({}, 5004)).toBe(5004);
    expect(resolvePort({}, undefined)).toBe(47781);
  });
  test('0 is allowed (a free port); junk is refused', () => {
    expect(resolvePort({ ARRA_PLUGIN_PORT: '0' }, undefined)).toBe(0);
    expect(() => resolvePort({ INDEXER_PORT: 'abc' }, undefined)).toThrow('port must be');
    expect(() => resolvePort({}, 70000)).toThrow('config.port');
  });
});

describe('the rest', () => {
  test('host, db path, repo root, poll, prune and models are read and checked', () => {
    const s = loadSettings({ INDEXER_HOST: '127.0.0.2', ARRA_CORE_SRC: '/x/src' }, manifest({ dbPath: '/tmp/a.db', repoRoot: '/tmp/r', pollIntervalMs: 50, pruneKeepDays: 3, models: { m: { collection: 'c' } } }));
    expect(s).toMatchObject({ host: '127.0.0.2', dbPath: '/tmp/a.db', repoRoot: '/tmp/r', pollIntervalMs: 50, pruneKeepDays: 3, models: { m: { collection: 'c' } }, coreSrc: '/x/src' });
    expect(() => loadSettings({}, manifest({ pollIntervalMs: 1 }))).toThrow('config.pollIntervalMs');
    expect(() => loadSettings({}, manifest({ pruneKeepDays: 0 }))).toThrow('config.pruneKeepDays');
    expect(() => loadSettings({}, manifest({ models: { m: {} } }))).toThrow('config.models.m.collection');
    expect(() => loadSettings({}, manifest({ models: {} }))).toThrow('config.models');
  });
  test('ORACLE_DB_PATH and ORACLE_DATA_DIR name the database, as in core', () => {
    expect(loadSettings({ ORACLE_DB_PATH: '/tmp/x.db' }, manifest({})).dbPath).toBe('/tmp/x.db');
    expect(loadSettings({ ORACLE_DATA_DIR: '/tmp/dd' }, manifest({})).dbPath).toBe('/tmp/dd/oracle.db');
  });
});
