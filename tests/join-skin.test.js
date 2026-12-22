'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RealBot } = require('../src/bot/realBot');
const { config } = require('../src/config');

function skinBot() {
  const lines = [];
  const real = new RealBot({
    name: 'Bobthechicken', createBot: () => null,
    authEnabled: false, loginPassword: '', registerPassword: ''
  });
  real.bot = { chat: (line) => lines.push(String(line)), entity: {} };
  real.connected = true;
  real.spawned = true;
  real.authenticated = true;
  return { real, lines };
}

// The join skin is OPT-IN: the shipped default sends nothing at all.
async function withSkin(enabled, fn) {
  const previous = { on: config.server.skinOnJoin, command: config.server.skinCommand, delay: config.server.skinDelayMs };
  config.server.skinOnJoin = enabled.on;
  if (enabled.command !== undefined) config.server.skinCommand = enabled.command;
  if (enabled.delay !== undefined) config.server.skinDelayMs = enabled.delay;
  // Await the body: restoring the config before an async test body runs would
  // test the default (off) instead of the opted-in behaviour.
  try { return await fn(); } finally {
    config.server.skinOnJoin = previous.on;
    config.server.skinCommand = previous.command;
    config.server.skinDelayMs = previous.delay;
  }
}

test('the join skin is off by default and sends nothing', async () => {
  assert.equal(config.server.skinOnJoin, false, 'the server already skins the bot');
  const { real, lines } = skinBot();
  const result = await real._sendJoinSkin();
  assert.equal(result.ok, true);
  assert.equal(result.skipped, 'disabled');
  assert.deepEqual(lines, [], 'no /skin is typed on a default install');
  const scheduled = real._scheduleJoinSkin();
  assert.equal(scheduled.skipped, 'disabled');
  assert.equal(real._joinSkinTimer, null);
  assert.equal(real.summary().joinSkin.enabled, false);
});

test('an opted-in join skin is applied once after the session is ready', async () => withSkin({ on: true }, async () => {
  assert.equal(config.server.skinCommand, '/skin uH3WR2v0ti0uTHJ');
  const { real, lines } = skinBot();
  const first = await real._sendJoinSkin();
  assert.equal(first.ok, true);
  assert.equal(first.command, '/skin uH3WR2v0ti0uTHJ');
  assert.deepEqual(lines, ['/skin uH3WR2v0ti0uTHJ']);
  const second = await real._sendJoinSkin();
  assert.equal(second.already, true);
  assert.deepEqual(lines, ['/skin uH3WR2v0ti0uTHJ'], 'a reconnect must not spam the command');

  const summary = real.summary().joinSkin;
  assert.equal(summary.enabled, true);
  assert.equal(summary.sent, true);
  assert.equal(summary.command, '/skin uH3WR2v0ti0uTHJ');
  assert.ok(summary.at > 0);
}));

test('a not-ready session never sends the cosmetic join command', async () => withSkin({ on: true }, async () => {
  const { real, lines } = skinBot();
  real.bot = null;
  const result = await real._sendJoinSkin();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NOT_READY');
  assert.deepEqual(lines, []);
}));

test('join skin scheduling is non-blocking and exposes its delay', () => withSkin({ on: true, delay: 1500 }, () => {
  const { real } = skinBot();
  const scheduled = real._scheduleJoinSkin();
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.scheduled, true);
  assert.equal(scheduled.delayMs, 1500);
  assert.ok(real._joinSkinTimer, 'a timer should hold the delayed send');
  clearTimeout(real._joinSkinTimer);
  real._joinSkinTimer = null;
}));
