'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { BoatController } = require('../src/navigation/boat');
const { PlayerRegistry } = require('../src/players/registry');
const { PlayerController } = require('../src/players/controller');

const BOT = '10101000';
const SURFACE = 63;
const WATER_Y = 62;
const FEET = 64;

/**
 * A flat sand world with one open, square lake. Water at y=62 and two air
 * cells above means a boat can be placed at the surface and a passenger can
 * sit, exactly like a real shoreline instead of a one-block puddle.
 */
function lakeWorld({ radius = 8 } = {}) {
  const world = new MockWorld({ flat: true, seed: 4242 });
  for (let x = -radius; x <= radius; x++) {
    for (let z = -radius; z <= radius; z++) {
      world.setBlock({ x, y: WATER_Y, z }, 'water');
      world.setBlock({ x, y: SURFACE, z }, 'air');
      world.setBlock({ x, y: FEET, z }, 'air');
    }
  }
  return world;
}

function boatBot(world, inventory = { oak_boat: 2, oak_planks: 10 }) {
  return new MockBot({ name: BOT, world, inventory, position: { x: 0.5, y: FEET, z: 10.5 } });
}

function player(name = 'Alex', position = { x: 0.5, y: 62.5, z: 0.5 }) {
  return {
    id: `player-${name}`, type: 'player', username: name, name,
    position: { ...position }, health: 20, alive: true, hostile: false
  };
}

function tickOptions(target, distance = 3) {
  return { entity: { name: 'Alex', position: target }, targetPosition: target, distance };
}

test('mock boat primitives place, mount, paddle and dismount without teleporting through shore', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const placed = await bot.placeBoat({ x: 0, y: WATER_Y, z: 8 }, 'oak_boat');
  assert.equal(placed.ok, true, placed.error);
  assert.equal(bot.countItem('oak_boat'), 1, 'one boat item is consumed');
  assert.deepEqual(placed.entity.position, { x: 0.5, y: 62.5, z: 8.5 });

  const mounted = await bot.mountVehicle(placed.entity);
  assert.equal(mounted.ok, true, mounted.error);
  assert.equal(bot.vehicle.id, placed.entity.id);
  assert.deepEqual(bot.position, { x: 0.5, y: 62.5, z: 8.5 });

  const before = bot.position.z;
  const steer = await bot.steerBoat({ lookAt: { x: 0.5, y: 62.5, z: 0.5 }, forward: 1 });
  assert.equal(steer.ok, true, steer.error);
  assert.ok(bot.position.z < before, `expected the boat to move north, got z=${bot.position.z}`);
  assert.ok(bot.position.z > 0, 'one step must not teleport across the lake');

  const dismounted = await bot.dismountVehicle();
  assert.equal(dismounted.ok, true, dismounted.error);
  assert.equal(bot.vehicle, null);
  assert.equal(bot.inWater, false, 'a dismount must find a dry standable cell');
});

test('boat controller places and mounts from the shore, then closes the distance to a player on water', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const controller = new BoatController({ bot });
  const target = { x: 0.5, y: 62.5, z: 0.5 };

  const first = await controller.tick(tickOptions(target));
  assert.equal(first.engaged, true, first.error);
  assert.equal(bot.vehicle !== null, true, 'the controller must board the boat it placed');
  assert.equal(controller.status().mounted, true);
  assert.ok(Math.abs(bot.position.y - 62.5) < 0.01, 'a mounted bot sits at the boat surface');

  const startGap = Math.hypot(bot.position.x - target.x, bot.position.z - target.z);
  let last = first;
  for (let i = 0; i < 8; i++) last = await controller.tick(tickOptions(target));
  const endGap = Math.hypot(bot.position.x - target.x, bot.position.z - target.z);
  assert.ok(endGap < startGap - 2, `boat did not close the gap: ${startGap} -> ${endGap}`);
  assert.equal(last.engaged, true);
  assert.equal(bot.vehicle !== null, true, 'the boat is kept while the player remains afloat');
  assert.ok(controller.status().stats.steps > 0);
});

test('boat controller routes around an island instead of turning into it', async () => {
  const world = lakeWorld();
  for (let x = -1; x <= 1; x++) {
    world.setBlock({ x, y: WATER_Y, z: 4 }, 'sand');
    world.setBlock({ x, y: SURFACE, z: 4 }, 'sand');
  }
  const bot = boatBot(world);
  const controller = new BoatController({ bot });
  const target = { x: 0.5, y: 62.5, z: 0.5 };
  let result = null;
  for (let i = 0; i < 18; i++) result = await controller.tick(tickOptions(target));
  const gap = Math.hypot(bot.position.x - target.x, bot.position.z - target.z);
  assert.equal(controller.isMounted(), true);
  assert.ok(bot.position.z < 5, `the hull did not pass the island: z=${bot.position.z}`);
  assert.ok(gap < 4.6, `the route did not close the gap: ${gap}`);
  assert.equal(result.engaged, true);
});

test('boat controller dismounts on land and leaves a usable position', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const controller = new BoatController({ bot });
  const waterTarget = { x: 0.5, y: 62.5, z: 0.5 };
  await controller.tick(tickOptions(waterTarget));
  for (let i = 0; i < 8; i++) await controller.tick(tickOptions(waterTarget));
  assert.equal(bot.vehicle !== null, true);
  assert.equal(controller.status().water, true, 'a bobbing hull must still report water underneath');

  const landTarget = { x: 0.5, y: FEET, z: 12.5 };
  let result = null;
  for (let i = 0; i < 14 && bot.vehicle; i++) result = await controller.tick(tickOptions(landTarget));
  assert.equal(bot.vehicle, null, 'the bot must leave the boat once the player is ashore');
  assert.ok(result && result.phase === 'dismounted', JSON.stringify(result));
  assert.equal(bot.getBlock({ x: Math.floor(bot.position.x), y: Math.floor(bot.position.y) - 1, z: Math.floor(bot.position.z) }).name !== 'water', true);
  assert.ok(bot.position.y >= FEET - 1, `expected a dry stance, got y=${bot.position.y}`);
  assert.equal(result.recovered, true, 'the empty hull is broken and its item recovered');
  assert.equal(bot.countItem('oak_boat'), 2, 'the boat item returns to the pack');
  assert.equal(controller.status().stats.recovered, 1);
});

test('a destroyed boat is reported honestly and does not leave the bot pressing forward', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const controller = new BoatController({ bot });
  await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 0.5 }));
  const boat = bot.vehicle;
  assert.ok(boat);

  boat.alive = false;
  const result = await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 0.5 }));
  assert.equal(result.engaged, false);
  assert.equal(result.reason, 'boat-lost');
  assert.equal(bot.vehicle, null, 'a stale vehicle reference is cleared');
  assert.match(controller.status().lastAction, /disappeared/);
});

test('boat controller never steals a boat that already has a passenger', async () => {
  const world = lakeWorld();
  const bot = boatBot(world, { oak_log: 1 });
  const playerBoat = {
    id: 90, type: 'boat', name: 'boat', alive: true,
    position: { x: 0.5, y: 62.5, z: 6.5 },
    passengers: [{ id: 'player-Alex' }]
  };
  world.entities.push(playerBoat);
  const controller = new BoatController({ bot });
  const result = await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 6.5 }));
  assert.equal(result.engaged, false);
  assert.match(String(result.error || ''), /no boat item|not enough planks/);
  assert.equal(bot.vehicle, null, 'the occupied boat must be left alone');
  assert.equal(playerBoat.passengers.length, 1);
});

test('an adapter without boat support reports unsupported instead of faking a placement', async () => {
  const { BotAdapter } = require('../src/bot/adapter');
  const bot = new BotAdapter({ name: BOT });
  bot.position = { x: 0, y: 64, z: 0 };
  const controller = new BoatController({ bot });
  assert.equal(controller.status().supported, false);
  const result = await controller.tick(tickOptions({ x: 0, y: 63, z: 0 }));
  assert.equal(result.engaged, false);
  assert.equal(result.reason, 'unsupported');
  assert.equal(bot.vehicle, null);
});

test('boat controller mills logs into planks when it has no boat or planks', async () => {
  const world = lakeWorld();
  const bot = boatBot(world, { oak_log: 2 });
  const controller = new BoatController({ bot });
  const result = await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 0.5 }));
  assert.equal(result.engaged, true, result.error);
  assert.equal(bot.countItem('oak_log'), 0, 'both logs were milled');
  assert.equal(bot.countItem('oak_boat'), 0, 'the crafted boat was placed');
  assert.equal(controller.status().stats.crafted, 1);
  assert.equal(bot.vehicle !== null, true);
});

test('without a boat item the controller refuses honestly instead of pretending to follow by water', async () => {
  const world = lakeWorld();
  const bot = boatBot(world, { oak_log: 1 });
  const controller = new BoatController({ bot });
  const result = await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 0.5 }));
  assert.equal(result.engaged, false);
  assert.match(String(result.error || ''), /no boat item|not enough planks/);
  assert.equal(bot.vehicle, null);
  assert.equal(controller.status().state, 'no-boat');
});

test('boat controller crafts a boat from five planks when the inventory has no boat item', async () => {
  const world = lakeWorld();
  const bot = boatBot(world, { oak_planks: 5 });
  const controller = new BoatController({ bot });
  const result = await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 0.5 }));
  assert.equal(result.engaged, true, result.error);
  assert.equal(bot.countItem('oak_planks'), 0, 'the craft consumes five planks');
  assert.equal(bot.countItem('oak_boat'), 0, 'the crafted boat is placed, so no boat remains in the pack');
  assert.equal(controller.status().stats.crafted, 1);
  assert.equal(bot.vehicle !== null, true);
});

test('disabling boat following dismounts a mounted watch', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const controller = new BoatController({ bot });
  await controller.tick(tickOptions({ x: 0.5, y: 62.5, z: 0.5 }));
  assert.equal(bot.vehicle !== null, true);
  const off = controller.setEnabled(false);
  assert.equal(off.enabled, false);
  await controller.releasePromise;
  assert.equal(bot.vehicle, null);
  assert.equal(controller.status().mounted, false);
  assert.equal(bot.countItem('oak_boat'), 2, 'disabling the watch recovers the empty hull');
  assert.equal(controller.status().stats.recovered, 1);
  assert.match(controller.status().lastAction, /released boat|disabled/);
});

test('PlayerController follow reports movement=boat and stop releases the boat', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const alex = player('Alex', { x: 0.5, y: 62.5, z: 0.5 });
  world.entities.push(alex);
  const registry = new PlayerRegistry();
  registry.observeBot(bot);
  const controller = new PlayerController({ bot, registry });

  const started = controller.follow('Alex', { distance: 3 });
  assert.equal(started.ok, true, started.error);
  let tick = await controller.tick();
  for (let i = 0; i < 6 && !(tick && tick.movement === 'boat'); i++) tick = await controller.tick();
  assert.equal(tick.movement, 'boat', JSON.stringify(tick && tick.boat));
  assert.equal(controller.boat.isMounted(), true);
  assert.equal(controller.status().boat.mounted, true);
  assert.equal(controller.status().boat.supported, true);

  const stopped = controller.stop();
  assert.equal(stopped.ok, true);
  if (controller._boatRelease) await controller._boatRelease;
  assert.equal(bot.vehicle, null, 'stopping a watch must not leave the bot trapped in a boat');
  assert.equal(controller.status().boat.mounted, false);
  assert.equal(bot.countItem('oak_boat'), 2, 'stopping the watch recovers the empty hull for the next crossing');
  assert.equal(controller.status().boat.stats.recovered, 1);
});

test('a mounted boat keeps steering from the last-known position when the player leaves render distance', async () => {
  const world = lakeWorld();
  const bot = boatBot(world);
  const alex = player('Alex', { x: 0.5, y: 62.5, z: 0.5 });
  world.entities.push(alex);
  const registry = new PlayerRegistry();
  registry.observeBot(bot);
  const controller = new PlayerController({ bot, registry });
  controller.follow('Alex', { distance: 3 });
  let tick = await controller.tick();
  for (let i = 0; i < 6 && !(tick && tick.movement === 'boat'); i++) tick = await controller.tick();
  assert.equal(controller.boat.isMounted(), true);

  // The entity unloads, but the directory still has a fresh sighting.
  world.entities = world.entities.filter((entity) => entity !== alex);
  const before = { ...bot.position };
  tick = await controller.tick();
  assert.equal(tick.movement, 'boat', JSON.stringify(tick.boat));
  assert.equal(controller.boat.isMounted(), true, 'a brief unload must not abandon the hull');
  assert.equal(tick.positionFresh, true);
  assert.ok(Math.hypot(bot.position.x - before.x, bot.position.z - before.z) > 0, 'the boat should still receive a steering step');
});

test('boat command reports live state and toggles the capability', async () => {
  const { createRuntime } = require('./support/fleet');
  const runtime = await createRuntime({ simulate: true, dashboard: false, connect: false });
  try {
    const status = await runtime.commands.execute('players boat status', { source: 'cli' });
    assert.equal(status.ok, true, status.error);
    assert.equal(status.result.command, 'players boat');
    assert.ok(Array.isArray(status.result.rows));
    assert.equal(status.result.rows.length, 5);
    assert.equal(status.result.rows.every((row) => row.supported === true), true);

    const off = await runtime.commands.execute('players boat off all', { source: 'cli' });
    assert.equal(off.ok, true, off.error);
    assert.equal(off.result.enabled, false);
    assert.equal(off.result.results.every((row) => row.enabled === false), true);
    const on = await runtime.commands.execute('players boat on all', { source: 'cli' });
    assert.equal(on.ok, true, on.error);
    assert.equal(on.result.enabled, true);
  } finally {
    await runtime.shutdown('boat command test');
  }
});

test('RealBot boat primitives use a water reference block and verify mount state', async () => {
  const { RealBot } = require('../src/bot/realBot');
  const calls = { equip: [], place: [], mount: [], move: [], look: [], attack: 0, dismount: 0 };
  const water = { x: 2, y: 62, z: 0 };
  const boat = { id: 41, name: 'boat', type: 'boat', position: { x: 2.5, y: 62.5, z: 0.5 } };
  const fake = {
    version: '1.21.4',
    entity: { position: { x: 1.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0 },
    entities: {},
    vehicle: null,
    heldItem: null,
    inventory: {
      items: () => [{ name: 'oak_boat', count: 1, type: 1, durabilityUsed: 0, maxDurability: 0, enchants: [] }],
      slots: []
    },
    blockAt: (pos) => {
      const y = Math.floor(pos.y);
      if (y <= 62) return { name: y === 62 ? 'water' : 'sand', position: { x: pos.x, y, z: pos.z }, getProperties: () => ({}) };
      return { name: 'air', position: { x: pos.x, y, z: pos.z }, getProperties: () => ({}) };
    },
    equip: async (item) => { calls.equip.push(item.name); fake.heldItem = item; },
    placeEntity: async (block, face) => {
      calls.place.push({ block: block.name, face: { x: face.x, y: face.y, z: face.z } });
      fake.entities[boat.id] = boat;
      return boat;
    },
    mount: (entity) => {
      calls.mount.push(entity.id);
      fake.vehicle = entity;
    },
    dismount: () => {
      calls.dismount++;
      fake.vehicle = null;
    },
    lookAt: async (point) => { calls.look.push({ ...point }); },
    moveVehicle: (left, forward) => { calls.move.push({ left, forward }); },
    attack: (entity) => { calls.attack++; delete fake.entities[entity.id]; }
  };
  const real = new RealBot({ name: 'Bobthechicken', authProfile: 'none', authEnabled: false });
  real.bot = fake;
  real.connected = true;
  real.spawned = true;
  real.authenticated = true;
  real.position = { x: 1.5, y: 64, z: 0.5 };

  const placed = await real.placeBoat(water, 'oak_boat');
  assert.equal(placed.ok, true, placed.error);
  assert.deepEqual(calls.place[0], { block: 'water', face: { x: 0, y: 1, z: 0 } }, 'a boat is placed by clicking the top of the water block');
  assert.deepEqual(calls.equip, ['oak_boat']);

  const mounted = await real.mountVehicle(placed.entity);
  assert.equal(mounted.ok, true, mounted.error);
  assert.deepEqual(calls.mount, [boat.id]);
  assert.equal(real.vehicle.id, boat.id);
  assert.equal(real.boatStatus().water, true, 'the mounted hull is over water');

  const steered = await real.steerBoat({ lookAt: { x: 2.5, y: 62.5, z: 40.5 }, forward: 1 });
  assert.equal(steered.ok, true, steered.error);
  assert.equal(calls.look.length, 1);
  assert.deepEqual(calls.move.at(-1), { left: 0, forward: 1 }, 'moveVehicle receives (strafe, forward) in that order');

  const dismounted = await real.dismountVehicle();
  assert.equal(dismounted.ok, true, dismounted.error);
  assert.equal(calls.dismount, 1);
  assert.equal(real.vehicle, null);
  assert.equal(real.boatStatus().mounted, false);

  const recovered = await real.pickupBoat(boat);
  assert.equal(recovered.ok, true, recovered.error);
  assert.equal(calls.attack, 1, 'the empty hull is hit once');
  assert.equal(recovered.recovered, false, 'no inventory gain means no recovered item');
  assert.equal(recovered.gone, true);
});
