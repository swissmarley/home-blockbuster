import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const config = fileURLToPath(new URL('../electron-builder.config.cjs', import.meta.url));

// The config reads the environment when it is loaded, so each case loads it in a fresh process.
function macConfig(env) {
  const result = spawnSync(process.execPath, ['-e', `process.stdout.write(JSON.stringify(require(${JSON.stringify(config)}).mac))`], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('does not notarize without credentials', () => {
  assert.equal(macConfig({}).notarize, false);
  assert.equal(macConfig({ APPLE_API_KEY: '/key.p8' }).notarize, false, 'an API key needs its key id and issuer');
  assert.equal(macConfig({ APPLE_ID: 'me@example.com' }).notarize, false, 'an Apple ID needs its password and team');
});

test('notarizes with an App Store Connect API key, an Apple ID or a keychain profile', () => {
  assert.equal(macConfig({ APPLE_API_KEY: '/key.p8', APPLE_API_KEY_ID: 'K', APPLE_API_ISSUER: 'I' }).notarize, true);
  assert.equal(macConfig({ APPLE_ID: 'a', APPLE_APP_SPECIFIC_PASSWORD: 'b', APPLE_TEAM_ID: 'c' }).notarize, true);
  assert.equal(macConfig({ APPLE_KEYCHAIN_PROFILE: 'swissmarley-notary' }).notarize, true);
});

test('always signs with the hardened runtime and the entitlements', () => {
  const mac = macConfig({});
  assert.equal(mac.hardenedRuntime, true);
  assert.equal(mac.entitlements, 'build/entitlements.mac.plist');
  assert.equal(mac.entitlementsInherit, 'build/entitlements.mac.plist');
});
