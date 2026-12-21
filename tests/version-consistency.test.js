'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const lock = require('../package-lock.json');

function read(relative) {
  return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

test('package, lockfile, banner, README, changelog and release notes agree on 6.5.0', () => {
  assert.equal(pkg.version, '6.5.0');
  assert.equal(lock.version, '6.5.0');
  assert.equal(lock.packages[''].version, '6.5.0');
  const minor = pkg.version.split('.').slice(0, 2).join('.');
  // The release notes filename follows the minor version, so a bump only has
  // to add one file rather than edit a hardcoded name here.
  const notes = `V${minor.replace('.', '_')}_RELEASE_NOTES.md`;
  assert.match(read('README.md'), new RegExp(`^# Chickenbots V${minor.replace('.', '\\.')}\\n`));
  assert.match(read('README.md'), new RegExp(`Current release: V${minor.replace('.', '\\.')}`));
  assert.match(read('CHANGELOG.md'), new RegExp(`^## \\[${pkg.version.replace(/\./g, '\\.')}\\]`, 'm'));
  assert.match(read(notes), new RegExp(`\\*\\*Release ${pkg.version.replace(/\./g, '\\.')}\\.\\*\\*`));
  assert.match(read('src/index.js'), new RegExp(`Chickenbots V${minor.replace('.', '\\.')}`));
  assert.match(read('src/cli.js'), new RegExp(`Chickenbots V${minor.replace('.', '\\.')} CLI`));
  assert.match(read('src/branding.js'), new RegExp(`v${minor.replace('.', '\\.')}`));
  assert.match(read('package.json'), new RegExp(`"description": "Chickenbots V${minor.replace('.', '\\.')} `));
});

test('the runtime build identity reports the package version', () => {
  const { buildInfo } = require('../src/dashboard/buildInfo');
  const build = buildInfo();
  assert.equal(build.appVersion, pkg.version);
  assert.match(build.buildId, new RegExp(`^${pkg.version.replace(/\./g, '\\.')}\\+`));
});
