'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AutoTrader } = require('../src/trading/autoTrader');
const { BotActions } = require('../src/actions');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { config } = require('../src/config');

const NAME = 'Bobthechicken';

function clock(start = 5_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
    // The controller polls with `sleep`; advancing the clock is enough because
    // MockBot delivers `/strings` synchronously.
    sleep: async (ms) => { t += Math.max(0, ms); }
  };
}

function fisherman(overrides = {}) {
  return {
    id: 91, kind: 'villager', name: 'villager', type: 'villager',
    profession: 'fisherman',
    position: { x: 3, y: 64, z: 0 },
    trades: [{
      input: { name: 'string', count: 20 },
      output: { name: 'emerald', count: 1 },
      uses: 0, maxUses: 16
    }],
    ...overrides
  };
}

function fixture({ withVillager = true, withChest = true, stringsPerCommand } = {}) {
  const world = new MockWorld({ flat: true });
  const settings = stringsPerCommand ? { stringsPerCommand } : {};
  const bot = new MockBot({ name: NAME, world, speed: 0, ...settings });
  bot.position = { x: 0, y: 64.5, z: 0 };
  if (withVillager) world.entities.push(fisherman());
  if (withChest) world.setBlock({ x: -2, y: 64, z: 0 }, 'chest');
  const actions = new BotActions({ bot, world });
  return { world, bot, actions };
}

function trader(bot, actions, c) {
  return new AutoTrader({
    bot,
    inventory: actions.inventory,
    now: c.now,
    sleep: c.sleep
  });
}

test('auto trading is off by default and its loop shape comes from config', () => {
  assert.equal(config.trading.enabled, false, 'trading must never start by itself');
  assert.equal(config.trading.command, '/strings');
  assert.equal(config.trading.stringItem, 'string');
  assert.equal(config.trading.currencyItem, 'emerald');
  assert.equal(config.trading.intervalMs, 65000, 'the loop waits 65 seconds between passes');
  assert.equal(config.trading.chestRadius, 16);
  const { actions } = fixture();
  const status = actions.trading.status();
  assert.equal(status.enabled, false);
  assert.equal(status.state, 'disabled');
  assert.equal(status.nextRunAt, null);
  assert.equal(status.command, '/strings');
  assert.equal(status.intervalMs, 65000);
});

test('one pass types /strings, sells to the nearest fisherman and banks the emeralds', async () => {
  const { bot, actions } = fixture();
  const c = clock();
  const auto = trader(bot, actions, c);
  const armed = auto.setEnabled(true);
  assert.equal(armed.ok, true);
  assert.equal(armed.enabled, true);
  assert.equal(armed.nextRunAt, c.now(), 'arming runs the first pass immediately');

  const result = await auto.runCycle();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'TRADED');
  assert.equal(result.emeraldsEarned, 1);
  assert.equal(result.emeraldsDeposited, 1);
  assert.equal(result.villager.profession, 'fisherman');
  assert.deepEqual(result.chest, { x: -2, y: 64, z: 0 });
  assert.equal(bot.countItem('emerald'), 0, 'the emeralds left the inventory');

  const steps = result.steps.map((step) => step.name);
  // The pass looks before it types: a scan first, then the command.
  assert.deepEqual(steps.slice(0, 3), ['villagers', 'command', 'strings']);
  assert.ok(steps.includes('traded'));
  assert.ok(steps.includes('deposited'));
  // One /strings grant is smaller than a fisherman price, so the pass asks again.
  assert.ok(result.stringsRequested >= 1);
  assert.ok(result.stringsReceived >= 20);

  // The chest really holds the emeralds, not just the response.
  const chest = await bot.openContainer({ x: -2, y: 64, z: 0 });
  assert.equal(chest.ok, true);
  assert.equal(chest.items().emerald, 1);
  await chest.close();

  assert.equal(result.nextRunAt, result.at + (result.durationMs || 0) + 65000 - (c.now() - (result.at + result.durationMs)));
  const status = auto.status();
  assert.equal(status.state, 'cooldown');
  assert.equal(status.waitMs, 65000);
  assert.equal(status.stats.completed, 1);
  assert.equal(status.stats.trades, 1);
});

test('the loop waits the full interval before the next pass and stops when disarmed', async () => {
  const { bot, actions } = fixture();
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const first = await auto.runCycle();
  assert.equal(first.ok, true, JSON.stringify(first));

  const early = await auto.runCycle();
  assert.equal(early.skipped, 'cooldown');
  assert.equal(early.nextRunAt, first.nextRunAt);
  assert.equal(early.waitMs, 65000);

  c.advance(64999);
  assert.equal((await auto.runCycle()).skipped, 'cooldown', 'the wait is not 64 seconds');
  c.advance(1);
  const second = await auto.runCycle();
  assert.notEqual(second.skipped, 'cooldown', '65 seconds later the next pass starts');
  assert.equal(second.nextRunAt, second.at + second.durationMs + 65000);

  const off = auto.setEnabled(false);
  assert.equal(off.enabled, false);
  assert.equal(off.nextRunAt, null);
  assert.equal((await auto.runCycle()).skipped, 'disabled', 'a disarmed trader never trades');
});

test('a pass that can see nothing reports NO_ENTITIES without typing the command', async () => {
  const { bot, actions } = fixture({ withVillager: false });
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const result = await auto.runCycle();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_ENTITIES');
  assert.match(result.error, /sees no entities within 64 blocks/);
  assert.equal(result.stringsRequested, 0, 'nothing to trade with: the command is not typed');
  assert.equal(bot.countItem('string'), 0);
  assert.equal(result.nextRunAt, result.at + result.durationMs + 65000);
  assert.equal(auto.status().stats.failed, 1);
  assert.equal(auto.status().lastCode, 'NO_ENTITIES');
});

test('entities that are not villagers report NO_VILLAGERS and name what was seen', async () => {
  const { world, bot, actions } = fixture({ withVillager: false });
  world.entities.push({ id: 12, kind: 'cow', name: 'cow', type: 'cow', position: { x: 4, y: 64, z: 0 } });
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const result = await auto.runCycle();
  assert.equal(result.code, 'NO_VILLAGERS');
  assert.match(result.error, /sees 1 entities within 64 blocks/);
  assert.match(result.error, /1x cow/);
  assert.equal(result.stringsRequested, 0);
});

test('a villager outside the trade radius is reported with its distance', async () => {
  // Search radius is 64, trade radius 32: this is a "walk closer or raise the
  // radius" problem, not a "there is no villager" problem.
  const { world, bot, actions } = fixture({ withVillager: false });
  world.entities.push(fisherman({ position: { x: 40, y: 64, z: 0 } }));
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const result = await auto.runCycle();
  assert.equal(result.code, 'NO_FISHERMAN');
  assert.match(result.error, /nearest villager is 40 blocks away/);
  assert.match(result.error, /32-block trade radius/);
  assert.equal(result.scan.villagers, 1);
  assert.equal(result.scan.nearestVillager.distance, 40);
  assert.equal(result.stringsRequested, 0);
  assert.equal(auto.status().scan.villagers, 1, 'the status keeps the last scan for the dashboard');
});

test('a pass with no chest keeps the emeralds and reports NO_CHEST', async () => {
  const { bot, actions } = fixture({ withChest: false });
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const result = await auto.runCycle();
  assert.equal(result.ok, true, 'the trade itself succeeded');
  assert.equal(result.partial, true);
  assert.equal(result.code, 'NO_CHEST');
  assert.equal(result.emeraldsEarned, 1);
  assert.equal(result.emeraldsDeposited, 0);
  assert.equal(bot.countItem('emerald'), 1, 'unbanked emeralds stay in the inventory');
});

test('scan lists what the client can see, with namespaces and both villager kinds', async () => {
  const { world, bot, actions } = fixture({ withVillager: false });
  // 1.21+ names can arrive namespaced; the trader must normalise them.
  world.entities.push({ id: 5, kind: 'mob', name: 'minecraft:villager', type: 'minecraft:villager', position: { x: 6, y: 64, z: 0 } });
  world.entities.push({ id: 6, kind: 'Passive mobs', type: 'mob', name: 'wandering_trader', position: { x: 9, y: 64, z: 0 } });
  world.entities.push({ id: 7, kind: 'mob', name: 'zombie', type: 'mob', hostile: true, position: { x: 2, y: 64, z: 0 } });
  const c = clock();
  const auto = trader(bot, actions, c);
  const scan = auto.scan(32);
  assert.equal(scan.entities, 3);
  const names = scan.villagers.map((row) => row.name).sort();
  assert.deepEqual(names, ['minecraft:villager', 'wandering_trader']);
  assert.equal(scan.nearest.name, 'minecraft:villager');
  assert.equal(Math.round(scan.nearest.distance), 6);
  assert.equal(scan.villagers.every((row) => row.villager === true), true);
});

test('the trade command arms, reports and disarms the fleet', async () => {
  const { createRuntime } = require('./support/fleet');
  const runtime = await createRuntime({ simulate: true, connect: false, dashboard: false });
  try {
    await runtime.init();
    const status = await runtime.commands.execute('trade status', { source: 'cli' });
    assert.equal(status.ok, true, JSON.stringify(status.result));
    assert.equal(status.result.command, '/strings');
    assert.equal(status.result.intervalSeconds, 65);
    assert.equal(status.result.enabled, 0, 'trading starts disarmed');
    assert.equal(status.result.results[0].bot, 'Bobthechicken');

    const on = await runtime.commands.execute('trade on', { source: 'cli' });
    assert.equal(on.ok, true, JSON.stringify(on.result));
    assert.equal(on.result.enabled, runtime.bots.size);
    assert.ok(on.result.nextRunAt, 'arming schedules the first pass');
    const controller = runtime.actions.get('Bobthechicken').trading;
    assert.equal(controller.enabled, true);
    assert.equal(runtime.actions.get('Bobthechicken').status().trading.enabled, true, 'the per-bot status exposes trading');

    const typo = await runtime.commands.execute('trade bunk', { source: 'cli' });
    assert.equal(typo.ok, false);
    assert.match(typo.result.error, /unknown trade action 'bunk'/, 'a bad action must not be reported as an unknown bot');
    assert.match(typo.result.error, /status, on, off, run, scan/);
    const bareBot = await runtime.commands.execute('trade Bobthechicken', { source: 'cli' });
    assert.equal(bareBot.ok, true);
    assert.equal(bareBot.result.action, 'status', 'a bare bot name is a status query');

    const off = await runtime.commands.execute('trade off', { source: 'cli' });
    assert.equal(off.ok, true);
    assert.equal(off.result.enabled, 0);
    assert.equal(controller.enabled, false);
    assert.equal(controller.nextRunAt, null);

    // One pass on demand: it runs even while disarmed and does not arm the loop.
    const run = await runtime.commands.execute('trade run', { source: 'cli' });
    assert.equal(run.result.action, 'run');
    assert.equal(run.result.results.length, runtime.bots.size);
    assert.equal(controller.enabled, false, 'a debugging pass never arms the loop');
    assert.equal(controller.nextRunAt, null);

    const unknown = await runtime.commands.execute('trade on Ghost', { source: 'cli' });
    assert.equal(unknown.ok, false);
    // The argument schema rejects an unknown bot name before it reaches a bot.
    assert.equal(typeof unknown.result.code, 'string');
  } finally {
    await runtime.shutdown('auto trading command test');
  }
});

test('a stall-paused walk is retried instead of failing the pass', async () => {
  const { bot, actions } = fixture();
  const realGoTo = bot.goTo.bind(bot);
  let attempts = 0;
  bot.goTo = async (pos, opts) => {
    attempts += 1;
    if (attempts <= 2) return { ok: false, stalled: true, error: 'movement paused while resynchronising after a client stall' };
    return realGoTo(pos, opts);
  };
  const auto = new AutoTrader({ bot, inventory: actions.inventory, sleep: async () => {} });
  auto.setEnabled(true);
  const result = await auto.runCycle({ force: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'TRADED', JSON.stringify(result));
  assert.equal(result.steps.filter((step) => step.name === 'approach-retry').length, 2, 'the walk was retried twice');
  assert.ok(attempts >= 3, `the villager was approached again (${attempts} goTo calls)`);
});

test('a walk that never recovers reports MOVE_PAUSED and retries soon', async () => {
  const { bot, actions } = fixture();
  bot.goTo = async () => ({ ok: false, stalled: true, error: 'movement paused while resynchronising after a client stall' });
  const auto = new AutoTrader({ bot, inventory: actions.inventory, sleep: async () => {} });
  auto.setEnabled(true);
  const result = await auto.runCycle({ force: true });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'MOVE_PAUSED', JSON.stringify(result));
  assert.match(result.error, /could not reach/);
  assert.equal(result.retry, true);
  assert.ok(result.nextRunAt - auto.now() <= auto.retryMs + 5, 'a transient failure retries on the short backoff');
  assert.equal(result.trades, 0);
});

test('a recovering bot defers the pass instead of reporting a trade failure', async () => {
  const { bot, actions } = fixture();
  const auto = new AutoTrader({ bot, inventory: actions.inventory, sleep: async () => {}, recovery: { state: 'RECOVERING' } });
  auto.setEnabled(true);
  const result = await auto.runCycle({ force: true });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'BOT_RECOVERING', JSON.stringify(result));
  assert.match(result.error, /recovery is RECOVERING/);
  assert.equal(result.retry, true);
  assert.equal(result.stringsRequested, 0, 'nothing is typed while the bot is recovering');
});

test('the operator loop trades and banks through the command surface', async () => {
  const { createRuntime } = require('./support/fleet');
  const runtime = await createRuntime({ simulate: true, connect: false, dashboard: false });
  try {
    await runtime.init();
    const bot = runtime.bots.get('Bobthechicken');
    const feet = { x: Math.floor(bot.position.x), y: Math.floor(bot.position.y), z: Math.floor(bot.position.z) };
    runtime.world.setBlock({ x: feet.x + 2, y: feet.y, z: feet.z }, 'chest');
    runtime.world.entities.push({
      id: 91, kind: 'villager', name: 'villager', type: 'villager', profession: 'fisherman',
      position: { x: feet.x - 2, y: feet.y, z: feet.z },
      trades: [{ input: { name: 'string', count: 20 }, output: { name: 'emerald', count: 1 }, uses: 0, maxUses: 16 }]
    });

    const run = await runtime.commands.execute('trade run', { source: 'cli' });
    assert.equal(run.ok, true, JSON.stringify(run.result));
    const pass = run.result.results[0];
    assert.equal(pass.code, 'TRADED', JSON.stringify(pass));
    assert.ok(pass.trades >= 1, 'a trade was counted');
    assert.ok(pass.emeraldsEarned >= 1, 'emeralds were earned');
    assert.equal(pass.emeraldsDeposited, pass.emeraldsEarned, 'every emerald reached the chest');
    assert.ok(pass.chest, 'the chest position is reported');
    assert.equal(bot.countItem('emerald'), 0, 'nothing is left in the inventory');
  } finally {
    await runtime.shutdown('trade run integration');
  }
});

test('trade scan reports what each bot can see and touches nothing', async () => {
  const { createRuntime } = require('./support/fleet');
  const runtime = await createRuntime({ simulate: true, connect: false, dashboard: false });
  try {
    await runtime.init();
    const scan = await runtime.commands.execute('trade scan', { source: 'cli' });
    assert.equal(scan.ok, true, JSON.stringify(scan.result));
    assert.equal(scan.result.action, 'scan');
    assert.equal(scan.result.results.length, runtime.bots.size);
    const row = scan.result.results[0];
    assert.equal(row.radius, config.trading.searchRadius);
    assert.equal(row.tradeRadius, config.trading.villagerRadius);
    assert.equal(typeof row.entities, 'number');
    assert.ok(Array.isArray(row.villagers));
    // Read-only: no string was requested and no window was opened.
    assert.equal(runtime.actions.get('Bobthechicken').trading.strings(), 0);
    assert.equal(runtime.actions.get('Bobthechicken').trading.enabled, false);
  } finally {
    await runtime.shutdown('trade scan test');
  }
});

test('a deposit that reports success without moving an item is not banked', async () => {
  const { bot, actions } = fixture({ withVillager: false, withChest: true });
  bot.addItem('emerald', 2);
  // An adapter that lies: it claims a full deposit and leaves the inventory
  // untouched. Nothing may be added to the cycle's totals.
  const liar = { deposit: async () => ({ ok: true, count: 2 }) };
  const auto = new AutoTrader({ bot, inventory: liar });
  // These two emeralds were earned by an earlier pass; only earned emeralds are
  // ever banked (BUG-30).
  auto.pendingBank = 2;
  const cycle = { steps: [], emeraldsDeposited: 0, backlogDeposited: 0, chest: null };
  const result = await auto._deposit(cycle);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'DEPOSIT_UNVERIFIED', JSON.stringify(result));
  assert.match(result.error, /no emerald left the inventory/);
  assert.equal(cycle.emeraldsDeposited, 0);
  assert.equal(cycle.chest, null);
  assert.equal(bot.countItem('emerald'), 2, 'the emeralds are still in the inventory');
});

test('an unsupported adapter reports TRADE_UNSUPPORTED instead of pretending', async () => {
  const { bot, world } = fixture();
  const villager = world.entities.find((entity) => entity.id === 91);
  const result = await bot.openVillager(villager);
  assert.equal(result.ok, true, 'MockBot implements the primitive');
  await result.close();
  const { BotAdapter } = require('../src/bot/adapter');
  const stub = Object.create(BotAdapter.prototype);
  const unsupported = await stub.openVillager({});
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'TRADE_UNSUPPORTED');
});
