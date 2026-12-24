'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { InventoryManager } = require('../src/actions/inventory');
const { ResourceLedger } = require('../src/team/resourceLedger');
const { BotActions } = require('../src/actions');
const { TaskBoard } = require('../src/team/taskBoard');
const { ExcavationExecutor } = require('../src/excavate/executor');

function workBot(world, home, inventory, position = { x: 20, y: home.y, z: 20 }) {
  const bot = new MockBot({ name: '10101000', world, inventory, position });
  return { bot, inventory: new InventoryManager({ bot, ledger: new ResourceLedger({ now: () => 1000 }), home }) };
}

const SURPLUS = { iron_pickaxe: 1, bread: 16, torch: 32, oak_planks: 16, cobblestone: 64 * 27, dirt: 64 * 4 };

test('inventory pressure starts before the final slot is gone', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const below = workBot(world, home, { cobblestone: 64 * 27, dirt: 64 * 3 });
  assert.equal(below.inventory.slots().used, 30);
  assert.equal(below.inventory.shouldOffload(), false, '30/36 slots is not yet the configured pressure point');
  assert.equal((await below.inventory.makeRoomAtHome({ home })).attempted, false);

  const at = workBot(world, home, { cobblestone: 64 * 31, dirt: 64 });
  assert.equal(at.inventory.slots().used, 32);
  const pressure = at.inventory.pressure();
  assert.equal(pressure.pressure, true);
  assert.equal(pressure.freeSlots, 4);
  assert.equal(pressure.triggerFreeSlots, 4);
  assert.ok(pressure.ratio >= 0.88);
});

test('a full bot deposits into a nearby barrel, not only a double chest', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  const barrel = { x: 18, y: work.y, z: 20 };
  world.setBlock(barrel, 'barrel', {});
  const { bot, inventory } = workBot(world, home, SURPLUS, work);

  const report = await inventory.makeRoomAtHome({ home, resumeAt: work, reason: 'pressure' });

  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.nearbyChest, true);
  assert.equal(report.doubleChest, false);
  assert.equal(report.nearbyContainer.name, 'barrel');
  assert.equal(report.nearbyContainer.capacity, 27);
  assert.equal(report.placed.length, 0);
  assert.ok(report.deposit.moved > 0);
  assert.equal(report.deposit.verified, true);
  assert.equal(bot.countItem('iron_pickaxe'), 1);
  assert.equal(bot.countItem('bread'), 16);
  assert.ok(bot.inventorySlots().free > 0);
  const window = await bot.openContainer(barrel);
  assert.ok(Object.values(window.items()).reduce((sum, count) => sum + count, 0) > 0);
  await window.close();
});

test('a nearby shulker box is valid storage too', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  const shulker = { x: 22, y: work.y, z: 20 };
  world.setBlock(shulker, 'shulker_box', {});
  const { inventory } = workBot(world, home, SURPLUS, work);

  const report = await inventory.makeRoomAtHome({ home, resumeAt: work });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.nearbyChest, true);
  assert.equal(report.nearbyContainer.name, 'shulker_box');
  assert.ok(report.deposit.moved > 0);
});

test('a full nearby chest is skipped and the next nearby container is used', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  const full = { x: 18, y: work.y, z: 20 };
  const empty = { x: 22, y: work.y, z: 20 };
  world.setBlock(full, 'chest', {});
  world.setBlock(empty, 'chest', {});
  const { bot, inventory } = workBot(world, home, SURPLUS, work);
  bot.containers.set(bot._chestStorageKey(full), { cobblestone: 64 * 27 });

  const report = await inventory.makeRoomAtHome({ home, resumeAt: work });

  assert.equal(report.ok, true, JSON.stringify(report));
  assert.equal(report.nearbyChest, true);
  assert.equal(report.storage.positions[0].x, empty.x, 'the verified storage is the empty chest');
  assert.equal(report.nearbyAttempts[0].moved, 0);
  assert.equal(report.nearbyAttempts[0].error, 'container is full');
  assert.ok(report.nearbyAttempts.some((attempt) => attempt.moved > 0));
  assert.equal(bot.countItem('cobblestone'), 0);
});

test('the overflow summary exposes the pressure trigger and real container type', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  world.setBlock({ x: 18, y: work.y, z: work.z }, 'barrel', {});
  world.setBlock({ x: 22, y: work.y, z: work.z }, 'barrel', {});
  const { bot, inventory } = workBot(world, home, SURPLUS, work);

  await inventory.makeRoomAtHome({ home, resumeAt: work });
  const snapshot = inventory.snapshot();
  assert.equal(snapshot.overflow.strategy, 'nearby-container');
  assert.deepEqual(snapshot.overflow.containers.sort(), ['barrel', 'chest', 'shulker_box', 'trapped_chest']);
  assert.equal(snapshot.overflow.triggerFreeSlots, 4);
  assert.ok(snapshot.overflow.scan.last, 'a real storage scan must publish diagnostics');
  assert.ok(snapshot.overflow.scan.last.found >= 1);
  assert.equal(typeof snapshot.overflow.scan.last.truncated, 'boolean');
  assert.ok(Math.abs(snapshot.overflow.scan.last.center.x - work.x) <= 8);
  assert.equal(snapshot.overflow.last.nearbyChest, true);
  assert.equal(snapshot.overflow.last.verified, true);
  assert.equal(snapshot.pressure.pressure, false, 'the run must leave the bot below the pressure threshold');
  assert.equal(bot.countItem('cobblestone'), 0);
  assert.equal(bot.countItem('iron_pickaxe'), 1);
});

test('a resource task offloads at 32/36 slots instead of waiting for the last slot', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  world.setBlock({ x: 18, y: work.y, z: work.z }, 'barrel', {});
  const bot = new MockBot({
    name: '10101000', world, position: work,
    inventory: { iron_pickaxe: 1, bread: 16, torch: 32, cobblestone: 64 * 28, dirt: 64 }
  });
  const board = new TaskBoard({ now: () => Date.now() });
  const actions = new BotActions({ bot, taskBoard: board, home, ledger: new ResourceLedger({ now: () => 1000 }) });
  const task = board.addTask({ type: 'MINE_BLOCK', params: { block: 'stone' }, units: { target: 10 } }).task;
  assert.equal(board.claim(task.id, bot.name).ok, true);
  let performed = 0;
  actions.performTask = async () => { performed++; return { ok: true, verified: true, quantity: 10, mined: 10 }; };
  const coordinator = { getAssignment: () => ({ taskId: task.id }), clearAssignment: () => {} };

  const result = await actions.step({ coordinator });

  assert.equal(result.storing, true, JSON.stringify(result));
  assert.equal(result.pending, true);
  assert.equal(performed, 0);
  assert.equal(result.storage.pressure.reason, 'low-free-slots');
  assert.ok(bot.inventorySlots().free > 4, 'the barrel must free more than the trigger reserve');
  assert.equal(board.getTask(task.id).claimedBy, bot.name, 'storage must not drop the task claim');
});

test('excavation uses slot pressure rather than waiting for a completely full inventory', () => {
  const executor = new ExcavationExecutor({
    botName: 'A',
    bot: { isInventoryFull: () => false },
    plan: {},
    region: { id: 'r1', min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    inventoryCheck: () => true
  });
  assert.equal(executor._shouldOffload(), true);
  const idle = new ExcavationExecutor({
    botName: 'A',
    bot: { isInventoryFull: () => false },
    plan: {},
    region: { id: 'r1', min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    inventoryCheck: () => false
  });
  assert.equal(idle._shouldOffload(), false);
  const legacy = new ExcavationExecutor({
    botName: 'A',
    bot: { isInventoryFull: () => true },
    plan: {},
    region: { id: 'r1', min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } }
  });
  assert.equal(legacy._shouldOffload(), true, 'the adapter contract still works without the check');
});

test('an acknowledged but unverified transfer is never reported as storage success', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  world.setBlock({ x: 21, y: work.y, z: work.z }, 'barrel', {});
  const bot = new MockBot({
    name: '10101000', world, position: work,
    inventory: { iron_pickaxe: 1, bread: 16, torch: 32, cobblestone: 64 * 31, dirt: 64 }
  });
  const inventory = new InventoryManager({ bot, ledger: new ResourceLedger({ now: () => 1000 }), home });
  const before = bot.countItem('cobblestone');
  // The window acknowledges every deposit but never changes either side.
  bot.openContainer = async () => ({
    ok: true,
    items: () => ({}),
    deposit: async (name, count) => ({ ok: true, count }),
    close: async () => ({ ok: true })
  });

  const direct = await inventory._depositSurplusAt({ x: 21, y: work.y, z: work.z });
  assert.equal(direct.ok, false);
  assert.equal(direct.verified, false);
  assert.equal(direct.code, 'DEPOSIT_UNVERIFIED');
  assert.ok(direct.verification.some((row) => row.code === 'INVENTORY_NOT_REDUCED'));
  assert.equal(bot.countItem('cobblestone'), before);

  const report = await inventory.makeRoomAtHome({ home, resumeAt: work, reason: 'verification test' });
  assert.equal(report.ok, false, JSON.stringify(report));
  assert.equal(report.code, 'DEPOSIT_UNVERIFIED');
  assert.equal(report.storage, null, 'unverified storage must not be registered');
  assert.equal(report.resumed, false);
  assert.equal(bot.countItem('cobblestone'), before, 'no item may be silently lost');
  assert.equal(inventory.status().overflow.last.ok, false);
});

test('a full inventory refuses block mining and chopping instead of losing the drops', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const work = { x: 20, y: home.y, z: 20 };
  // 36 occupied slots, none of them junk the bot is allowed to throw away:
  // 34 full stacks of cobblestone plus the two tools mining and chopping need.
  const bot = new MockBot({
    name: '10101000', world, position: work,
    inventory: { cobblestone: 64 * 34, iron_pickaxe: 1, iron_axe: 1 }
  });
  const slots = bot.inventorySlots();
  assert.equal(slots.free, 0, `fixture must fill the inventory, got ${JSON.stringify(slots)}`);
  const actions = new BotActions({ bot, taskBoard: new TaskBoard({ now: () => Date.now() }), home, ledger: new ResourceLedger({ now: () => 1000 }) });

  const mined = await actions.mining.mineBlocks({ block: 'stone', limit: 4 });
  assert.equal(mined.mined, 0, 'a drop that cannot be held is not a mined block');
  assert.equal(mined.code, 'INVENTORY_FULL', JSON.stringify(mined).slice(0, 300));
  assert.match(String(mined.error), /inventory is full/i);
  assert.ok(mined.results.some((row) => row.code === 'INVENTORY_FULL'));

  const chopped = await actions.woodcutting.tick({ maxTrees: 1 });
  assert.equal(chopped.chopped, 0);
  assert.equal(chopped.code, 'INVENTORY_FULL', JSON.stringify(chopped).slice(0, 300));
  assert.match(String(chopped.error), /inventory is full/i);
  assert.equal(bot.inventorySlots().free, 0, 'nothing was freed and nothing overflowed');
});
