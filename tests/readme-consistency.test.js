'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BOT_NAMES } = require('../src/config');
const { version } = require('../package.json');

const ROOT = path.resolve(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
// Derive the release line from the package instead of pinning one release note,
// so a version bump does not fail a roster test. The release wording itself is
// owned by version-consistency.test.js and the changelog.
const minor = version.split('.').slice(0, 2).join('.');
const VERSION_LINE = new RegExp(`^# Chickenbots V${minor.replace('.', '\\.')}\\n\\n\\*\\*Current release: V${minor.replace('.', '\\.')} — [^\\n]+\\*\\*\\n\\nOne autonomous Minecraft bot`, 'm');

test('README describes the single-bot roster it actually configures', () => {
  assert.equal(BOT_NAMES.length, 1, 'the runtime roster is a single account');
  assert.match(README.slice(0, 900), VERSION_LINE);
  assert.doesNotMatch(README.slice(0, 900), /Ten autonomous Minecraft bots/);
  assert.match(README.slice(0, 900), /One autonomous Minecraft bot that/);

  const roster = README.match(/roster \(fixed\):([\s\S]*?)\nserver:/);
  assert.ok(roster, 'README must publish the fixed roster');
  // Roster entries are plain account names (they are not required to be 8-bit strings).
  const names = roster[1].trim().split(/[\s,]+/).filter(Boolean);
  assert.deepEqual(names.sort(), BOT_NAMES.slice().sort(), 'README roster must equal src/config BOT_NAMES');

  assert.match(README, /The username is frozen in `src\/config\.js`/);
  assert.match(README, /password for\nthe configured account/);
  assert.doesNotMatch(README, /the ten accounts/);
});

test('the example credential file contains exactly the configured accounts', () => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, '.mc-auth.example.json'), 'utf8'));
  const keys = Object.keys(example).filter((key) => key !== '_comment').sort();
  assert.deepEqual(keys, BOT_NAMES.slice().sort());
});
