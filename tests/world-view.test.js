'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { worldSnapshot, worldPulse, classifyEntity, dimensionInfo } = require('../src/dashboard/worldView');
const { createDashboard, dashboardBindProblem } = require('../src/dashboard/server');

function fixture() {
  const world = new MockWorld({ seed: 'viewer-test' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const other = new MockBot({ name: '10101000', world, position: { x: 4, y: world.surfaceY(4, 0) + 1, z: 0 }, inventory: {} });
  world.addMob('zombie', { x: 3, y: world.surfaceY(3, 0) + 1, z: 2 });
  const assignment = { taskId: 'task-1', type: 'MINE_ORE', label: 'iron' };
  const services = {
    mode: 'simulation',
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    bots: new Map([[bot.name, bot], [other.name, other]]),
    coordinator: { getAssignment: (name) => (name === bot.name ? assignment : null) },
    runtime: { simulate: true }
  };
  return { services, bot, other, world };
}

function fakeBot(name, overrides = {}) {
  return {
    name,
    ready: true,
    connected: true,
    spawned: true,
    position: { x: 0, y: 70, z: 0 },
    health: 20,
    food: 20,
    dimension: 'overworld',
    worldRevision: 1,
    world: { blockNameAt: () => 'stone' },
    time: { timeOfDay: 1000, day: 2 },
    entitiesNear: () => [],
    ...overrides
  };
}

function chunkState(loaded) {
  return (x, z) => ({ x: Math.floor(x / 16), z: Math.floor(z / 16), loaded, source: loaded ? 'column' : 'unload', dimension: 'overworld' });
}

function httpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('surface snapshot is bounded, real and includes terrain, palette, chunks and entities', async () => {
  const { services, bot } = fixture();
  const snap = await worldSnapshot(services, { bot: bot.name, radius: 8, height: 24 });
  assert.equal(snap.ok, true);
  assert.equal(snap.bot, 'Bobthechicken');
  assert.equal(snap.radius, 8);
  assert.equal(snap.mode, 'surface');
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
  assert.equal(snap.bots.find((entry) => entry.name === 'Bobthechicken').task.type, 'MINE_ORE');
  assert.equal(snap.entities.length, 1);
  assert.equal(snap.entities[0].category, 'HOSTILE');
  assert.ok(snap.bounds.minY <= snap.baseY);
  assert.equal(snap.center.x, 0);
  assert.ok(snap.scan.blockLookups > 0);
  assert.equal(snap.scan.maxBlockLookups, 300000);
  assert.ok(snap.freshness);
  assert.equal(snap.freshness.state, 'SIMULATION');
});

test('viewer radius, height and voxel mode are clamped before scanning', async () => {
  const { services } = fixture();
  const surface = await worldSnapshot(services, { bot: 'Bobthechicken', radius: 9999, height: 9999 });
  assert.equal(surface.radius, 32);
  assert.equal(surface.height, 64);
  const voxel = await worldSnapshot(services, { bot: 'Bobthechicken', radius: 9999, height: 9999, mode: 'voxel' });
  assert.equal(voxel.radius, 20);
  assert.equal(voxel.height, 32);
  assert.equal(voxel.mode, 'voxel');
  const bad = await worldSnapshot(services, { bot: 'Bobthechicken', mode: 'not-a-mode' });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'BAD_MODE');
});

test('the snapshot cache is short-lived and reports itself as cached, not fresh live data', async () => {
  const { services } = fixture();
  const first = await worldSnapshot(services, { bot: 'Bobthechicken', radius: 12 });
  const second = await worldSnapshot(services, { bot: 'Bobthechicken', radius: 12 });
  assert.equal(first.scan.cached, false);
  assert.equal(second.scan.cached, true);
  assert.equal(second.freshness.cached, true);
  assert.deepEqual(second.columns, first.columns);
  assert.equal(second.terrainRevision, first.terrainRevision);
});

test('a requested unknown or offline bot is refused instead of silently substituted', async () => {
  const { services } = fixture();
  const unknown = await worldSnapshot(services, { bot: 'nobody' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'BOT_NOT_FOUND');
  assert.equal(unknown.columns, undefined);

  const offline = fakeBot('offline', { connected: false, spawned: false });
  const offlineServices = { mode: 'live', bots: new Map([['offline', offline]]), logger: { warn() {} } };
  const refused = await worldSnapshot(offlineServices, { bot: 'offline' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'BOT_OFFLINE');

  const empty = await worldSnapshot({ mode: 'live', bots: new Map() }, {});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'NO_BOT');
});

test('a bot that disconnects during a yielding scan is reported offline, not live', async () => {
  let reads = 0;
  const bot = fakeBot('flapping', {
    world: {
      blockNameAt: () => {
        reads += 1;
        if (reads > 20) bot.connected = false;
        return 'stone';
      }
    }
  });
  const services = { mode: 'live', bots: new Map([['flapping', bot]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'flapping', radius: 8, height: 24 });
  assert.ok(reads > 20, 'the scan must have started before the disconnect');
  assert.equal(snap.ok, false);
  assert.equal(snap.code, 'BOT_OFFLINE');
  assert.equal(snap.columns, undefined);
});

test('a dead-but-present bot is dead, not offline and not replaced', async () => {
  const dead = fakeBot('dead', { health: 0, world: { blockNameAt: () => 'air' } });
  const alive = fakeBot('alive', { position: { x: 100, y: 70, z: 100 } });
  const services = { mode: 'live', bots: new Map([['dead', dead], ['alive', alive]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'dead', radius: 4, height: 8 });
  assert.equal(snap.ok, true, 'a dead bot still has a loaded world and a position');
  assert.equal(snap.bot, 'dead');
  const row = snap.bots.find((entry) => entry.name === 'dead');
  assert.equal(row.online, true);
  assert.equal(row.dead, true);
  assert.equal(row.gameplayReady, false);
  assert.equal(row.status, 'DEAD');
});

test('unloaded chunks produce no invented surface and are reported explicitly', async () => {
  const bot = fakeBot('unloaded', { chunkStateAt: chunkState(false), world: { blockNameAt: () => { throw new Error('must not read an unloaded chunk'); } } });
  const services = { mode: 'live', bots: new Map([['unloaded', bot]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'unloaded', radius: 4, height: 8 });
  assert.equal(snap.ok, true);
  assert.equal(snap.columns.length, 0);
  assert.equal(snap.palette.length, 0);
  assert.equal(snap.counts.columns, 0);
  assert.equal(snap.coverage.unloadedColumns, 81);
  assert.ok(snap.warnings.some((warning) => /unloaded chunks/.test(warning)));
  assert.ok(snap.chunks.every((chunk) => chunk.loaded === false));
});

test('a null block in a loaded chunk is unknown, never air and never a surface', async () => {
  const bot = fakeBot('nulls', { world: { blockNameAt: () => null } });
  const services = { mode: 'live', bots: new Map([['nulls', bot]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'nulls', radius: 4, height: 8 });
  assert.equal(snap.ok, true);
  assert.equal(snap.columns.length, 0);
  assert.equal(snap.palette.length, 0);
  assert.ok(snap.coverage.unknownColumns > 0);
  assert.ok(snap.warnings.some((warning) => /no readable loaded block data/.test(warning)));
});

test('concurrent identical requests share one scan and both report coalescing', async () => {
  const { services } = fixture();
  const [a, b] = await Promise.all([
    worldSnapshot(services, { bot: 'Bobthechicken', radius: 10 }),
    worldSnapshot(services, { bot: 'Bobthechicken', radius: 10 })
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.scan.coalesced, false);
  assert.equal(b.scan.coalesced, true);
  assert.equal(a.scan.blockLookups, b.scan.blockLookups);
  assert.deepEqual(a.columns, b.columns);
});

test('voxel mode returns only exposed faces and never blocks from unloaded chunks', async () => {
  const bot = fakeBot('voxel', {
    worldRevision: 3,
    chunkStateAt: (x, z) => {
      const cx = Math.floor(x / 16);
      return { x: cx, z: Math.floor(z / 16), loaded: !(cx === 0), source: cx === 0 ? 'unload' : 'column' };
    },
    world: { blockNameAt: (x, y, z) => (y <= 68 ? 'stone' : y === 69 ? 'water' : 'air') }
  });
  const services = { mode: 'live', bots: new Map([['voxel', bot]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'voxel', radius: 6, height: 12, mode: 'voxel' });
  assert.equal(snap.ok, true);
  assert.equal(snap.mode, 'voxel');
  assert.ok(snap.blocks.length > 0);
  assert.ok(snap.blocks.length <= 18000);
  assert.ok(snap.blocks.every((block) => block.length === 5));
  assert.ok(snap.blocks.every((block) => Number.isInteger(block[4]) && block[4] >= 0 && block[4] <= 63));
  assert.ok(snap.blocks.every((block) => block[0] < 0), 'the unloaded positive-x chunks must not contribute blocks');
  assert.ok(snap.scan.blocksVisited >= snap.blocks.length);
});

test('the block-read budget covers the largest legal scan instead of truncating it arbitrarily', async () => {
  const bot = fakeBot('empty', { world: { blockNameAt: () => null } });
  const services = { mode: 'live', bots: new Map([['empty', bot]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'empty', radius: 32, height: 64 });
  assert.equal(snap.ok, true);
  assert.equal(snap.scan.truncated, false);
  assert.equal(snap.scan.blockLookups, 65 * 65 * 64, 'the entire legal 65x65x64 window must be read');
  assert.equal(snap.scan.maxBlockLookups, 300000);
  assert.ok(snap.coverage.unknownColumns > 0);
});

test('malformed entity and teammate coordinates are skipped without crashing or inventing a row', async () => {
  const bot = fakeBot('a', {
    entitiesNear: () => ([
      { id: 1, name: 'bad', position: { x: 0, y: null, z: 0 } },
      { id: 2, name: 'good', position: { x: 1, y: 2, z: 3 }, health: 20 },
      { id: 3, name: 'far', position: { x: 9999, y: 70, z: 0 } }
    ])
  });
  const other = fakeBot('b', { position: { x: 4, y: null, z: 0 } });
  const services = { mode: 'live', bots: new Map([['a', bot], ['b', other]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'a', radius: 8, height: 24 });
  assert.equal(snap.ok, true);
  assert.deepEqual(snap.entities.map((entry) => entry.name), ['good']);
  assert.equal(snap.bots.find((entry) => entry.name === 'b').position, null);
  assert.equal(snap.bots.find((entry) => entry.name === 'b').status, 'LIVE');
});

test('entity classification separates hostile, passive and player entities', () => {
  assert.equal(classifyEntity({ type: 'zombie' }).category, 'HOSTILE');
  assert.equal(classifyEntity({ type: 'cow' }).category, 'PASSIVE');
  assert.equal(classifyEntity({ type: 'player', username: 'Alex' }).category, 'PLAYER');
  assert.equal(classifyEntity({ type: 'unknown_thing' }).category, 'OTHER');
  assert.equal(classifyEntity({ type: 'zombie', hostile: false }).hostile, true);
});

test('dimension bounds come from mineflayer when present and from dimension defaults otherwise', () => {
  const nether = dimensionInfo({ dimension: 'minecraft:the_nether' });
  assert.equal(nether.dimension, 'nether');
  assert.equal(nether.minY, 0);
  assert.equal(nether.maxY, 127);
  const end = dimensionInfo({ dimension: 'end' });
  assert.equal(end.dimension, 'end');
  assert.equal(end.maxY, 255);
  const live = dimensionInfo({ dimension: 'overworld', game: { minY: -64, maxY: 319, dimension: 'overworld' } });
  assert.equal(live.minY, -64);
  assert.equal(live.maxY, 319);
  assert.equal(live.source, 'mineflayer-game');
});

test('the world revision changes after a real block edit and invalidates the next scan', async () => {
  const { services, bot, world } = fixture();
  const first = await worldSnapshot(services, { bot: bot.name, radius: 6, height: 16 });
  const firstRevision = first.worldRevision;
  world.setBlock({ x: 0, y: world.surfaceY(0, 0), z: 0 }, 'air');
  const second = await worldSnapshot(services, { bot: bot.name, radius: 6, height: 16 });
  assert.ok(second.worldRevision > firstRevision);
  assert.notEqual(second.terrainRevision, first.terrainRevision);
  assert.equal(second.scan.cached, false);
});

test('a pre-aborted request stops before allocating terrain', async () => {
  const { services } = fixture();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    worldSnapshot(services, { bot: 'Bobthechicken', radius: 8, signal: controller.signal }),
    (err) => err.code === 'ABORTED'
  );
});

test('world pulse is stable while idle and changes when a bot moves or the world changes', () => {
  const bot = fakeBot('a');
  const services = { mode: 'live', bots: new Map([['a', bot]]) };
  const first = worldPulse(services);
  const second = worldPulse(services);
  assert.equal(first.revision, second.revision);
  bot.position = { x: 1, y: 70, z: 0 };
  assert.notEqual(worldPulse(services).revision, first.revision);
  bot.position = { x: 0, y: 70, z: 0 };
  bot.worldRevision = 2;
  const changed = worldPulse(services);
  assert.notEqual(changed.revision, first.revision);
  assert.equal(changed.bots[0].worldRevision, 2);
});

test('the bind guard still refuses an unauthenticated public bind', () => {
  assert.equal(dashboardBindProblem({ host: '127.0.0.1', token: '' }), null);
  assert.equal(dashboardBindProblem({ host: 'localhost', token: '' }), null);
  assert.equal(dashboardBindProblem({ host: '0.0.0.0', token: 'a'.repeat(24) }), null);
  assert.equal(dashboardBindProblem({ host: '0.0.0.0', token: '', allowInsecure: true }), null);
  assert.match(dashboardBindProblem({ host: '0.0.0.0', token: '', allowInsecure: false }), /refusing to expose/);
});

test('the HTTP world route is async, no-store, and keeps explicit error codes', async () => {
  const { services } = fixture();
  const dash = createDashboard(services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    const ok = await httpGet(started.port, '/api/world?bot=Bobthechicken&radius=6&height=16');
    assert.equal(ok.status, 200);
    assert.match(ok.headers['cache-control'], /no-store/);
    const payload = JSON.parse(ok.body);
    assert.equal(payload.ok, true);
    assert.equal(payload.bot, 'Bobthechicken');
    assert.ok(payload.columns.length > 0);

    const missing = await httpGet(started.port, '/api/world?bot=nobody');
    assert.equal(missing.status, 200);
    const missingPayload = JSON.parse(missing.body);
    assert.equal(missingPayload.ok, false);
    assert.equal(missingPayload.code, 'BOT_NOT_FOUND');

    const badMode = await httpGet(started.port, '/api/world?bot=Bobthechicken&mode=bad');
    assert.equal(badMode.status, 200);
    assert.equal(JSON.parse(badMode.body).code, 'BAD_MODE');

    const explicit = await httpGet(started.port, '/api/world?bot=Bobthechicken&x=2&y=70&z=3&radius=4&height=8');
    assert.equal(JSON.parse(explicit.body).center.source, 'explicit');
  } finally {
    await dash.stop();
  }
});


test('the SSE stream carries a bounded world delta with the same fleet revision', async () => {
  const { services } = fixture();
  const dash = createDashboard(services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    const port = started.port;
    const worldEvent = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
        let buffer = '';
        const timer = setTimeout(() => { req.destroy(); reject(new Error('no world event within 5s')); }, 5000);
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const match = buffer.match(/event: world\ndata: (\{[^\n]+\})/);
          if (match) {
            clearTimeout(timer);
            req.destroy();
            try { resolve(JSON.parse(match[1])); } catch (err) { reject(err); }
          }
        });
        res.on('error', () => { /* destroyed after the event */ });
      });
      req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
    });
    assert.match(worldEvent.revision, /^[0-9a-f]{8}$/);
    assert.equal(worldEvent.source, 'simulation');
    assert.equal(worldEvent.bots.length, 2);
    assert.ok(worldEvent.bots.every((bot) => Number.isFinite(bot.worldRevision)));
    const snapshot = await worldSnapshot(services, { bot: 'Bobthechicken', radius: 4, height: 8 });
    assert.equal(worldEvent.revision, snapshot.fleetRevision, 'the SSE hint and snapshot must agree on fleet identity');
  } finally {
    await dash.stop();
  }
});

test('one cancelled coalesced request does not cancel the snapshot its peer is waiting for', async () => {
  const { services } = fixture();
  const firstController = new AbortController();
  const first = worldSnapshot(services, { bot: 'Bobthechicken', radius: 10, signal: firstController.signal });
  const second = worldSnapshot(services, { bot: 'Bobthechicken', radius: 10 });
  firstController.abort();
  await assert.rejects(first, (err) => err && err.code === 'ABORTED');
  const survivor = await second;
  assert.equal(survivor.ok, true);
  assert.equal(survivor.scan.coalesced, true);
  assert.ok(survivor.columns.length > 20, 'the surviving request must receive the complete scan');
});

test('cancelling every waiter releases the scan slot for the next request', async () => {
  const { services } = fixture();
  for (let cycle = 0; cycle < 4; cycle++) {
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = worldSnapshot(services, { bot: 'Bobthechicken', radius: 10, signal: firstController.signal });
    const second = worldSnapshot(services, { bot: 'Bobthechicken', radius: 10, signal: secondController.signal });
    firstController.abort();
    secondController.abort();
    await assert.rejects(first, (err) => err && err.code === 'ABORTED');
    await assert.rejects(second, (err) => err && err.code === 'ABORTED');
    // Let the aborted scan observe its controller and release the slot.
    await new Promise((resolve) => setImmediate(resolve));
  }
  const fresh = await worldSnapshot(services, { bot: 'Bobthechicken', radius: 10 });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.scan.coalesced, false);
  assert.ok(fresh.columns.length > 20);
});
