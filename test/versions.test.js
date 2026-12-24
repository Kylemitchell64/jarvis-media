'use strict';

// versions.json: the versions the install scripts pin. A bad or missing hash
// would let a download through unchecked, so the shape is checked here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const versions = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'versions.json'), 'utf8'));
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
// The four GitHub tools that server-tools\install-*.ps1 install from their releases.
const RELEASE_TOOLS = ['jackett', 'flaresolverr', 'wgcf', 'sing-box'];
// The asset name of these carries the version number (wgcf_2.3.1_..., sing-box-1.14.9-...).
const VERSIONED_ASSET = ['wgcf', 'sing-box'];

test('versions.json: every entry has a version and a 64-digit lowercase sha256', () => {
  for (const [name, pin] of Object.entries(versions)) {
    // golink is pinned by its source commit (built by CI), not by a release.
    if (name === 'golink') continue;
    assert.ok(typeof pin.version === 'string' && pin.version.length > 0, `${name}.version`);
    assert.match(pin.sha256, SHA256, `${name}.sha256`);
  }
});

test('versions.json: golink is pinned to a full commit id', () => {
  assert.match(versions.golink.commit, COMMIT);
});

test('versions.json: each GitHub release pin names its repo and asset', () => {
  for (const name of RELEASE_TOOLS) {
    const pin = versions[name];
    assert.ok(pin, `${name} is pinned`);
    assert.match(pin.repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, `${name}.repo`);
    assert.match(pin.version, /^v\d+\.\d+\.\d+$/, `${name}.version is a release tag`);
    assert.ok(pin.asset && !pin.asset.includes('/') && !pin.asset.includes('\\'), `${name}.asset is a file name`);
  }
});

test('versions.json: a versioned asset name matches its pinned version', () => {
  for (const name of VERSIONED_ASSET) {
    const pin = versions[name];
    assert.ok(pin.asset.includes(pin.version.slice(1)), `${name}: ${pin.asset} is not ${pin.version}`);
  }
});
