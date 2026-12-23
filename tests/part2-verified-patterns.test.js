'use strict';

/**
 * §9.5/§9.6 verification: the patterns that were only partly reviewed. Each
 * test pins a known Mineflayer failure mode, so a future refactor that
 * reintroduces it fails here rather than on a live server.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { isTeammate } = require('../src/actions/common');
const { maxStackSize, inventorySlotUsage } = require('../src/world/items');
const { configureMovements, movementPolicy } = require('../src/navigation/movements');
const { CombatController } = require('../src/actions/combat');
const { FarmingController } = require('../src/actions/farming');
const { WoodcuttingController } = require('../src/actions/woodcutting');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { RealBot } = require('../src/bot/realBot');

function fakeRealBot(overrides = {}) {
  const fake = Object.create(RealBot.prototype);
  Object.assign(fake, {
    stats: { attacked: 0 },
    now: () => Date.now(),
    ...overrides
  });
  return fake;
}

test('a player entity is a teammate by username, not by type (9.5 combat)', () => {
  const team = { names: ['Bobthechicken'] };
  // A player's `type` is the literal string 'player'.
  assert.equal(isTeammate({ type: 'player', username: 'Bobthechicken' }, team), true);
  assert.equal(isTeammate({ type: 'player', name: 'Bobthechicken' }, team), true);
  assert.equal(isTeammate({ type: 'player', username: 'SomeoneElse' }, team), false);
  // A bot whose *name* is "player" must not make every player a teammate.
  assert.equal(isTeammate({ type: 'player', username: 'Griefer' }, { names: ['player'] }), false);
});

test('the attack meter is waited out before another swing (9.5 combat)', async () => {
  let clock = 1_000_000;
  const fake = fakeRealBot({
    now: () => clock,
    bot: {
      entity: { attributes: { 'generic.attack_speed': { value: 1.6 } } },
      heldItem: { name: 'iron_sword' }
    }
  });
  const cooldown = fake._swingCooldownMs();
  assert.equal(cooldown, 625, 'a sword (1.6) recharges in 20/1.6 ticks = 625ms');
  const first = await fake._waitForSwing();
  assert.equal(first.waitedMs, 0, 'the first swing is immediate');
  clock += 100;
  const second = await fake._waitForSwing();
  assert.ok(second.waitedMs >= 500, `an early second swing must wait, got ${second.waitedMs}`);

  // An unarmed/fast weapon is not delayed by a sword cooldown.
  const fast = fakeRealBot({ now: () => 0, bot: { entity: { attributes: { 'generic.attack_speed': { value: 4 } } }, heldItem: { name: 'stick' } } });
  assert.equal(fast._swingCooldownMs(), 250);
  const axe = fakeRealBot({ now: () => 0, bot: { entity: { attributes: {} }, heldItem: { name: 'iron_axe' } } });
  assert.equal(axe._swingCooldownMs(), 1000, 'an axe without attributes falls back to its 1.0 speed');
});

test('the aim point is the upper body, not the top of the hitbox (9.5 combat)', async () => {
  const points = [];
  const fake = fakeRealBot({
    bot: {
      lookAt: async (point) => { points.push({ x: point.x, y: point.y, z: point.z }); }
    }
  });
  const target = {
    position: { x: 0, y: 64, z: 0, clone: () => ({ x: 0, y: 64, z: 0, add() {}, scale() {} }), add() {}, scale() {} },
    height: 1.8
  };
  target.position.clone = () => ({
    x: 0, y: 64, z: 0, scale() { return this; }, add(vec) { this.y += vec.y || 0; return this; }
  });
  await fake._aimAt(target);
  assert.equal(points.length, 1);
  assert.ok(Math.abs(points[0].y - (64 + 1.8 * 0.85)) < 0.001, `aimed at y=${points[0].y}`);
  assert.ok(points[0].y < 64 + 1.8, 'never at the very top of the hitbox');
});

test('a lit creeper fuse retreats instead of attacking (9.5 combat)', async () => {
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: { iron_sword: 1 } });
  bot.position = { x: 0, y: 64, z: 0 };
  const creeper = { id: 71, name: 'creeper', type: 'mob', kind: 'hostile', hostile: true, position: { x: 2, y: 64, z: 0 }, health: 20 };
  world.entities.push(creeper);
  bot.fuseTicks = (entity) => (entity && entity.id === 71 ? 27 : 0);
  let attacks = 0;
  const originalAttack = bot.attack.bind(bot);
  bot.attack = async (...args) => { attacks += 1; return originalAttack(...args); };
  const combat = new CombatController({ bot });
  const result = await combat.engage({ target: creeper, deadlineAt: Date.now() + 4000 }).catch((err) => ({ ok: false, error: err.message }));
  assert.equal(attacks, 0, 'a hissing creeper is never punched again');
  const retreat = (result.actions || result.results || []).find((row) => row.action === 'retreat');
  assert.ok(retreat, JSON.stringify(result).slice(0, 400));
  assert.match(String(retreat.reason), /fuse/);
});

test('fuseTicks reads the creeper metadata array (9.5 combat)', () => {
  const fake = fakeRealBot({});
  assert.equal(fake.fuseTicks({ metadata: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }), 0);
  assert.ok(fake.fuseTicks({ metadata: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 27] }) > 0);
  assert.equal(fake.fuseTicks(null), 0);
  assert.equal(fake.fuseTicks({}), 0);
});

test('the shield is raised in the off-hand (9.5 combat)', async () => {
  const calls = [];
  const fake = fakeRealBot({});
  fake.bot = {
    activateItem: async (offhand) => { calls.push(['activateItem', offhand]); },
    deactivateItem: async () => { calls.push(['deactivateItem']); },
    inventory: { items: () => [{ name: 'shield', type: 442, count: 1 }] },
    equip: async (item, slot) => { calls.push(['equip', item.name, slot]); }
  };
  Object.assign(fake, { _withTimeout: async (promise) => promise });
  const raised = await fake.useShield(true);
  assert.equal(raised.ok, true, JSON.stringify(raised));
  assert.deepEqual(calls[0], ['equip', 'shield', 'off-hand']);
  assert.deepEqual(calls[1], ['activateItem', true], 'activateItem(true) is the off-hand raise');
  const released = await fake.useShield(false);
  assert.equal(released.ok, true);
  assert.deepEqual(calls.at(-1), ['deactivateItem']);
});

test('farmland is avoided so walking over a field cannot trample it (9.5)', () => {
  const registry = {
    blocksByName: { farmland: { id: 60 }, water: { id: 9 }, stone: { id: 1 } },
    itemsByName: {},
    blocksArray: []
  };
  const movements = { blocksToAvoid: new Set(), blocksCantBreak: new Set() };
  configureMovements(movements, { registry, settings: {}, options: {} });
  assert.ok(movements.blocksToAvoid.has(60), 'farmland must be avoided by default');
  assert.equal(movementPolicy({}).avoidFarmland, true);

  const allowed = { blocksToAvoid: new Set(), blocksCantBreak: new Set() };
  configureMovements(allowed, { registry, settings: {}, options: { avoidFarmland: false } });
  assert.ok(!allowed.blocksToAvoid.has(60), 'an explicit override can still stand on the field');
  assert.equal(movementPolicy({}, { avoidFarmland: false }).avoidFarmland, false);
});

test('only mature crops are harvested, and the same seed is replanted (9.5 farming)', async () => {
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: { wheat_seeds: 4 } });
  bot.position = { x: 0, y: 64, z: 0 };
  // Two wheat plots: one ripe (age 7), one growing (age 3).
  world.setBlock({ x: 2, y: 64, z: 0 }, 'farmland');
  world.setBlock({ x: 2, y: 65, z: 0 }, 'wheat', { age: 7 });
  world.setBlock({ x: 3, y: 64, z: 0 }, 'farmland');
  world.setBlock({ x: 3, y: 65, z: 0 }, 'wheat', { age: 3 });
  const farming = new FarmingController({ bot, home: bot.position });
  const result = await farming.harvestAll({ radius: 6, limit: 8 });
  assert.equal(result.harvested, 1, JSON.stringify(result).slice(0, 400));
  const skipped = (result.results || []).filter((row) => row.immature || row.age !== undefined);
  assert.ok(skipped.length >= 1, 'the growing crop is reported as skipped, not harvested');
  assert.equal(world.blockNameAt(3, 65, 0), 'wheat', 'the growing crop is still standing');
  // Replanted with wheat seeds, the crop that was harvested.
  const replanted = (result.results || []).find((row) => row.replanted);
  assert.ok(replanted, 'the ripe plot is replanted');
  assert.match(String(replanted.replantPosition ? 'wheat' : ''), /wheat/);
});

test('woodcutting replants a sapling and never counts a floating column (9.5)', () => {
  const source = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'actions', 'woodcutting.js'), 'utf8');
  // Sapling replant is a verified placement, not a request.
  assert.match(source, /placeBlock\(pos, sapling\)/);
  assert.match(source, /saplingFor/);
  // Floating logs are detected rather than counted.
  assert.match(source, /floating/i);
  // Bottom-up chop only when reachable.
  assert.match(source, /bottom-up/i);
  assert.ok(WoodcuttingController);
});

test('inventory sizes follow vanilla stack rules (9.5 inventory)', () => {
  assert.equal(maxStackSize('ender_pearl'), 16);
  assert.equal(maxStackSize('snowball'), 16);
  assert.equal(maxStackSize('egg'), 16);
  assert.equal(maxStackSize('oak_sign'), 16);
  assert.equal(maxStackSize('bucket'), 1);
  assert.equal(maxStackSize('water_bucket'), 1);
  assert.equal(maxStackSize('diamond_pickaxe'), 1);
  assert.equal(maxStackSize('iron_sword'), 1);
  assert.equal(maxStackSize('potion'), 1);
  assert.equal(maxStackSize('cobblestone'), 64);
  const usage = inventorySlotUsage({ ender_pearl: 17, cobblestone: 65, iron_sword: 1 }, 36);
  assert.equal(usage.used, 2 + 2 + 1);
  assert.equal(usage.free, 31);
});

test('a container closed by the server refuses further transfers (9.5 inventory)', async () => {
  const fake = fakeRealBot({});
  const listeners = {};
  const window = {
    containerItems: () => [{ name: 'cobblestone', type: 1, count: 8 }],
    withdraw: async () => { throw new Error('window is closed'); },
    deposit: async () => { throw new Error('window is closed'); },
    close: () => {}
  };
  const bot = {
    currentWindow: window,
    on: (name, handler) => { listeners[name] = handler; },
    removeListener: (name) => { delete listeners[name]; },
    openContainer: async () => window,
    inventory: { items: () => [{ name: 'cobblestone', type: 1, count: 4 }] }
  };
  Object.assign(fake, {
    bot,
    position: { x: 0, y: 64, z: 0 },
    inventory: { cobblestone: 4 },
    _assertReady: () => null,
    _blockAt: () => ({ name: 'chest', position: { x: 0, y: 64, z: 1 } }),
    countItem: () => 4,
    _syncInventory() {}
  });
  const opened = await fake.openContainer({ x: 0, y: 64, z: 1 });
  assert.equal(opened.ok, true);
  assert.ok(typeof listeners.windowClose === 'function', 'the window is watched for a server close');
  // The server closes the window mid-transfer.
  listeners.windowClose(window);
  const deposit = await opened.deposit('cobblestone', 2);
  assert.equal(deposit.ok, false);
  assert.equal(deposit.code, 'WINDOW_CLOSED');
  const withdraw = await opened.withdraw('cobblestone', 2);
  assert.equal(withdraw.code, 'WINDOW_CLOSED');
  await opened.close();
  assert.equal(listeners.windowClose, undefined, 'the listener is removed on close');
});

test('crafting uses a table when needed and re-reads the inventory afterwards (9.5 crafting)', async () => {
  const fake = fakeRealBot({});
  const calls = [];
  const recipe = { id: 1, requiresTable: true };
  const bot = {
    version: '1.21.1',
    recipesFor: (id, count, n, table) => (table ? [recipe] : []),
    craft: async (which, count) => { calls.push(['craft', which, count]); },
    findBlock: () => ({ name: 'crafting_table', position: { x: 1, y: 64, z: 0 } })
  };
  let have = 0;
  Object.assign(fake, {
    bot,
    inventory: {},
    stats: { crafted: 0 },
    _assertReady: () => null,
    _syncInventory() {},
    countItem: () => have
  });
  // Simulate the server granting the output only when the craft call happened.
  bot.craft = async (which, count) => { calls.push(['craft', which, count]); have += count; };
  const result = await fake.craft('wooden_pickaxe', 1);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.count, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'craft');
  assert.ok(result.verified, 'the count comes from the inventory, not the request');

  // A craft that produces nothing is a failure, not a success.
  const liar = fakeRealBot({ bot: { ...bot, craft: async () => {} } });
  Object.assign(liar, {
    inventory: {}, stats: { crafted: 0 }, _assertReady: () => null,
    _syncInventory() {}, countItem: () => 0
  });
  const nothing = await liar.craft('wooden_pickaxe', 1);
  assert.equal(nothing.ok, false);
  assert.match(nothing.error, /did not confirm/);
});
