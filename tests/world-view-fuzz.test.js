'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { worldSnapshot, worldPulse, colorFor, classifyEntity, normalizeDimension } = require('../src/dashboard/worldView');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { createDashboard } = require('../src/dashboard/server');

function randomOf(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function fakeBot(name, overrides = {}) {
  return {
    name, ready: true, connected: true, spawned: true,
    position: { x: 0, y: 70, z: 0 }, health: 20, food: 20,
    dimension: 'overworld', worldRevision: 1,
    world: { blockNameAt: () => 'stone' },
    entitiesNear: () => [],
    ...overrides
  };
}

test('malformed world query values never throw or escape the accepted bounds', async () => {
  const world = new MockWorld({ seed: 'fuzz' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const services = { mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true } };
  const junk = [undefined, null, '', ' ', 'abc', 'NaN', 'Infinity', '-Infinity', '-9999', '9999', '1e309', true, false, {}, [], '../', '\u0000', 0.5];
  for (let i = 0; i < 120; i++) {
    const query = {
      bot: Math.random() < 0.8 ? bot.name : randomOf(junk),
      radius: randomOf(junk), height: randomOf(junk),
      x: randomOf(junk), y: randomOf(junk), z: randomOf(junk),
      mode: randomOf(junk)
    };
    const snap = await worldSnapshot(services, query);
    assert.equal(typeof snap.ok, 'boolean');
    if (snap.ok) {
      assert.ok(snap.radius >= 4 && snap.radius <= 32);
      assert.ok(snap.height >= 8 && snap.height <= 64);
      assert.equal(snap.mode === 'voxel' ? snap.radius <= 20 : true, true);
      assert.equal(snap.mode === 'voxel' ? snap.height <= 32 : true, true);
      assert.ok(Array.isArray(snap.columns));
      assert.ok(Array.isArray(snap.blocks));
      assert.ok(Array.isArray(snap.palette));
      assert.ok(Number.isFinite(snap.center.x + snap.center.y + snap.center.z));
      assert.equal(snap.bot, bot.name, 'the selected bot must never be silently substituted');
    } else {
      assert.ok(['NO_BOT', 'BOT_NOT_FOUND', 'BOT_OFFLINE', 'BOT_NOT_READY', 'NO_POSITION', 'BAD_MODE', 'WORLD_BUSY', 'ABORTED'].includes(snap.code), `unexpected code ${snap.code}`);
    }
  }
});

test('malformed entity records are skipped or classified, never trusted blindly', async () => {
  const bot = fakeBot('a', {
    entitiesNear: () => Array.from({ length: 60 }, (_, index) => ({
      id: index,
      name: randomOf(['zombie', 'cow', 'player', 'weird', null, undefined, '<script>']),
      username: index % 3 === 0 ? 'Player' + index : null,
      type: randomOf(['mob', 'animal', 'player', null, undefined]),
      hostile: randomOf([true, false, undefined]),
      health: randomOf([20, 0, null, undefined, NaN, Infinity]),
      position: randomOf([
        { x: index % 5, y: 70, z: index % 7 },
        { x: null, y: 70, z: 0 },
        { x: NaN, y: 70, z: 0 },
        { x: 0, y: Infinity, z: 0 },
        null
      ])
    }))
  });
  const services = { mode: 'live', bots: new Map([['a', bot]]), logger: { warn() {} } };
  const snap = await worldSnapshot(services, { bot: 'a', radius: 8, height: 16 });
  assert.equal(snap.ok, true);
  assert.ok(snap.entities.length <= 120);
  for (const entity of snap.entities) {
    assert.ok(['PLAYER', 'HOSTILE', 'PASSIVE', 'OTHER'].includes(entity.category));
    assert.ok(entity.position.every((value) => Number.isFinite(value)));
    assert.ok(Number.isFinite(entity.distance));
    assert.equal(typeof entity.hostile, 'boolean');
  }
  for (const entry of snap.bots) {
    if (entry.position) assert.ok(entry.position.every((value) => Number.isFinite(value)));
  }
});

test('a hostile classification survives Getter abuse and unknown entity types', () => {
  const hostile = { type: 'mob', name: 'zombie', hostile: false };
  assert.equal(classifyEntity(hostile).hostile, true);
  assert.equal(classifyEntity({ type: 'mob', name: 'cow' }).category, 'PASSIVE');
  assert.equal(classifyEntity({ type: 'player', username: 'x' }).category, 'PLAYER');
  assert.equal(classifyEntity({ type: '???' }).category, 'OTHER');
  assert.equal(classifyEntity(null).category, 'OTHER');
  assert.equal(classifyEntity(Object.create(null)).category, 'OTHER');
});

test('block colours cover nether, end, water and lava, and unknown blocks use a neutral fallback', () => {
  assert.equal(colorFor('water'), 0x2f6fd0);
  assert.equal(colorFor('minecraft:lava'), 0xd9480f);
  assert.equal(colorFor('netherrack'), 0x6e2b2b);
  assert.equal(colorFor('end_stone'), 0xd9d8a8);
  assert.equal(colorFor('some_future_block'), 0x858585);
  assert.equal(colorFor('oak_leaves'), colorFor('oak_leaves'));
  assert.equal(normalizeDimension('minecraft:the_end'), 'end');
  assert.equal(normalizeDimension('minecraft:the_nether'), 'nether');
  assert.equal(normalizeDimension(undefined), 'overworld');
});

test('world pulse tolerates malformed bots and never creates NaN', () => {
  const services = {
    mode: 'live',
    bots: new Map([
      ['a', { name: 'a', position: { x: NaN, y: null, z: undefined }, health: NaN, food: Infinity, dimension: 'the_nether', worldRevision: NaN }],
      ['b', null],
      ['c', { position: { x: 1, y: 2, z: 3 } }]
    ])
  };
  const pulse = worldPulse(services);
  assert.match(pulse.revision, /^[0-9a-f]{8}$/);
  assert.equal(pulse.bots.length, 1);
  assert.deepEqual(pulse.bots[0].position, [null, null, null]);
  assert.equal(pulse.bots[0].dimension, 'nether');
});

test('adversarial HTTP world queries return parseable JSON rather than stack traces', async () => {
  const world = new MockWorld({ seed: 'fuzz-http' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const services = {
    mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true }, commands: null,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  };
  const dash = createDashboard(services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    const paths = [
      '/api/world?bot=Bobthechicken&radius=abc&height=-1&mode=__proto__',
      '/api/world?bot=Bobthechicken&radius=-999999&height=999999',
      '/api/world?bot=Bobthechicken&x=NaN&y=Infinity&z=1e309',
      '/api/world?bot%5B__proto__%5D=x',
      '/api/world?bot=Bobthechicken&mode=voxel&radius=999&height=999',
      '/api/world?bot=Bobthechicken&radius=%00&height=%00',
      '/api/world?bot=Bobthechicken&radius[]=1&height[]=2',
      '/api/world?bot=nobody'
    ];
    for (const path of paths) {
      const response = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: started.port, path }, (res) => {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
      });
      assert.ok([200, 400, 429, 503].includes(response.status), `${path} returned ${response.status}`);
      const payload = JSON.parse(response.body);
      assert.equal(typeof payload.ok, 'boolean');
      assert.doesNotMatch(response.body, /node_modules|at Object\.<anonymous>|<html/i);
      if (payload.ok) {
        assert.ok(payload.radius >= 4 && payload.radius <= 32);
        assert.ok(payload.height >= 8 && payload.height <= 64);
      }
    }
  } finally {
    await dash.stop();
  }
});


test('the world read path has its own bounded rate limit', async () => {
  const world = new MockWorld({ seed: 'rate-limit' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const services = {
    mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true }, commands: null,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  };
  const dash = createDashboard(services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    const port = started.port;
    let limited = null;
    for (let i = 0; i < 121; i++) {
      const response = await new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: '/api/world?bot=Bobthechicken&radius=4&height=8' }, (res) => {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }).on('error', reject);
      });
      if (response.status === 429) { limited = response; break; }
    }
    assert.ok(limited, 'the 121st world request in a minute must be rate limited');
    const payload = JSON.parse(limited.body);
    assert.equal(payload.code, 'WORLD_RATE_LIMITED');
    assert.equal(payload.ok, false);
  } finally {
    await dash.stop();
  }
});
