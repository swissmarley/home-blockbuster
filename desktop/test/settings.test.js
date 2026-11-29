import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULTS, SettingsStore, normalize } from '../src/settings.js';

test('fills in defaults for missing or broken input', () => {
  assert.deepEqual(normalize(undefined), { ...DEFAULTS });
  assert.deepEqual(normalize('nonsense'), { ...DEFAULTS });
  assert.equal(normalize({ port: 'abc' }).port, 8585);
});

test('rejects invalid values', () => {
  const s = normalize({ port: 70000, allowNetwork: 'yes', ffmpegMode: 'other', windowBounds: { x: 1, y: 1, width: 10, height: 10 } });
  assert.equal(s.port, 8585);
  assert.equal(s.allowNetwork, true);
  assert.equal(s.ffmpegMode, 'bundled');
  assert.equal(s.windowBounds, null);
});

test('a custom ffmpeg without a path falls back to the bundled one', () => {
  assert.equal(normalize({ ffmpegMode: 'custom', ffmpegPath: ' ' }).ffmpegMode, 'bundled');
  assert.equal(normalize({ ffmpegMode: 'custom', ffmpegPath: '/opt/ffmpeg' }).ffmpegMode, 'custom');
});

test('keeps valid values and trims paths', () => {
  const s = normalize({ port: 9000, allowNetwork: false, dataDir: '  /srv/hb  ', openAtLogin: true });
  assert.equal(s.port, 9000);
  assert.equal(s.allowNetwork, false);
  assert.equal(s.dataDir, '/srv/hb');
  assert.equal(s.openAtLogin, true);
});

test('the store reports changed keys and persists them', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hb-desktop-'));
  const file = path.join(dir, 'desktop.json');
  writeFileSync(file, JSON.stringify({ port: 9001 }));
  const store = new SettingsStore(file);
  assert.equal(store.get().port, 9001);
  assert.deepEqual(store.update({ port: 9001 }), []);
  assert.deepEqual(store.update({ port: 9002, allowNetwork: false }).sort(), ['allowNetwork', 'port']);
  await store.flush();
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).port, 9002);
  assert.equal(new SettingsStore(file).get().allowNetwork, false);
});

test('a corrupt settings file starts from the defaults', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hb-desktop-'));
  const file = path.join(dir, 'desktop.json');
  writeFileSync(file, '{not json');
  assert.deepEqual(new SettingsStore(file).get(), { ...DEFAULTS });
});
