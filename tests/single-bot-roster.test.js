'use strict';

/**
 * The shipped configuration runs exactly one bot. The fleet machinery is still
 * exercised by the rest of the suite through an explicit roster
 * (`tests/support/fleet.js`), so this file guards the production default:
 * a plain `createRuntime()` must build one bot, expose one bot on every
 * dashboard surface, and still refuse accounts outside the roster.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { config, BOT_NAMES } = require('../src/config');
const { createRuntime } = require('../src/runtime');
const { RealBot } = require('../src/bot/realBot');
const { createDashboard } = require('../src/dashboard/server');

function request(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    }).on('error', reject);
  });
}

test('the shipped roster is exactly one frozen account', () => {
  assert.deepEqual(BOT_NAMES, ['Bobthechicken']);
  assert.deepEqual(config.team.names, ['Bobthechicken']);
  assert.ok(Object.isFrozen(BOT_NAMES));
  assert.equal(config.server.host, 'chungismp.swiftservers.org');
  assert.equal(config.server.port, 25565);
});

test('a default runtime connects one bot and reports one bot everywhere', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  const dash = createDashboard(runtime.services, { port: 0, host: '127.0.0.1' });
  try {
    assert.deepEqual([...runtime.roster], ['Bobthechicken']);
    assert.equal(runtime.bots.size, 1);
    assert.deepEqual([...runtime.bots.keys()], ['Bobthechicken']);

    const state = runtime.state();
    assert.equal(state.bots.length, 1);

    const { port } = await dash.start();
    const api = await request(port, '/api/state');
    assert.equal(api.status, 200);
    assert.deepEqual(api.body.state.bots.map((bot) => bot.name), ['Bobthechicken']);
    assert.deepEqual(api.body.state.diagnostics.config.roster, ['Bobthechicken']);
    assert.equal(api.body.state.overview.total, 1);

    // Fleet fan-out still works; it simply has one member.
    const all = await runtime.commands.execute('bot all status', { source: 'internal' });
    assert.equal(all.result.ok, true);
    assert.equal(all.result.count, 1);
    assert.deepEqual(all.result.bots.map((row) => (typeof row === 'string' ? row : row.name || row.bot)), ['Bobthechicken']);
  } finally {
    await dash.stop();
    await runtime.shutdown('test');
  }
});

test('the bot guard still refuses an account outside the configured roster', () => {
  assert.throws(() => new RealBot({ name: '10101000', createBot: () => ({}) }), /outside the fixed team roster/);
  // An explicit roster is the only way to construct another account, which is
  // how a fleet deployment (or the test suite) opts in.
  const bot = new RealBot({ name: '10101000', roster: ['10101000'], createBot: () => ({}) });
  assert.equal(bot.name, '10101000');
});
