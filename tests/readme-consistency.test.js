'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BOT_NAMES } = require('../src/config');

const ROOT = path.resolve(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

test('README describes the five-bot roster it actually configures', () => {
  assert.equal(BOT_NAMES.length, 5, 'the runtime roster is frozen at five');
  assert.match(README.slice(0, 900), /^# Chickenbots V6\.2\n\n\*\*Current release: V6\.2 — event-loop responsiveness bug-fix release\.\*\*\n\nFive autonomous Minecraft bots/m);
  assert.doesNotMatch(README.slice(0, 900), /Ten autonomous Minecraft bots/);

  const roster = README.match(/roster \(fixed\):([\s\S]*?)\nserver:/);
  assert.ok(roster, 'README must publish the fixed roster');
  const names = roster[1].match(/[01_]{8}/g) || [];
  assert.deepEqual(names.sort(), BOT_NAMES.slice().sort(), 'README roster must equal src/config BOT_NAMES');

  assert.match(README, /The five usernames are frozen in `src\/config\.js`/);
  assert.match(README, /password for\nthe five accounts/);
  assert.doesNotMatch(README, /the ten accounts/);
});

test('the example credential file contains exactly the configured accounts', () => {
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, '.mc-auth.example.json'), 'utf8'));
  const keys = Object.keys(example).filter((key) => key !== '_comment').sort();
  assert.deepEqual(keys, BOT_NAMES.slice().sort());
});
