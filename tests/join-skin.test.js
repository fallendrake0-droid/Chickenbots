'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RealBot } = require('../src/bot/realBot');
const { config, validateConfig } = require('../src/config');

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
  assert.equal(result.skipped, 'retired');
  assert.deepEqual(lines, [], 'no /skin is typed on a default install');
  const scheduled = real._scheduleJoinSkin();
  assert.equal(scheduled.skipped, 'retired');
  assert.equal(real._joinSkinTimer, null);
  assert.equal(real.summary().joinSkin.enabled, false);
});

test('a stale MC_SKIN_ON_JOIN cannot make the bot type /skin', () => {
  const previous = process.env.MC_SKIN_ON_JOIN;
  process.env.MC_SKIN_ON_JOIN = 'true';
  try {
    // The env var is reported, never obeyed: the server already skins the bot.
    assert.equal(config.server.skinOnJoin, false);
    const result = validateConfig(config, { simulate: true });
    assert.ok(
      result.warnings.some((w) => w.includes('skinOnJoin') && w.includes('ignored')),
      `expected an "ignored" warning, got ${JSON.stringify(result.warnings)}`
    );
    const { real, lines } = skinBot();
    assert.equal(real._scheduleJoinSkin().skipped, 'retired');
    assert.deepEqual(lines, [], 'an old .env must not type /skin on join');
  } finally {
    if (previous === undefined) delete process.env.MC_SKIN_ON_JOIN;
    else process.env.MC_SKIN_ON_JOIN = previous;
  }
});

test('the retired join skin never schedules a timer', () => withSkin({ on: true, delay: 1500 }, () => {
  const { real, lines } = skinBot();
  const scheduled = real._scheduleJoinSkin();
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.scheduled, undefined);
  assert.equal(scheduled.skipped, 'retired');
  assert.equal(real._joinSkinTimer, null, 'no delayed send is queued');
  assert.deepEqual(lines, []);
}));
