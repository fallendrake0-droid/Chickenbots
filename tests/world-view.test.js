'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { worldSnapshot, dashboardConstants } = require('../src/dashboard/worldView');
const { dashboardBindProblem } = require('../src/dashboard/server');

function fixture() {
  const world = new MockWorld({ seed: 'viewer-test' });
  const bot = new MockBot({ name: '________', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const other = new MockBot({ name: '10101000', world, position: { x: 4, y: world.surfaceY(4, 0) + 1, z: 0 }, inventory: {} });
  world.addMob('zombie', { x: 3, y: world.surfaceY(3, 0) + 1, z: 2 });
  const assignment = { taskId: 'task-1', type: 'MINE_ORE', label: 'iron' };
  const services = {
    mode: 'simulation',
    bots: new Map([[bot.name, bot], [other.name, other]]),
    coordinator: { getAssignment: (name) => (name === bot.name ? assignment : null) },
    runtime: { simulate: true }
  };
  return { services, bot, world };
}

test('world snapshot is bounded, real and includes terrain, palette and entities', async () => {
  const { services, bot } = fixture();
  const snap = await worldSnapshot(services, { bot: bot.name, radius: 8, height: 24 });
  assert.equal(snap.ok, true);
  assert.equal(snap.bot, '________');
  assert.equal(snap.radius, 8);
  assert.ok(snap.columns.length > 20, `expected columns, got ${snap.columns.length}`);
  assert.ok(snap.columns.length <= 17 * 17);
  assert.ok(snap.palette.length > 0);
  assert.equal(snap.palette.length, new Set(snap.palette.map((entry) => entry.name)).size);
  for (const column of snap.columns.slice(0, 50)) {
    assert.equal(column.length, 5);
    assert.ok(Number.isFinite(column[2]));
    assert.ok(column[3] >= 0 && column[3] <= 0xffffff);
    assert.ok(snap.palette.some((entry) => entry.index === column[4]));
  }
  assert.ok(snap.chunks.length >= 1);
  assert.equal(snap.bots.length, 2);
  assert.equal(snap.bots.find((entry) => entry.name === '________').task.type, 'MINE_ORE');
  assert.equal(snap.entities.length, 1);
  assert.equal(snap.entities[0].name, 'zombie');
  assert.ok(snap.bounds.minY <= snap.baseY);
  assert.equal(snap.center.x, 0);
});

test('viewer radius and height are clamped before scanning', async () => {
  const { services } = fixture();
  const snap = await worldSnapshot(services, { bot: '________', radius: 9999, height: 9999 });
  assert.equal(snap.radius, 32);
  assert.equal(snap.requestedHeight, 64);
  assert.ok(snap.height < 64, 'large horizontal views reduce vertical samples to stay within the block-read budget');
});

test('repeat requests are served from a short-lived cache', async () => {
  const { services } = fixture();
  const first = await worldSnapshot(services, { bot: '________', radius: 12 });
  const second = await worldSnapshot(services, { bot: '________', radius: 12 });
  assert.equal(first.cached, false);
  assert.equal(second.cached, true);
  assert.deepEqual(second.columns, first.columns);
});

test('unloaded chunks produce no invented surface columns', async () => {
  const services = {
    mode: 'live',
    bots: new Map([['________', {
      name: '________',
      ready: true, connected: true, spawned: true,
      position: { x: 0, y: 64, z: 0 },
      getBlock: () => ({ name: 'unloaded' })
    }]])
  };
  const snap = await worldSnapshot(services, { bot: '________', radius: 4, height: 8 });
  assert.equal(snap.ok, true);
  assert.equal(snap.columns.length, 0);
  assert.equal(snap.palette.length, 0);
  assert.equal(snap.counts.columns, 0);
});

test('missing or unknown bots return an honest error instead of silently showing a different bot', async () => {
  const { services } = fixture();
  const unknown = await worldSnapshot(services, { bot: 'nobody' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'BOT_NOT_FOUND');
  const empty = await worldSnapshot({ mode: 'live', bots: new Map() }, {});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'NO_BOT');
});

test('malformed entity and teammate coordinates are skipped, not crashed on', async () => {
  const { services, bot } = fixture();
  const other = services.bots.get('10101000');
  other.position = { x: 4, y: null, z: 0 };
  bot.entitiesNear = () => ([
    { id: 1, name: 'bad', position: { x: 0, y: null, z: 0 } },
    { id: 2, name: 'good', position: { x: 1, y: 2, z: 3 }, health: 20 }
  ]);
  const snap = await worldSnapshot(services, { bot: bot.name, radius: 8, height: 24 });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.entities.map((entry) => entry.name), ['good']);
  assert.deepEqual(snap.bots.map((entry) => entry.name), ['________']);
});

test('control plane bind guard refuses an unauthenticated public bind unless explicitly opted in', () => {
  assert.equal(dashboardBindProblem({ host: '127.0.0.1', token: '' }), null);
  assert.equal(dashboardBindProblem({ host: 'localhost', token: '' }), null);
  assert.equal(dashboardBindProblem({ host: '0.0.0.0', token: 'a'.repeat(24) }), null);
  assert.equal(dashboardBindProblem({ host: '0.0.0.0', token: '', allowInsecure: true }), null);
  assert.match(dashboardBindProblem({ host: '0.0.0.0', token: '', allowInsecure: false }), /refusing to expose/);
});

test('live surface scans use the name-only path instead of building block objects', async () => {
  let getBlockCalls = 0;
  let nameCalls = 0;
  const services = {
    mode: 'live',
    bots: new Map([['________', {
      name: '________',
      ready: true, connected: true, spawned: true,
      position: { x: 0, y: 70, z: 0 },
      getBlock() { getBlockCalls += 1; return { name: 'grass_block' }; },
      world: {
        blockNameAt(x, y, z) {
          nameCalls += 1;
          return y <= 68 ? 'grass_block' : null;
        }
      }
    }]])
  };
  const snap = await worldSnapshot(services, { bot: '________', radius: 8, height: 8 });
  assert.equal(snap.ok, true);
  assert.ok(snap.columns.length > 0, 'the name-only scan must still produce terrain');
  assert.ok(nameCalls > 0);
  assert.equal(getBlockCalls, 0, 'the viewer must not build a block object per position');
});

test('large live views stay inside a strict block-read budget', async () => {
  let reads = 0;
  const bot = { name: '________', ready: true, connected: true, spawned: true, position: { x: 0, y: 64, z: 0 }, world: { blockNameAt() { reads++; return null; } } };
  const services = { mode: 'live', bots: new Map([[bot.name, bot]]) };
  const snap = await worldSnapshot(services, { bot: bot.name, radius: 32, height: 64 });
  assert.equal(snap.ok, true);
  assert.ok(snap.height < 64);
  assert.ok(snap.scan.blockLookups <= dashboardConstants.MAX_BLOCK_LOOKUPS);
  assert.equal(reads, snap.scan.blockLookups);
  assert.equal(snap.scan.truncated, true);
});

test('a disconnected bot with a retained position is never rendered as live', async () => {
  const bot = { name: '________', ready: false, connected: false, spawned: false, position: { x: 0, y: 64, z: 0 }, world: { blockNameAt() { throw new Error('must not inspect a stale world'); } } };
  const snap = await worldSnapshot({ mode: 'live', bots: new Map([[bot.name, bot]]) }, { bot: bot.name });
  assert.equal(snap.ok, false);
  assert.equal(snap.code, 'BOT_OFFLINE');
});

test('world scans yield to the event loop and identical concurrent requests are coalesced', async () => {
  let reads = 0;
  const bot = { name: '________', ready: true, connected: true, spawned: true, position: { x: 0, y: 64, z: 0 }, world: { blockNameAt(x, y) { reads++; return y <= 63 ? 'stone' : null; } } };
  const services = { mode: 'live', bots: new Map([[bot.name, bot]]) };
  let interleaved = false;
  const scheduled = new Promise((resolve) => setImmediate(() => { interleaved = true; resolve(); }));
  const firstPromise = worldSnapshot(services, { bot: bot.name, radius: 20, height: 32 });
  const secondPromise = worldSnapshot(services, { bot: bot.name, radius: 20, height: 32 });
  const results = await Promise.all([firstPromise, secondPromise, scheduled]);
  assert.equal(interleaved, true);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, true);
  assert.equal(results[1].coalesced, true);
  assert.equal(reads, results[0].scan.blockLookups);
});
