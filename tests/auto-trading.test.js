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
  assert.deepEqual(steps.slice(0, 2), ['command', 'strings']);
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

test('a pass with no fisherman fails loudly and still schedules the next attempt', async () => {
  const { bot, actions } = fixture({ withVillager: false });
  const c = clock();
  const auto = trader(bot, actions, c);
  auto.setEnabled(true);
  const result = await auto.runCycle();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_FISHERMAN');
  assert.match(result.error, /no villager/);
  assert.equal(result.nextRunAt, result.at + result.durationMs + 65000);
  assert.equal(auto.status().stats.failed, 1);
  assert.equal(auto.status().lastCode, 'NO_FISHERMAN');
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
