'use strict';

/**
 * The mock fleet proves the loop's logic. These tests prove the *live* adapter
 * path: RealBot.openVillager() -> mineflayer window.trade() -> inventory
 * re-read -> RealBot.openContainer() -> measured deposit.
 *
 * They exist because the first live pass reported
 * `TRADE_UNVERIFIED — the villager accepted 16 trade(s) but no emerald reached
 * the inventory`. The cause was that RealBot read its inventory immediately
 * after window.trade() resolved: the trade response and the slot updates that
 * carry the emeralds are different packets, so a successful trade looked like a
 * lie. A fake mineflayer client reproduces that ordering here.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { RealBot } = require('../src/bot/realBot');
const { InventoryManager } = require('../src/actions/inventory');
const { AutoTrader } = require('../src/trading/autoTrader');
const { Logger } = require('../src/logger');

const TYPES = { string: 287, emerald: 388 };
const NAMES = Object.fromEntries(Object.entries(TYPES).map(([name, type]) => [type, name]));

function makeInventory() {
  const slots = new Array(46).fill(null);
  return {
    slots,
    items() { return slots.filter((item, index) => item && index >= 9 && index <= 44); },
    add(name, count) {
      let rest = count;
      for (let i = 9; i <= 44 && rest > 0; i++) {
        const item = slots[i];
        if (item && item.name === name && item.count < 64) {
          const put = Math.min(64 - item.count, rest);
          item.count += put;
          rest -= put;
        }
      }
      for (let i = 9; i <= 44 && rest > 0; i++) {
        if (!slots[i]) {
          const put = Math.min(64, rest);
          slots[i] = { name, count: put, type: TYPES[name] || 0 };
          rest -= put;
        }
      }
      if (rest > 0) throw new Error('inventory full');
    },
    count(name) { return slots.reduce((sum, item) => sum + (item && item.name === name ? item.count : 0), 0); },
    remove(name, count) {
      let rest = count;
      for (let i = 44; i >= 9 && rest > 0; i--) {
        const item = slots[i];
        if (!item || item.name !== name) continue;
        const take = Math.min(item.count, rest);
        item.count -= take;
        rest -= take;
        if (item.count === 0) slots[i] = null;
      }
      if (rest > 0) throw new Error(`not enough ${name} (missing ${rest})`);
    }
  };
}

/**
 * A villager that buys 20 string for 1 emerald. `trade()` mutates the shared
 * inventory before resolving, exactly like a server applying the trade.
 */
function villagerWindow(inventory, { uses = 0, maxUses = 12 } = {}) {
  const trades = [{
    inputItem1: { name: 'string', count: 20, type: TYPES.string },
    inputItem2: null,
    hasItem2: false,
    outputItem: { name: 'emerald', count: 1, type: TYPES.emerald },
    realPrice: 20,
    nbTradeUses: uses,
    maximumNbTradeUses: maxUses,
    tradeDisabled: false
  }];
  return {
    trades,
    trade: async (index, count) => {
      const trade = trades[index];
      if (trade.nbTradeUses + count > trade.maximumNbTradeUses) throw new Error('trade limit reached');
      inventory.remove('string', trade.realPrice * count);
      inventory.add('emerald', trade.outputItem.count * count);
      trade.nbTradeUses += count;
    },
    close: async () => {}
  };
}

/**
 * A chest window. `honest: false` models a server that answers the click
 * without moving anything: the requested count is reported but the inventory
 * does not change.
 */
function chestWindow(inventory, store, { honest = true } = {}) {
  return {
    containerItems: () => Object.entries(store).map(([name, count]) => ({ name, count, type: TYPES[name] || 0 })),
    deposit: async (type, metadata, count) => {
      if (!honest) return;
      const name = NAMES[type];
      inventory.remove(name, count);
      store[name] = (store[name] || 0) + count;
    },
    withdraw: async () => { throw new Error('not used'); },
    close: async () => {}
  };
}

function liveBot({ inventory, store, chestAt = { x: -2, y: 64, z: 0 }, villager, honest = true, window: villagerOverride = null }) {
  const chestBlock = { name: 'chest', position: { ...chestAt }, boundingBox: 'block' };
  const fake = {
    entity: { position: { x: 0, y: 64.5, z: 0 } },
    health: 20,
    inventory,
    entities: { 91: { id: 91, name: 'villager', type: 'mob', position: { x: 2, y: 64, z: 0 }, kind: 'villager' } },
    world: {
      // The container scan asks the world index first; one chest is enough.
      findBlocks: () => [{ x: chestAt.x, y: chestAt.y, z: chestAt.z }]
    },
    blockAt: (vec) => (Math.floor(vec.x) === chestAt.x && Math.floor(vec.y) === chestAt.y && Math.floor(vec.z) === chestAt.z ? chestBlock : null),
    openVillager: async () => villagerOverride || villagerWindow(inventory, villager),
    openContainer: async () => chestWindow(inventory, store, { honest }),
    chat: () => {},
    on: () => {},
    once: () => {},
    removeListener: () => {}
  };
  const real = new RealBot({
    name: 'Bobthechicken',
    createBot: () => null,
    authEnabled: false,
    loginPassword: '',
    registerPassword: '',
    logger: new Logger({ level: 'error' })
  });
  real.bot = fake;
  real.connected = true;
  real.authenticated = true;
  real.spawned = true;
  real.position = { x: 0, y: 64.5, z: 0 };
  // Walking is the pathfinder's job and is covered elsewhere; this test is
  // about what the loop believes about items.
  real.goTo = async () => ({ ok: true, code: 'ARRIVED' });
  real._syncInventory();
  return real;
}

function trader(real) {
  const inventory = new InventoryManager({ bot: real, logger: new Logger({ level: 'error' }) });
  const auto = new AutoTrader({
    bot: real,
    inventory,
    logger: new Logger({ level: 'error' }),
    // The loop's own waiting is covered by the mock tests; keep these fast.
    sleep: async () => {}
  });
  auto.setEnabled(true);
  return auto;
}

test('a live pass turns string into emeralds and banks them in the nearby chest', async () => {
  const inventory = makeInventory();
  inventory.add('string', 40);
  const store = {};
  const real = liveBot({ inventory, store });
  assert.equal(real.countItem('emerald'), 0);

  const auto = trader(real);
  const result = await auto.runCycle({ force: true });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'TRADED', JSON.stringify(result));
  // 40 string at 20 each = two trades: two emeralds, twenty string left.
  assert.equal(inventory.count('emerald'), 0, 'the emeralds left the inventory');
  assert.deepEqual(store, { emerald: 2 }, 'the emeralds are in the chest');
  assert.equal(inventory.count('string'), 0, 'the fisherman took the string');
  assert.equal(result.trades, 2);
  assert.equal(result.emeraldsEarned, 2);
  assert.equal(result.emeraldsDeposited, 2);
  assert.deepEqual(result.chest, { x: -2, y: 64, z: 0 });
});

test('a trade whose emeralds land late is still counted, not called unverified', async () => {
  // The server answers window.trade() before the slot updates arrive; RealBot
  // must wait for the inventory to change instead of reading the old counts.
  const inventory = makeInventory();
  inventory.add('string', 20);
  const store = {};
  const slow = {
    trades: [{
      inputItem1: { name: 'string', count: 20, type: TYPES.string },
      inputItem2: null, hasItem2: false,
      outputItem: { name: 'emerald', count: 1, type: TYPES.emerald },
      realPrice: 20, nbTradeUses: 0, maximumNbTradeUses: 12, tradeDisabled: false
    }],
    trade: async (index, count) => {
      // Resolve first, deliver the items a few milliseconds later, like two
      // separate packets from the server.
      setTimeout(() => {
        inventory.remove('string', 20 * count);
        inventory.add('emerald', count);
        slow.trades[0].nbTradeUses += count;
      }, 120);
    },
    close: async () => {}
  };
  const real = liveBot({ inventory, store, window: slow });
  const auto = trader(real);
  const result = await auto.runCycle({ force: true });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, 'TRADED', JSON.stringify(result));
  assert.deepEqual(store, { emerald: 1 });
  assert.equal(inventory.count('emerald'), 0);
});

test('a chest that answers but keeps nothing is reported, never banked', async () => {
  const inventory = makeInventory();
  inventory.add('string', 20);
  const store = {};
  const real = liveBot({ inventory, store, honest: false });

  const auto = trader(real);
  const result = await auto.runCycle({ force: true });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.partial, true, 'the trade worked but the deposit did not');
  // RealBot measures the deposit itself, so it already says "no item was
  // deposited"; an adapter that answers "ok" without moving items is caught by
  // AutoTrader's own check and reported as DEPOSIT_UNVERIFIED.
  assert.ok(['DEPOSIT_FAILED', 'DEPOSIT_UNVERIFIED'].includes(result.code), JSON.stringify(result));
  assert.match(result.error, /deposit/i);
  assert.deepEqual(store, {}, 'nothing was actually stored');
  assert.equal(inventory.count('emerald'), 1, 'the emerald is still the bot\'s');
  assert.equal(result.emeraldsDeposited, 0);
});

test('an exhausted fisherman says so instead of "does not buy string"', async () => {
  const inventory = makeInventory();
  inventory.add('string', 20);
  const store = {};
  const real = liveBot({ inventory, store, villager: { uses: 12, maxUses: 12 } });

  const auto = trader(real);
  const result = await auto.runCycle({ force: true });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'TRADE_EXHAUSTED', JSON.stringify(result));
  assert.match(result.error, /restock/i);
  assert.equal(inventory.count('emerald'), 0);
  assert.deepEqual(store, {});
});
