'use strict';

/**
 * Regression tests for the part-II eating / digging / navigation fixes
 * (BUG-35…BUG-54). Each test pins the failure mode that was reported, not the
 * implementation detail that currently avoids it.
 */

const test = require('node:test');
const assert = require('node:assert');

const { bestFood, FOODS } = require('../src/world/items');
const { needsFood } = require('../src/actions/common');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { SurvivalController } = require('../src/actions/survival');
const { configureMovements, movementPolicy, DEFAULT_DIG_WHITELIST } = require('../src/navigation/movements');
const { StuckDetector } = require('../src/navigation/stuck');

function flatBot(name = 'Bobthechicken', inventory = {}, y = 64) {
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name, world, inventory });
  bot.position = { x: 0, y, z: y };
  return { bot, world };
}

test('bestFood never escalates to critical on its own (BUG-35/36)', () => {
  // Only risky food left and the bot is not in an emergency: refuse, do not
  // silently upgrade to the critical path (that recursion caused the eat loop).
  assert.equal(bestFood({ rotten_flesh: 4 }, { health: 20, food: 18 }), null);
  // Same inventory in a real emergency is allowed.
  assert.equal(bestFood({ rotten_flesh: 4 }, { health: 20, food: 6, critical: true }).name, 'rotten_flesh');
  // Risky food stays refused for a critical bot that did not opt in.
  assert.equal(bestFood({ rotten_flesh: 4 }, { health: 20, food: 6, allowRisky: false }), null);
  // Poison risk with low health is never taken.
  assert.equal(bestFood({ spider_eye: 2 }, { health: 6, food: 6, critical: true }), null);
});

test('bestFood only returns special items when they are explicitly allowed (BUG-37)', () => {
  assert.equal(bestFood({ golden_apple: 3 }, { health: 20, food: 10 }), null);
  assert.equal(bestFood({ golden_apple: 3 }, { health: 20, food: 10, allowSpecial: true }).name, 'golden_apple');
  assert.equal(FOODS.golden_apple.special, true);
});

test('bestFood is deficit aware and does not overshoot (BUG-39)', () => {
  // food 10 -> deficit 10: bread (5) does not cover it, so the smallest
  // covering option wins; apple (4) would leave the bot hungry again.
  const choice = bestFood({ apple: 4, bread: 4 }, { health: 20, food: 10 });
  assert.equal(choice.name, 'bread');
  // Plenty of food on hand: pick the smallest that covers the gap.
  const small = bestFood({ apple: 8, cooked_beef: 8 }, { health: 20, food: 16 });
  assert.equal(small.name, 'apple');
  // Nothing covers the gap: the largest available is the best of a bad set.
  const largest = bestFood({ sweet_berries: 8, cooked_beef: 8 }, { health: 20, food: 4 });
  assert.equal(largest.name, 'cooked_beef');
  // Critical eats the biggest heal, not the cheapest.
  assert.equal(bestFood({ apple: 8, cooked_beef: 8 }, { health: 4, food: 4, critical: true }).name, 'cooked_beef');
});

test('healing no longer interrupts itself to eat at food 19 (BUG-38)', () => {
  // A healing pass at food 19 used to trigger a bite after every other bite.
  // 19 is "regen is not running yet", not an emergency.
  assert.ok(!needsFood({ food: 19, health: 20 }, 'healing'));
  assert.ok(!needsFood({ food: 20, health: 20 }, 'healing'));
  // Hunger still wins below the eat threshold, and takes priority over healing.
  assert.equal(needsFood({ food: 17, health: 20 }), 'hungry');
  assert.equal(needsFood({ food: 8, health: 6 }), 'hungry');
});

test('survival eats the deficit-sized food without eating the emergency stock', async () => {
  const { bot } = flatBot('Bobthechicken', { bread: 4, golden_apple: 1 });
  bot.food = 14;
  bot.health = 20;
  const survival = new SurvivalController({ bot });
  await survival.tick();
  assert.equal(bot.countItem('golden_apple'), 1, 'a golden apple is emergency food, not a snack');
});

test('a player-reported /img hazard is never a step, and water is refused on request (BUG-49/52)', () => {
  const registry = {
    blocksByName: {
      lava: { id: 1 }, flowing_lava: { id: 2 }, fire: { id: 3 }, soul_fire: { id: 4 },
      magma_block: { id: 5 }, powder_snow: { id: 6 }, water: { id: 7 }, flowing_water: { id: 8 },
      stone: { id: 9 }
    },
    itemsByName: {},
    blocksArray: []
  };
  const movements = { blocksToAvoid: new Set(), blocksCantBreak: new Set() };
  configureMovements(movements, { registry, settings: {}, options: { allowWater: true } });
  const step = movements.exclusionAreasStep[0];
  for (const name of ['lava', 'fire', 'soul_fire', 'magma_block', 'powder_snow']) {
    assert.equal(step({ name, type: registry.blocksByName[name].id }), Infinity, `${name} must be forbidden`);
  }
  assert.equal(step({ name: 'stone', type: 9 }), 0, 'plain stone stays walkable');

  const dry = { blocksToAvoid: new Set(), blocksCantBreak: new Set() };
  configureMovements(dry, { registry, settings: {}, options: { allowWater: false } });
  assert.equal(dry.exclusionAreasStep[0]({ name: 'water', type: 7 }), Infinity);
  assert.equal(dry.exclusionAreasStep[0]({ name: 'flowing_water', type: 8 }), Infinity);
  assert.ok(dry.liquidCost >= 1000, 'a water landing must not be cheap when water is refused');
  assert.equal(dry.infiniteLiquidDropdownDistance, false);
});

test('movementPolicy reports the values the pathfinder is actually using (BUG-53)', () => {
  const effective = movementPolicy({ maxDrop: 3, allowWater: true, allowDig: false }, { allowWater: false, maxDrop: 1 });
  assert.equal(effective.allowWater, false);
  assert.equal(effective.maxDrop, 1);
  assert.equal(effective.maxDropDown, 1);
  assert.ok(effective.liquidCost >= 1000);
  assert.equal(effective.canDig, false);
  const dig = movementPolicy({}, { allowDig: true });
  assert.equal(dig.canDig, true);
  assert.deepEqual(dig.digWhitelist.slice(0, 3), ['stone', 'deepslate', 'dirt']);
  assert.ok(DEFAULT_DIG_WHITELIST.includes('netherrack'));
  assert.ok(!DEFAULT_DIG_WHITELIST.includes('chest'));
  assert.ok(!DEFAULT_DIG_WHITELIST.includes('oak_planks'));
});

test('the dig whitelist turns every other diggable block into a wall (BUG-47)', () => {
  const ids = { stone: 1, chest: 2, oak_planks: 3, wheat: 4, diamond_ore: 5 };
  const registry = {
    blocksByName: Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, { id }])),
    itemsByName: {},
    blocksArray: [
      { id: 1, name: 'stone', diggable: true },
      { id: 2, name: 'chest', diggable: true },
      { id: 3, name: 'oak_planks', diggable: true },
      { id: 4, name: 'wheat', diggable: true },
      { id: 5, name: 'diamond_ore', diggable: true }
    ]
  };
  const movements = { blocksToAvoid: new Set(), blocksCantBreak: new Set() };
  configureMovements(movements, { registry, settings: {}, options: { allowDig: true, digWhitelist: ['stone'] } });
  assert.equal(movements.canDig, true);
  assert.ok(!movements.blocksCantBreak.has(1), 'whitelisted stone may be tunnelled');
  for (const id of [2, 3, 4, 5]) {
    assert.ok(movements.blocksCantBreak.has(id), `block ${id} must not be tunnelled through`);
  }
});

test('the stuck detector reports horizontal progress only while in water (BUG-51)', () => {
  let clock = 0;
  const detector = new StuckDetector({ now: () => clock, windowMs: 1000, graceMs: 0, minProgress: 0.35 });
  detector.reset({ x: 0, y: 64, z: 0 });
  const samples = [];
  for (let i = 0; i < 8; i++) {
    clock += 200;
    // Bobbing in place: the Y axis moves, XZ does not.
    samples.push(detector.sample({ x: 0, y: 64 + (i % 2 === 0 ? 0.6 : 0), z: 0 }, clock, { inWater: true }));
  }
  assert.equal(samples.at(-1).stuck, true, 'bobbing in water is not progress');
  assert.equal(samples.at(-1).horizontalOnly, true);

  detector.reset({ x: 0, y: 64, z: 0 });
  let dry = null;
  for (let i = 0; i < 8; i++) {
    clock += 200;
    dry = detector.sample({ x: i * 1.5, y: 64, z: 0 }, clock, {});
  }
  assert.equal(dry.stuck, false, 'walking 1.5 blocks per sample is progress');
});

test('consume() shares one bite between concurrent callers (BUG-40)', async () => {
  const { RealBot } = require('../src/bot/realBot');
  const fake = Object.create(RealBot.prototype);
  let bites = 0;
  Object.assign(fake, {
    stats: { eaten: 0 },
    food: 10,
    health: 20,
    inventory: { bread: 3 },
    _motion: null,
    _assertReady: () => null,
    _findItem: () => ({ name: 'bread' }),
    _syncInventory() {},
    _updateEquipmentFromBot() {},
    bestFoodItem: () => ({ name: 'bread' }),
    bot: {
      food: 10,
      health: 20,
      usingHeldItem: false,
      pathfinder: null,
      equip: async () => {},
      deactivateItem() {},
      consume: async () => {
        bites += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
  });
  const [first, second] = await Promise.all([fake.consume('bread'), fake.consume('bread')]);
  assert.equal(bites, 1, 'two overlapping bot.consume() calls reject each other');
  assert.equal(first.ok, true);
  assert.equal(second.code, 'EATING');
  assert.equal(fake._eating, false, 'the guard is released in finally');
});

test('a block whose harvest tool is missing is refused instead of "dug" (BUG-41)', async () => {
  const { RealBot } = require('../src/bot/realBot');
  const ore = { name: 'iron_ore', diggable: true, harvestTools: { 292: true } };
  const fake = Object.create(RealBot.prototype);
  let digs = 0;
  Object.assign(fake, {
    position: { x: 0, y: 64, z: 0 },
    stats: { dug: 0 },
    inventory: { wooden_pickaxe: 1 },
    bot: {
      registry: { items: { 292: { name: 'stone_pickaxe' } } },
      inventory: { items: () => [{ name: 'wooden_pickaxe', type: 290 }] }
    },
    _assertReady: () => null,
    _blockAt: () => ore,
    _syncInventory() {},
    dig: async () => { digs += 1; },
    _digOnce: async () => { digs += 1; return { ok: true, removed: 1 }; }
  });
  const result = await fake.digBlock({ x: 1, y: 64, z: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TOOL_REQUIRED');
  assert.match(result.error, /stone_pickaxe/);
  assert.equal(digs, 0, 'the dig never starts without a harvest-capable tool');
});

test('a falling-block column is reported as removed blocks, not one block (BUG-43/44)', async () => {
  const { RealBot } = require('../src/bot/realBot');
  const fake = Object.create(RealBot.prototype);
  let rounds = 0;
  Object.assign(fake, {
    position: { x: 0, y: 64, z: 0 },
    stats: { dug: 0 },
    inventory: {},
    bot: { registry: { items: {} } },
    _assertReady: () => null,
    // sand, sand, sand, then air: a column falling into the hole.
    _blockAt: () => {
      rounds += 1;
      return rounds <= 3 ? { name: 'sand', diggable: true } : { name: 'air' };
    },
    _syncInventory() {},
    _inventoryDelta: () => ({ sand: 3 }),
    _deltaTotal: () => 3,
    _harvestRequirement: () => null,
    _waitForBlock: async () => ({ name: 'sand', diggable: true }),
    _digOnce: async () => ({ ok: true, removed: 1 })
  });
  const result = await fake.digBlock({ x: 0, y: 63, z: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.removed, 3, 'every block that fell into the hole counts');
  assert.equal(result.drops.sand, 3);
});

test('collectDrops is nearest-first, filtered and deadline-bounded (BUG-46)', async () => {
  const { RealBot } = require('../src/bot/realBot');
  const fake = Object.create(RealBot.prototype);
  const visits = [];
  const entities = {
    1: { id: 1, name: 'item', position: { x: 3, y: 64, z: 0 } },
    2: { id: 2, name: 'item', position: { x: 1, y: 64, z: 0 } },
    3: { id: 3, name: 'item', position: { x: 0.2, y: 64, z: 0 } }, // already in reach
    4: { id: 4, name: 'item', position: { x: 9, y: 64, z: 9 } },    // far from the dig
    5: { id: 5, name: 'item', position: { x: 2, y: 64, z: 1 } }     // over lava
  };
  Object.assign(fake, {
    position: { x: 0, y: 64, z: 0 },
    inventory: { cobblestone: 1 },
    bot: { entities },
    _assertReady: () => null,
    _syncInventory() {},
    _blockAt: (pos) => (pos.x === 2 && pos.z === 1 ? { name: 'lava' } : { name: 'stone' }),
    _inventoryDelta: () => ({ diamond: 3 }),
    _deltaTotal: () => 3,
    goTo: async (pos) => {
      visits.push([pos.x, pos.z]);
      // Simulate the pickup: the entity is gone after the walk, and the next
      // scan must not try to walk to it again.
      for (const [id, entity] of Object.entries(entities)) {
        if (entity.position.x === pos.x && entity.position.z === pos.z) delete entities[id];
      }
      return { ok: true };
    }
  });
  const result = await fake.collectDrops(12, { target: { x: 0, y: 64, z: 0 }, deadlineMs: 2000 });
  // id 3 is inside pickup range (no walk), id 5 is over lava, id 4 is nowhere
  // near the dig; the two real drops are visited nearest first.
  assert.deepEqual(visits, [[1, 0], [3, 0]], 'nearest live drop first, filtered to the dig');
  assert.equal(result.collected, 3);
  assert.equal(result.ok, true);

  // Without a dig target the far item is in range, but the lava item never is.
  visits.length = 0;
  entities[1] = { id: 1, name: 'item', position: { x: 4, y: 64, z: 0 } };
  entities[4] = { id: 4, name: 'item', position: { x: 5, y: 64, z: 0 } };
  await fake.collectDrops(12, { deadlineMs: 2000 });
  assert.deepEqual(visits, [[4, 0], [5, 0]], 'nearest first, lava never');
});

test('a full inventory refuses the dig instead of dropping ore on the ground (BUG-45)', async () => {
  const { MiningController } = require('../src/actions/mining');
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: { stone_pickaxe: 1 } });
  bot.position = { x: 0, y: 64, z: 0 };
  world.overrides.set('1,63,0', 'iron_ore');
  let dropped = 0;
  let organised = 0;
  bot.inventorySlots = () => ({ used: 36, free: 0, capacity: 36 });
  bot.dropJunk = async () => { dropped += 1; return { dropped: [] }; };
  bot.organise = async () => { organised += 1; };
  const mining = new MiningController({ bot });
  const result = await mining.mineOre({ x: 1, y: 63, z: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'INVENTORY_FULL');
  assert.equal(result.free, 0);
  assert.equal(dropped, 1, 'junk is dropped before refusing');
  assert.equal(organised, 1, 'and the inventory is compacted first');
  assert.equal(bot.getBlock({ x: 1, y: 63, z: 0 }).name, 'iron_ore', 'nothing was dug');
  assert.equal(mining.mined.iron_ore, undefined, 'no phantom yield is counted');
});
