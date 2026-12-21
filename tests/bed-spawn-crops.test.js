'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { BotActions } = require('../src/actions');
const { SleepController } = require('../src/actions/sleep');
const { FarmingController } = require('../src/actions/farming');
const { TaskBoard } = require('../src/team/taskBoard');
const { TeamMemory } = require('../src/team/teamMemory');
const { key } = require('../src/util/vec');
const { FLEET_NAMES } = require('./support/fleet');

function worldBot({ name = '00110000', inventory = {}, position = null } = {}) {
  const world = new MockWorld();
  const y = world.surfaceY(0, 0) + 1;
  const bot = new MockBot({ name, world, inventory, position: position || { x: 0, y, z: 0 } });
  return { world, bot, y };
}

test('a status scan with a 2ms budget still finds a bed through the world index', () => {
  const { bot } = worldBot({ position: { x: 5, y: 65, z: 0 } });
  const sleep = new SleepController({ bot });
  const beds = sleep.findBeds({ radius: 16, limit: 10, budgetMs: 2 });
  assert.ok(beds.length >= 1, 'the deterministic world contains a bed near home');
  const status = sleep.status();
  assert.equal(status.nearbyBeds.length, beds.length);
  assert.ok(status.nearbyBeds.every((bed) => Number.isFinite(bed.distance)));
  assert.ok(status.nearbyBeds.every((bed) => bed.foot && Number.isFinite(bed.foot.x)));
});

test('a nearby bed becomes the verified spawn point and the dashboard sees it', async () => {
  const { bot } = worldBot({ position: { x: 5, y: 65, z: 0 } });
  const sleep = new SleepController({ bot });
  const before = sleep.status();
  assert.equal(before.spawnSet, false);

  const claimed = await sleep.ensureSpawnPoint({ radius: 16 });
  assert.equal(claimed.ok, true, claimed.error);
  assert.equal(claimed.verified, true);
  assert.ok(claimed.spawnPoint, 'the adapter must report a spawn position');

  const after = sleep.status();
  assert.equal(after.spawnSet, true);
  assert.deepEqual(after.spawnPoint, claimed.spawnPoint);
  assert.equal(after.nearbyBeds.filter((bed) => bed.spawn).length, 1, 'exactly the claimed bed is marked as the spawn');

  const again = await sleep.ensureSpawnPoint({ radius: 16 });
  assert.equal(again.already, true, 'a second call must not re-click a bed that already owns the spawn');
});

test('a claimed spawn point is recorded in team memory', async () => {
  const { bot } = worldBot({ position: { x: 5, y: 65, z: 0 } });
  const memory = new TeamMemory({ botNames: FLEET_NAMES });
  const sleep = new SleepController({ bot, memory });
  const claimed = await sleep.ensureSpawnPoint({ radius: 16 });
  assert.equal(claimed.ok, true, claimed.error);
  assert.ok(claimed.spawnPoint);
  const recorded = memory.query({ type: 'SPAWN', status: 'SET' });
  assert.equal(recorded.length, 1, 'a verified spawn claim must not be rejected as an unknown observation type');
  assert.deepEqual(recorded[0].position, { x: claimed.bed.foot.x, y: claimed.bed.foot.y, z: claimed.bed.foot.z });
  assert.deepEqual(recorded[0].data.spawnPoint, claimed.spawnPoint);
});

test('the daytime idle tick sets a spawn point instead of returning early', async () => {
  const { bot } = worldBot({ position: { x: 5, y: 65, z: 0 } });
  const sleep = new SleepController({ bot });
  const result = await sleep.tick();
  assert.equal(result.night !== true, true);
  assert.equal(result.spawn.ok, true, result.spawn && result.spawn.error);
  assert.equal(bot.spawnPoint !== null, true);
});

test('the work limit is applied after maturity, so ripe crops behind seedlings are harvested', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat_seeds: 8 } });
  // Sixteen seedlings closest to the bot, one ripe crop further away.
  for (let i = 0; i < 16; i++) {
    const x = 1 + (i % 4);
    const z = 1 + Math.floor(i / 4);
    world.setBlock({ x, y: y - 1, z }, 'farmland');
    world.setBlock({ x, y, z }, 'wheat', { age: 2 });
  }
  const ripe = { x: 9, y, z: 9 };
  world.setBlock({ x: ripe.x, y: y - 1, z: ripe.z }, 'farmland');
  world.setBlock(ripe, 'wheat', { age: 7 });

  const farming = new FarmingController({ bot });
  const scan = farming.scanCrops({ crop: 'wheat', budgetMs: 2 });
  assert.equal(scan.length, 17, 'the indexed scan sees every crop at any distance inside the radius');
  assert.equal(scan.filter((crop) => crop.mature).length, 1);

  const harvest = await farming.harvestAll({ crop: 'wheat', limit: 2 });
  assert.equal(harvest.harvested, 1, JSON.stringify(harvest));
  assert.equal(harvest.mature, 1);
  assert.equal(harvest.immature, 16);
  assert.deepEqual(
    { x: harvest.results[0].replantPosition.x, y: harvest.results[0].replantPosition.y, z: harvest.results[0].replantPosition.z },
    ripe
  );
  assert.equal(world.getBlock(ripe).name, 'wheat');
  assert.equal(Number(world.getBlock(ripe).properties.age), 0, 'the harvested crop was replanted immediately');
});

test('unloaded spawn blocks are not reported as suffocation or unsupported ground', () => {
  const { bot } = worldBot();
  bot.getBlock = () => ({ name: 'unloaded', properties: {} });
  const actions = new BotActions({ bot });
  assert.deepEqual(actions._spawnHazards(), []);
});

test('sleep spawn <bot> is an explicit, verified bed claim command', async () => {
  const { createRuntime, FLEET_NAMES } = require('./support/fleet');
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  runtime.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 2200));
    const result = await runtime.executeCommand('sleep spawn 00110000', { source: 'dashboard' });
    assert.equal(result.ok, true, JSON.stringify(result.result));
    const entry = result.result.results.find((row) => row.bot === '00110000');
    assert.ok(entry, 'the command reports the named bot');
    assert.equal(entry.ok, true, entry.error);
    assert.ok(entry.spawnPoint, 'the adapter acknowledged a spawn point');
    assert.equal(runtime.actions.get('00110000').sleep.status().spawnSet, true);
  } finally {
    await runtime.shutdown('bed spawn command test');
  }
});

test('a carried bed is placed when no bed exists, instead of returning NO_BED', async () => {
  const world = new MockWorld({ flat: true });
  const y = world.surfaceY(0, 0) + 1;
  const bot = new MockBot({ name: '00110000', world, inventory: { red_bed: 1 }, position: { x: 0, y, z: 0 } });
  const sleep = new SleepController({ bot });
  assert.equal(sleep.findBeds({ radius: 16 }).length, 0, 'the fixture starts without a bed');
  assert.equal(bot.hasBed(), 'red_bed', 'the bot is carrying a bed item');

  const result = await sleep.ensureSpawnPoint({ radius: 16, budgetMs: 3000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.placed, true, 'the fallback placed the carried bed');
  assert.ok(result.bed, 'the claimed bed is reported');
  assert.equal(sleep.stats.bedsPlaced, 1);
  assert.equal(sleep.findBeds({ radius: 16 }).length, 1);
  assert.equal(sleep.status().spawnSet, true, 'the dashboard sees a verified spawn bed');
});

test('sleep spawn reports BOT_NOT_READY instead of a misleading UNREACHABLE', async () => {
  const { createRuntime, FLEET_NAMES } = require('./support/fleet');
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  runtime.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    runtime.pause();
    const bot = runtime.bots.get('00110000');
    bot.spawned = false;
    const result = await runtime.executeCommand('sleep spawn 00110000', { source: 'test' });
    assert.equal(result.ok, false);
    const entry = result.result.results.find((row) => row.bot === '00110000');
    assert.equal(entry.code, 'BOT_NOT_READY', JSON.stringify(entry));
    assert.equal(entry.skipped, true);
    assert.match(entry.error, /not gameplay-ready/);
  } finally {
    await runtime.shutdown('sleep spawn readiness test');
  }
});

test('a daytime sleep tick without a bed does not claim spawn success', async () => {
  const world = new MockWorld({ flat: true });
  const y = world.surfaceY(0, 0) + 1;
  const bot = new MockBot({ name: '00110000', world, inventory: {}, position: { x: 0, y, z: 0 } });
  const sleep = new SleepController({ bot });
  const result = await sleep.tick();
  assert.equal(result.spawn.ok, false);
  assert.equal(result.spawn.code, 'NO_BED');
  assert.equal(result.ok, false, 'the tick did not set a spawn point');
  assert.match(result.reason, /no bed/i);
});


test('a thrown bed sleep still releases the shared bed lease for teammates', async () => {
  const world = new MockWorld();
  const y = world.surfaceY(0, 0) + 1;
  world.setTime(18000);
  const bot = new MockBot({ name: '00110000', world, position: { x: 5, y: 65, z: 0 } });
  const taskBoard = new TaskBoard({ now: () => 1000 });
  const sleep = new SleepController({ bot, taskBoard });
  const beds = sleep.findBeds({ radius: 16, limit: 2 });
  assert.ok(beds.length > 0, 'the fixture has a bed');
  const reserved = sleep.reserve(beds[0]);
  assert.equal(reserved.ok, true, reserved.error);
  assert.equal(taskBoard.acquireLock(`sleep:bed:${key(beds[0])}`, '11001100').ok, false, 'the bed is locked while reserved');

  bot.sleep = async () => { throw new Error('bed is occupied'); };
  const result = await sleep.sleep();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SLEEP_FAILED');
  assert.match(result.error, /occupied/);
  assert.equal(sleep.reservation, null, 'a thrown sleep must not keep the reservation');
  const next = taskBoard.acquireLock(`sleep:bed:${key(beds[0])}`, '11001100');
  assert.equal(next.ok, true, 'the next bot can reserve the bed immediately');
});
