const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8'));

test('the manifest asks for nativeMessaging and no loopback host permission', () => {
  assert.ok(manifest.permissions.includes('nativeMessaging'), 'nativeMessaging is required to reach the host');
  assert.ok(
    manifest.host_permissions.every((pattern) => !pattern.includes('127.0.0.1') && !pattern.startsWith('http://')),
    'the extension must not request access to a local HTTP server',
  );
});

test('the manifest asks for downloads and the release host to fetch the daemon from the site', () => {
  assert.ok(manifest.permissions.includes('downloads'), 'downloads is required to save the daemon file');
  assert.ok(manifest.host_permissions.includes('https://shellbridge.dpax.fr/*'), 'the release list is fetched from the site');
});

test('the manifest keeps the permissions the content scripts and popup use', () => {
  for (const permission of ['activeTab', 'scripting', 'storage', 'tabs']) {
    assert.ok(manifest.permissions.includes(permission), `missing ${permission}`);
  }
});
