'use strict';

/**
 * Regression tests for the part-II auto-trading fixes (BUG-27…BUG-31, BUG-55).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { AutoTrader } = require('../src/trading/autoTrader');
const { BotActions } = require('../src/actions');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');

const NAME = 'Bobthechicken';

function clock(start = 5_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
    sleep: async (ms) => { t += Math.max(0, ms); }
  };
}

function fisherman(overrides = {}) {
  return {
    id: 91, kind: 'villager', name: 'villager', type: 'villager',
    profession: 'fisherman',
    position: { x: 3, y: 64, z: 0 },
    trades: [{ input: { name: 'string', count: 20 }, output: { name: 'emerald', count: 1 }, uses: 0, maxUses: 16 }],
    ...overrides
  };
}

function fixture({ withVillager = true, withChest = true, stringsPerCommand } = {}) {
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: NAME, world, speed: 0, ...(stringsPerCommand === undefined ? {} : { stringsPerCommand }) });
  bot.position = { x: 0, y: 64.5, z: 0 };
  if (withVillager) world.entities.push(fisherman());
  if (withChest) world.setBlock({ x: -2, y: 64, z: 0 }, 'chest');
  const actions = new BotActions({ bot, world });
  return { world, bot, actions };
}

function trader(bot, actions, c) {
  return new AutoTrader({ bot, inventory: actions.inventory, now: c.now, sleep: c.sleep });
}

test('an exhausted offer is not traded even when `disabled` is missing (BUG-27)', async () => {
  const { bot, actions } = fixture();
  const c = clock();
  const auto = trader(bot, actions, c);
  bot.addItem('string', 400);
  const original = bot.openVillager.bind(bot);
  let tradeCalls = 0;
  bot.openVillager = async (entity) => {
    const window = await original(entity);
    // ViaVersion-style trade rows: uses === maxUses, disabled undefined.
    window.trades = window.trades.map((row) => ({
      index: row.index,
      input: { ...row.input },
      output: { ...row.output },
      uses: row.maxUses,
      maxUses: row.maxUses,
      disabled: undefined
    }));
    const inner = window.trade;
    window.trade = async (...args) => { tradeCalls += 1; return inner(...args); };
    return window;
  };
  auto.setEnabled(true);
  const result = await auto.runCycle({ force: true });
  assert.equal(result.code, 'TRADE_EXHAUSTED', JSON.stringify(result));
  assert.equal(tradeCalls, 0, 'a locked offer is never traded');
  assert.equal(bot.countItem('emerald'), 0);
});

test('an open offer with no use cap still uses the per-cycle cap (BUG-27)', async () => {
  const { bot, actions } = fixture();
  const c = clock();
  const auto = trader(bot, actions, c);
  bot.addItem('string', 400);
  const original = bot.openVillager.bind(bot);
  bot.openVillager = async (entity) => {
    const window = await original(entity);
    window.trades = window.trades.map((row) => ({
      index: row.index, input: { ...row.input }, output: { ...row.output },
      uses: 0, maxUses: 0, disabled: false
    }));
    return window;
  };
  auto.setEnabled(true);
  const result = await auto.runCycle({ force: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.trades >= 1 && result.trades <= auto.maxTradesPerCycle, `trades=${result.trades}`);
});

test('a partial chest hands the remainder to the next chest (BUG-28)', async () => {
  const { world, bot, actions } = fixture();
  world.setBlock({ x: -4, y: 64, z: 0 }, 'chest');
  const c = clock();
  const auto = trader(bot, actions, c);
  bot.addItem('emerald', 12);
  auto.pendingBank = 12;
  const calls = [];
  auto.inventory = {
    deposit: async (item, count, position) => {
      const take = position.x === -2 ? 5 : 7;
      calls.push({ x: position.x, count });
      bot.removeItem('emerald', Math.min(take, count));
      return { ok: true, count: Math.min(take, count) };
    }
  };
  const cycle = { steps: [], emeraldsDeposited: 0, backlogDeposited: 0, chest: null };
  const result = await auto._deposit(cycle);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.count, 12, 'one pass banks everything two chests can take');
  assert.equal(calls.length, 2, 'both chests were tried');
  assert.equal(bot.countItem('emerald'), 0);
  assert.equal(cycle.emeraldsDeposited, 12);
  assert.equal(auto.pendingBank, 0);
});

test('stopping an idle trader is a no-op, not an error (BUG-29)', () => {
  const { bot, actions } = fixture();
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const result = auto.stop('operator');
  assert.equal(result.ok, true);
  assert.equal(result.stopped, false);
  assert.equal(result.reason, 'not running');
  assert.equal(auto.lastError, null, 'an idle stop must not look like a failure');
  // A running pass is still cancellable.
  auto.running = true;
  const live = auto.stop('operator');
  assert.equal(live.stopped, true);
  assert.equal(auto.stopRequested, true);
  assert.equal(auto.lastError, 'operator');
});

test("the operator's own emeralds are not banked as trading income (BUG-30)", async () => {
  const { bot, actions } = fixture({ withVillager: false });
  const c = clock();
  const auto = trader(bot, actions, c);
  bot.addItem('emerald', 5);
  auto.setEnabled(true);
  await auto.runCycle({ force: true });
  assert.equal(bot.countItem('emerald'), 5, 'unearned emeralds stay in the inventory');
  assert.equal(auto.stats.emeraldsDeposited, 0);

  // Previously earned, not yet banked: banked, but counted as backlog.
  auto.pendingBank = 3;
  await auto.runCycle({ force: true });
  assert.equal(auto.stats.backlogDeposited, 3);
  assert.equal(auto.stats.emeraldsDeposited, 0, 'a backlog deposit is not this pass yield');
  assert.equal(bot.countItem('emerald'), 2);
  assert.equal(auto.pendingBank, 0);
});

test('/strings backs off exponentially and caps at 15 minutes (BUG-31)', async () => {
  const { bot, actions } = fixture();
  const c = clock();
  const auto = trader(bot, actions, c);
  // A server that accepts the command and delivers nothing.
  bot.chat = async () => ({ ok: true });
  auto.setEnabled(true);
  const waits = [];
  for (let pass = 0; pass < 6; pass++) {
    const result = await auto.runCycle({ force: true });
    assert.equal(result.code, 'STRINGS_NOT_DELIVERED', JSON.stringify(result));
    waits.push(result.waitMs ?? (result.nextRunAt - c.now()));
    c.advance(waits.at(-1));
  }
  assert.deepEqual(waits.slice(0, 3), [65000, 130000, 260000]);
  assert.ok(waits[4] >= 15 * 60 * 1000, `capped at 15 minutes, got ${waits[4]}`);
  assert.ok(waits.every((wait, index) => index === 0 || wait >= waits[index - 1]), 'the wait never shrinks');

  // A delivered grant resets the back-off.
  auto.stringFailStreak = 4;
  bot.addItem('string', 20);
  const recovered = await auto.runCycle({ force: true });
  assert.equal(auto.stringFailStreak, 0, `a successful pass resets the streak (${recovered.code})`);
});

test('a deposit holds its container lease through a slow transfer (BUG-55)', async () => {
  const { bot, actions } = fixture();
  bot.addItem('emerald', 2);
  const auto = trader(bot, actions, clock());
  const leases = actions.inventory.containerLeases;
  const renew = leases.renew.bind(leases);
  let renewed = 0;
  leases.renew = (...args) => { renewed += 1; return renew(...args); };
  // Short TTL (600ms -> renew every 200ms) and a transfer that outlives it.
  const originalTtl = leases.ttlMs;
  leases.ttlMs = 600;
  const originalOpen = bot.openContainer.bind(bot);
  bot.openContainer = async (position) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    return originalOpen(position);
  };
  try {
    const result = await actions.inventory.deposit('emerald', 2, { x: -2, y: 64, z: 0 });
    assert.equal(result.ok, true, JSON.stringify(result));
  } finally {
    leases.ttlMs = originalTtl;
    bot.openContainer = originalOpen;
    leases.renew = renew;
  }
  assert.ok(renewed >= 1, `the lease must be renewed during a slow deposit (renewed=${renewed})`);
  assert.equal(auto.pendingBank, 0);
});
