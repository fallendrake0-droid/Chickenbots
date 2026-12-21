'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createRuntime } = require('./support/fleet');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { FarmingController } = require('../src/actions/farming');
const { SitePreparer } = require('../src/construction/sitePreparer');

function flatBot(world, position) {
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: {} });
  bot.position = { ...position };
  return bot;
}

test('a base phase does not treat an unverified vegetation dig as cleared', async () => {
  const rt = await createRuntime({ simulate: true, dashboard: false });
  try {
    const actions = rt.actions.bots.get('01010100');
    const home = actions.home;
    const baseY = Math.floor(home.y);
    // Cover the first candidate site with workable vegetation.
    for (let x = home.x + 5; x <= home.x + 7; x++) {
      for (let z = home.z + 5; z <= home.z + 7; z++) {
        for (let y = baseY; y <= baseY + 3; y++) rt.world.setBlock({ x, y, z }, 'oak_leaves');
      }
    }
    // An adapter that reports success without changing the world.
    actions.bot.digBlock = async () => ({ ok: true, drops: [] });
    actions.bot.addItem('cobblestone', 32);
    const result = await actions.buildBasePhase('FOUNDATION');
    assert.equal(result.ok, false, 'a phase over stuck vegetation must not verify');
    assert.equal(result.placed, 0, 'nothing may be counted as placed');
    const reasons = result.missing.map((entry) => String(entry.reason));
    assert.ok(
      reasons.some((reason) => /still present after the dig/.test(reason)),
      `expected the stale vegetation to be reported, got ${JSON.stringify(reasons.slice(0, 3))}`
    );
  } finally {
    await rt.shutdown('test');
  }
});

test('a base phase reports a failed vegetation dig instead of dropping it silently', async () => {
  const rt = await createRuntime({ simulate: true, dashboard: false });
  try {
    const actions = rt.actions.bots.get('01010100');
    const home = actions.home;
    const baseY = Math.floor(home.y);
    for (let x = home.x + 5; x <= home.x + 7; x++) {
      for (let z = home.z + 5; z <= home.z + 7; z++) {
        for (let y = baseY; y <= baseY + 3; y++) rt.world.setBlock({ x, y, z }, 'oak_leaves');
      }
    }
    actions.bot.digBlock = async () => ({ ok: false, error: 'block protected by a plugin' });
    actions.bot.addItem('cobblestone', 32);
    const result = await actions.buildBasePhase('FOUNDATION');
    assert.equal(result.ok, false);
    const reasons = result.missing.map((entry) => String(entry.reason));
    assert.ok(
      reasons.some((reason) => /block protected by a plugin/.test(reason)),
      `expected the adapter error to reach the phase result, got ${JSON.stringify(reasons.slice(0, 3))}`
    );
  } finally {
    await rt.shutdown('test');
  }
});

test('farm preparation keeps the cells it could clear and drops the blocked ones', async () => {
  const world = new MockWorld({ flat: true });
  const bot = flatBot(world, { x: 20, y: 64, z: 20 });
  const farming = new FarmingController({ bot });
  const cells = [
    { x: 20, y: 63, z: 20 }, { x: 21, y: 63, z: 20 },
    { x: 20, y: 63, z: 21 }, { x: 21, y: 63, z: 21 }
  ];
  // One cell keeps its vegetation because the adapter lies about the dig.
  world.setBlock({ x: 21, y: 64, z: 21 }, 'tall_grass');
  const site = { origin: { x: 20, y: 63, z: 20 }, side: 2, cells: cells.map((cell) => ({ ...cell })), leaseKeys: [], leaseNewKeys: [] };
  farming._flatPlot = () => site;
  bot.digBlock = async () => ({ ok: true, drops: [] });
  farming.till = async () => ({ ok: false, error: 'no hoe' });
  const result = await farming._preparePlot({ count: 4, radius: 8, origin: { x: 20, y: 64, z: 20 }, def: { seed: 'wheat', stem: false } });
  assert.equal(site.cells.length, 3, 'only the stuck cell is removed from the plot');
  assert.ok(!site.cells.some((cell) => cell.x === 21 && cell.z === 21), 'the blocked cell is dropped');
  assert.ok(!/could not clear the vegetation/.test(String(result.error || '')), 'one blocked cell must not abandon the plot');
  assert.match(String(result.error || ''), /no hoe/);
});

test('farm preparation refuses a plot whose vegetation could not be cleared at all', async () => {
  const world = new MockWorld({ flat: true });
  const bot = flatBot(world, { x: 20, y: 64, z: 20 });
  const farming = new FarmingController({ bot });
  const cells = [{ x: 20, y: 63, z: 20 }, { x: 21, y: 63, z: 20 }];
  for (const cell of cells) world.setBlock({ x: cell.x, y: cell.y + 1, z: cell.z }, 'tall_grass');
  farming._flatPlot = () => ({ origin: { x: 20, y: 63, z: 20 }, side: 2, cells: cells.map((cell) => ({ ...cell })), leaseKeys: [], leaseNewKeys: [] });
  bot.digBlock = async () => ({ ok: true, drops: [] });
  const result = await farming._preparePlot({ count: 2, radius: 8, origin: { x: 20, y: 64, z: 20 }, def: { seed: 'wheat', stem: false } });
  assert.equal(result.ok, false);
  assert.match(String(result.error), /could not clear the vegetation above 2 farm cell/);
});

test('site clearance does not count a dig the world did not confirm', async () => {
  const world = new MockWorld({ flat: true });
  const bot = flatBot(world, { x: 40, y: 70, z: 40 });
  const preparer = new SitePreparer({ bots: [bot], world });
  const surface = Math.floor(world.surfaceY(20, 20));
  world.setBlock({ x: 20, y: surface + 1, z: 20 }, 'oak_leaves');
  bot.digBlock = async () => ({ ok: true, drops: [] });
  const result = await preparer.clearArea({
    bounds: { min: { x: 18, y: surface - 2, z: 18 }, max: { x: 22, y: surface + 4, z: 22 } },
    maxActions: 20
  });
  const clears = result.results.filter((entry) => entry.action === 'clear');
  assert.equal(clears.length, 1, JSON.stringify(result.results.slice(0, 4)));
  assert.equal(clears[0].ok, false);
  assert.match(String(clears[0].error), /still present/);
  assert.equal(preparer.stats.cleared, 0, 'an unconfirmed dig must not raise the cleared total');
  assert.equal(preparer.stats.failed, 1);
});
