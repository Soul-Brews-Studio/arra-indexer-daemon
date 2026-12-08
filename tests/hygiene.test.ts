// What must stay true of the repo itself: no addresses or tailnet names, no test path to the live database, files within 250 lines.
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dir, '..');
const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.name === 'node_modules' || e.name === '.git' ? [] : e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const text = files(ROOT).filter((f) => /\.(ts|json|md|toml)$/.test(f) && !f.endsWith('hygiene.test.ts'));

test('no IP addresses or tailnet names', () => {
  for (const f of text) expect([f, /\b100\.\d+\.\d+\.\d+\b|\b192\.168\.|ts\.net|netbird|wireguard/i.test(fs.readFileSync(f, 'utf8'))]).toEqual([f, false]);
});

test('no test opens the live data folder: only setup.ts (which moves it away) and the README may name it', () => {
  const allowed = ['setup.ts', 'README.md', 'bunfig.toml'];
  for (const f of text) if (!allowed.includes(path.basename(f))) expect([f, fs.readFileSync(f, 'utf8').includes('.arra-oracle-v2')]).toEqual([f, false]);
});

test('no source or test file is over 250 lines', () => {
  for (const f of text.filter((x) => x.endsWith('.ts'))) expect([path.relative(ROOT, f), fs.readFileSync(f, 'utf8').split('\n').length <= 251]).toEqual([path.relative(ROOT, f), true]);
});

test('the shipped plugin.json is safe by default, and runs in process', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  expect(plugin.name).toBe('indexer-daemon');
  expect(plugin.config.claim).toBe(false);
  expect(plugin.server).toBeUndefined();
});

test('no source file reaches into arra: no @/ import, no ARRA_CORE_SRC, no side process left', () => {
  for (const f of text.filter((x) => x.endsWith('.ts') && !x.includes(`${path.sep}tests${path.sep}`) && !x.includes(`${path.sep}scripts${path.sep}`) && !x.endsWith('plugin-sdk.d.ts'))) {
    expect([path.relative(ROOT, f), /from ['"]@\/|ARRA_CORE_SRC|Bun\.serve|bun:sqlite/.test(fs.readFileSync(f, 'utf8'))]).toEqual([path.relative(ROOT, f), false]);
  }
});

test('plugin-sdk.d.ts is the one the host of its pin generates (SDK 0.2.4)', () => {
  expect(fs.readFileSync(path.join(ROOT, 'plugin-sdk.d.ts'), 'utf8')).toContain("SDK_VERSION: '0.2.4'");
});
