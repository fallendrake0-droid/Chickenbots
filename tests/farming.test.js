'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { BotActions } = require('../src/actions');
const { FarmingController } = require('../src/actions/farming');
const { ResourceReservations, cropKey } = require('../src/actions/reservations');
const { TaskBoard } = require('../src/team/taskBoard');
const { CROPS, isMatureCrop, normalizeCrop } = require('../src/world/crops');

function worldBot({ name = '00110000', inventory = {}, position = null } = {}) {
  const world = new MockWorld();
  const y = world.surfaceY(0, 0) + 1;
  const bot = new MockBot({ name, world, inventory, position: position || { x: 0, y, z: 0 } });
  return { world, bot, y };
}

function actionsFor(bot, extras = {}) {
  return new BotActions({ bot, taskBoard: new TaskBoard({ now: () => 1000 }), home: { ...bot.position }, ...extras });
}

test('crop registry uses vanilla age limits and aliases', () => {
  assert.equal(CROPS.wheat.maxAge, 7);
  assert.equal(CROPS.beetroots.maxAge, 3);
  assert.equal(CROPS.torchflower_crop.maxAge, 1);
  assert.equal(CROPS.pitcher_crop.maxAge, 4);
  assert.equal(normalizeCrop('carrot'), 'carrots');
  assert.equal(normalizeCrop('pumpkins'), 'pumpkin_stem');
  assert.equal(normalizeCrop('nonsense'), null);
  assert.equal(isMatureCrop({ name: 'wheat', properties: { age: '7' } }), true);
  assert.equal(isMatureCrop({ name: 'wheat', properties: { age: '6' } }), false);
  assert.equal(isMatureCrop({ name: 'beetroots', properties: { age: '3' } }), true);
  assert.equal(isMatureCrop({ name: 'pitcher_crop', properties: { age: '4', half: 'upper' } }), false);
});

test('an operator stop is an explicit PAUSED state, not IDLE', () => {
  const { bot } = worldBot();
  const farming = new FarmingController({ bot });
  const stopped = farming.stop();
  assert.equal(stopped.state, 'PAUSED');
  assert.equal(farming.status().state, 'PAUSED');
  assert.equal(farming.status().stopped, true);
});

test('scans real block states and harvests only mature crops', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat_seeds: 3 } });
  world.setBlock({ x: 1, y: y - 1, z: 1 }, 'farmland');
  world.setBlock({ x: 1, y, z: 1 }, 'wheat', { age: 3 });
  world.setBlock({ x: 2, y: y - 1, z: 2 }, 'farmland');
  world.setBlock({ x: 2, y, z: 2 }, 'wheat', { age: 7 });
  world.setBlock({ x: 3, y: y - 1, z: 3 }, 'farmland');
  world.setBlock({ x: 3, y, z: 3 }, 'beetroots', { age: 2 });

  const farming = new FarmingController({ bot });
  const crops = farming.scanCrops({ crop: 'wheat' });
  assert.equal(crops.length, 2);
  assert.deepEqual(crops.map((crop) => crop.age).sort(), [3, 7]);
  assert.equal(crops.filter((crop) => crop.mature).length, 1);
  assert.equal(farming.cropCount({ crop: 'carrot' }), 0, 'aliases must not scan for item names');
  assert.equal(farming.cropCount({ crop: 'beetroot' }), 1, 'plural crop block names resolve from item aliases');

  const immature = await farming.harvest({ x: 1, y, z: 1 });
  assert.equal(immature.ok, false);
  assert.equal(immature.immature, true);
  assert.equal(world.getBlock({ x: 1, y, z: 1 }).name, 'wheat');
  assert.equal(farming.stats.immatureSkipped, 1);

  const mature = await farming.harvest({ x: 2, y, z: 2 });
  assert.equal(mature.ok, true, mature.error);
  assert.equal(mature.replanted, true, mature.replantError);
  assert.equal(world.getBlock({ x: 2, y, z: 2 }).name, 'wheat');
  assert.equal(world.getBlock({ x: 2, y, z: 2 }).properties.age, 0);
  assert.ok(bot.countItem('wheat') >= 1);

  const all = await farming.harvestAll({ crop: 'wheat', limit: 10 });
  assert.equal(all.harvested, 0, 'the remaining planted crop is still immature');
  assert.equal(all.immature, 2, 'the replanted crop plus the original immature crop are still growing');
});

test('builds a tilled and watered plot, plants verified crops and keeps harvesting for cycles', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 2 } });
  const farming = new FarmingController({ bot, home: { x: 0, y, z: 0 } });

  const planted = await farming.plantCrops({ crop: 'wheat', count: 9 });
  assert.equal(planted.ok, true, planted.error);
  assert.equal(planted.planted, 9, JSON.stringify(planted));
  assert.equal(planted.layout, 'plot');
  assert.equal(planted.verified, true);
  assert.equal(planted.tilled, planted.farm.tilled);
  assert.ok(planted.farm.cells.length >= 9);
  assert.equal(planted.waterPlaced, 1);
  assert.equal(planted.watered, true);
  assert.equal(bot.countItem('water_bucket'), 1);

  const plantedCells = planted.farm.cells.map((pos) => world.getBlock({ x: pos.x, y: pos.y + 1, z: pos.z }));
  assert.equal(plantedCells.filter((block) => block.name === 'wheat' && Number(block.properties.age) === 0).length, 9);

  // Every tilled cell is real farmland and within the vanilla 4-block water
  // square of the irrigation cell. The mock marks that hydration as moisture.
  const waterCells = planted.farm.waterCells;
  assert.equal(waterCells.length, 1);
  assert.equal(world.getBlock(waterCells[0]).name, 'water');
  for (const pos of planted.farm.cells) {
    const block = world.getBlock(pos);
    assert.equal(block.name, 'farmland');
    const near = waterCells.some((water) => Math.abs(water.x - pos.x) <= 4 && Math.abs(water.z - pos.z) <= 4 && Math.abs(water.y - pos.y) <= 1);
    assert.equal(near, true, `farmland ${pos.x},${pos.y},${pos.z} is not hydrated`);
    assert.equal(Number(block.properties.moisture), 7);
  }

  const before = bot.countItem('wheat_seeds');
  const grown = world.advanceCrops(8);
  assert.equal(grown.ok, true);
  assert.equal(grown.grown, 9);
  const harvest = await farming.harvestAll({ crop: 'wheat', limit: 16 });
  assert.equal(harvest.ok, true);
  assert.equal(harvest.harvested, 9, JSON.stringify(harvest));
  assert.equal(harvest.produced, 9);
  assert.equal(harvest.results.filter((result) => result.replanted).length, 9);
  assert.ok(bot.countItem('wheat_seeds') >= before, 'harvest + replant must not consume the seed stock');
  const standing = farming.cropCount({ crop: 'wheat' });
  assert.equal(standing, 9, 'every harvested crop was replanted');

  world.advanceCrops(8);
  const second = await farming.harvestAll({ crop: 'wheat', limit: 16 });
  assert.equal(second.harvested, 9);
  assert.equal(farming.stats.harvested, 18);
  assert.equal(farming.stats.replanted, 18);
  assert.ok(bot.countItem('wheat') >= 18);
});

test('a prepared farm is restored from team memory with a bounded active anchor', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 2 } });
  const facts = new Map();
  const memory = {
    getFact: (name, fallback = null) => (facts.has(name) ? facts.get(name) : fallback),
    setFact: (name, value) => { facts.set(name, value); return value; },
    observe: () => ({ ok: true })
  };
  const home = { x: 0, y, z: 0 };
  const first = new FarmingController({ bot, memory, home });
  const planted = await first.plantCrops({ crop: 'wheat', count: 4 });
  assert.equal(planted.ok, true, JSON.stringify(planted));
  const saved = facts.get('farm_plot');
  assert.ok(saved && saved.origin && saved.cells.length >= 4);

  const awayBot = new MockBot({
    name: '00110000', world, inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 2 },
    position: { x: 80, y, z: 80 }
  });
  const restored = new FarmingController({ bot: awayBot, memory, home });
  assert.ok(restored.lastPlot, 'the controller must restore the stored farm');
  assert.equal(restored.lastPlot.restored, true);
  assert.deepEqual(restored.lastPlot.origin, saved.origin);
  const status = restored.status();
  assert.ok(status.activeFarm, 'status must expose the active farm anchor');
  assert.deepEqual(status.activeFarm.origin, saved.origin);
  assert.equal(status.activeFarm.cells, saved.cells.length);
  assert.equal(status.activeFarm.restored, true, 'the dashboard can distinguish a restored plot');
  assert.ok(status.activeFarm.boundary, 'the dashboard anchor includes a real bounding box');
  assert.equal(typeof status.state, 'string');
});

test('multiple farms are registered persistently with identity and boundary', async () => {
  const world = new MockWorld();
  const facts = new Map();
  const memory = {
    getFact: (key, fallback = null) => (facts.has(key) ? facts.get(key) : fallback),
    setFact: (key, value) => { facts.set(key, value); return value; }
  };
  const firstY = world.surfaceY(0, 0) + 1;
  const firstBot = new MockBot({ name: '00110000', world, inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 2 }, position: { x: 0, y: firstY, z: 0 } });
  const first = new FarmingController({ bot: firstBot, memory, home: { ...firstBot.position } });
  assert.equal((await first.plantCrops({ crop: 'wheat', count: 4 })).ok, true);
  const firstId = first.lastPlot.id;

  const secondY = world.surfaceY(40, 40) + 1;
  const secondBot = new MockBot({ name: '11001100', world, inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 2 }, position: { x: 40, y: secondY, z: 40 } });
  // A second worker that has not yet received the first farm's active pointer
  // establishes its own plot; the team merge below is what makes both visible.
  const second = new FarmingController({ bot: secondBot, home: { ...secondBot.position } });
  assert.equal((await second.plantCrops({ crop: 'wheat', count: 4 })).ok, true);
  const secondId = second.lastPlot.id;
  assert.notEqual(firstId, secondId, 'separate plots need separate farm identities');

  facts.set('farm_registry', [...first.farmRegistry, ...second.farmRegistry]);
  facts.set('farm_plot', second.lastPlot);
  const registry = facts.get('farm_registry');
  assert.equal(registry.length >= 2, true, JSON.stringify(registry));
  const rows = new Map(registry.map((row) => [row.id, row]));
  assert.ok(rows.get(firstId), 'the first farm must remain registered');
  assert.ok(rows.get(secondId), 'the second farm must remain registered');
  assert.ok(rows.get(firstId).boundary && Number.isFinite(rows.get(firstId).boundary.min.x));
  assert.ok(rows.get(firstId).boundary.max.x >= rows.get(firstId).boundary.min.x);
  assert.equal(rows.get(secondId).assignedWorkers.includes('11001100'), true);

  const awayBot = new MockBot({ name: '01010100', world, inventory: { wheat_seeds: 4, wooden_hoe: 1 }, position: { x: 80, y: firstY, z: 80 } });
  const restored = new FarmingController({ bot: awayBot, memory, home: { ...awayBot.position } });
  const status = restored.status();
  assert.equal(status.farmRegistry.length >= 2, true, 'the dashboard must see every registered farm');
  assert.ok(status.farmRegistry.some((row) => row.id === firstId && row.boundary));
  assert.equal(status.activeFarm.id, secondId, 'the active pointer is the most recently prepared farm');
});

test('a farmer standing on a far plot plants locally instead of walking home', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const farm = { x: 40, y: home.y, z: 40 };
  world.setBlock({ x: farm.x, y: farm.y - 1, z: farm.z }, 'farmland', { moisture: 7 });
  const bot = new MockBot({ name: '00110000', world, inventory: { wheat_seeds: 4 }, position: farm });
  const farming = new FarmingController({ bot, home });

  const planted = await farming.plantCrops({ crop: 'wheat', count: 1 });

  assert.equal(planted.ok, true, JSON.stringify(planted));
  assert.equal(planted.planted, 1);
  assert.equal(world.getBlock({ x: farm.x, y: farm.y, z: farm.z }).name, 'wheat');
  assert.ok(Math.hypot(bot.position.x - farm.x, bot.position.z - farm.z) < 4, 'the bot must not abandon the far plot for home');
});

test('a full far plot is extended next to the farm, not next to home', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const farm = { x: 40, y: home.y, z: 40 };
  // The flat fixture is sandy; make a clear grassy plot area around the farm.
  for (let x = farm.x - 12; x <= farm.x + 12; x++) {
    for (let z = farm.z - 12; z <= farm.z + 12; z++) {
      world.setBlock({ x, y: farm.y - 1, z }, 'grass_block');
      world.setBlock({ x, y: farm.y, z }, 'air');
      world.setBlock({ x, y: farm.y + 1, z }, 'air');
    }
  }
  for (let x = farm.x - 1; x <= farm.x + 1; x++) {
    for (let z = farm.z - 1; z <= farm.z + 1; z++) {
      world.setBlock({ x, y: farm.y - 1, z }, 'farmland', { moisture: 7 });
      world.setBlock({ x, y: farm.y, z }, 'wheat', { age: 0 });
    }
  }
  const bot = new MockBot({
    name: '00110000', world, position: farm,
    inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 2 }
  });
  const farming = new FarmingController({ bot, home });

  const planted = await farming.plantCrops({ crop: 'wheat', count: 9 });

  assert.equal(planted.ok, true, JSON.stringify(planted));
  assert.equal(planted.planted, 9);
  assert.ok(Math.hypot(bot.position.x - farm.x, bot.position.z - farm.z) < 16, 'the extension must stay at the farm');
  assert.ok(Math.hypot(bot.position.x - home.x, bot.position.z - home.z) > 16, 'the bot must not prepare the extension near home');
});

test('a farmer away from home returns to the remembered plot instead of starting a new farm', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const plot = { x: 48, y: home.y, z: 48 };
  world.setBlock({ x: plot.x, y: plot.y - 1, z: plot.z }, 'farmland', { moisture: 7 });
  const bot = new MockBot({
    name: '00110000', world, position: { x: 80, y: home.y, z: 80 },
    inventory: { wheat_seeds: 4, wooden_hoe: 1 }
  });
  const farming = new FarmingController({ bot, home });
  farming.lastPlot = {
    layout: 'plot', origin: { x: plot.x - 1, y: plot.y - 1, z: plot.z - 1 },
    cells: [{ x: plot.x, y: plot.y - 1, z: plot.z }]
  };

  const planted = await farming.plantCrops({ crop: 'wheat', count: 1 });

  assert.equal(planted.ok, true, JSON.stringify(planted));
  assert.equal(planted.planted, 1);
  assert.ok(Math.hypot(bot.position.x - plot.x, bot.position.z - plot.z) < 4, 'the bot must return to the remembered plot');
  assert.ok(Math.hypot(bot.position.x - home.x, bot.position.z - home.z) > 8, 'the bot must not start a plot beside home');
});

test('an empty surface farm scan does not send the farmer home from a far plot', async () => {
  const world = new MockWorld({ flat: true });
  const home = { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 };
  const farm = { x: 80, y: home.y, z: 80 };
  const bot = new MockBot({ name: '00110000', world, inventory: {}, position: farm });
  const actions = new BotActions({ bot, taskBoard: new TaskBoard({ now: () => 1000 }), home });

  const result = await actions.performTask({
    id: 'farm-stay', type: 'FARM_CROP', params: { crop: 'wheat', count: 4 },
    units: { target: 4, current: 0 }
  });

  assert.equal(result.pending, true);
  assert.notEqual(result.relocated, true);
  assert.ok(Math.hypot(bot.position.x - farm.x, bot.position.z - farm.z) < 2, 'a surface farmer must stay at the farm');
});

test('planting is honest when there is no hoe, no seed or no soil', async () => {
  const { bot } = worldBot({ inventory: { wheat_seeds: 3 } });
  const farming = new FarmingController({ bot, home: { ...bot.position } });
  const noHoe = await farming.plantCrops({ crop: 'wheat', count: 4 });
  assert.equal(noHoe.ok, false);
  assert.equal(noHoe.planted, 0);
  assert.match(noHoe.error, /hoe/i);
  assert.equal(noHoe.results.length, 0, 'a missing hoe must not be retried for every cell');

  const sandy = new MockWorld({ flat: true });
  const sandY = sandy.surfaceY(0, 0) + 1;
  const sandBot = new MockBot({ name: '00110000', world: sandy, inventory: { wheat_seeds: 4, wooden_hoe: 1, water_bucket: 1 }, position: { x: 0, y: sandY, z: 0 } });
  const facts = new Map();
  const memory = {
    getFact: (key, fallback = null) => (facts.has(key) ? facts.get(key) : fallback),
    setFact: (key, value) => { facts.set(key, value); return value; }
  };
  const sandFarm = new FarmingController({ bot: sandBot, home: { ...sandBot.position }, memory });
  const noSoil = await sandFarm.plantCrops({ crop: 'wheat', count: 4 });
  assert.equal(noSoil.ok, false);
  assert.equal(noSoil.planted, 0);
  assert.match(noSoil.error, /ground|soil|farmland/i);
  assert.equal(sandFarm.farmState, 'FAILED', 'a failed plot must be a state, not a silent PLANTING');
  assert.equal(facts.has('farm_plot'), false, 'a plot with no usable farmland must not become the remembered farm');
  assert.equal(sandFarm.lastPlot, null);

  const { bot: noSeed } = worldBot({ inventory: { wooden_hoe: 1, water_bucket: 1 } });
  const noSeedFarming = new FarmingController({ bot: noSeed, home: { ...noSeed.position } });
  const missing = await noSeedFarming.plantCrops({ crop: 'carrots', count: 4 });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /carrot/);

  const unknown = await noSeedFarming.plantCrops({ crop: 'dragonfruit', count: 4 });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /unknown crop/);
  const invalidHarvest = await noSeedFarming.harvestAll({ crop: 'dragonfruit' });
  assert.equal(invalidHarvest.ok, false);
});

test('a bot crafts a wooden hoe from planks and sticks when it has no hoe', async () => {
  const { world, bot } = worldBot({ inventory: { wheat_seeds: 4, oak_planks: 2, stick: 2 } });
  const farming = new FarmingController({ bot, home: { ...bot.position } });
  const planted = await farming.plantCrops({ crop: 'wheat', count: 4 });
  assert.equal(planted.ok, true, JSON.stringify(planted));
  assert.equal(planted.planted, 4);
  assert.equal(bot.countItem('wooden_hoe'), 1);
  assert.equal(farming.stats.crafted, 1);
  assert.ok(planted.farm.cells.every((pos) => world.getBlock(pos).name === 'farmland'));
});

test('pumpkin and melon stems keep the stem and harvest only the fruit', async () => {
  const { world, bot, y } = worldBot({ inventory: { melon_seeds: 2 } });
  world.setBlock({ x: 5, y: y - 1, z: 5 }, 'farmland');
  world.setBlock({ x: 5, y, z: 5 }, 'pumpkin_stem', { age: 7 });
  world.setBlock({ x: 6, y: y - 1, z: 5 }, 'dirt');
  world.setBlock({ x: 6, y, z: 5 }, 'pumpkin');
  world.setBlock({ x: 8, y: y - 1, z: 8 }, 'farmland');
  world.setBlock({ x: 8, y, z: 8 }, 'melon_stem', { age: 6 });
  world.setBlock({ x: 9, y: y - 1, z: 8 }, 'dirt');
  world.setBlock({ x: 9, y, z: 8 }, 'melon');

  const farming = new FarmingController({ bot });
  const pumpkin = await farming.harvest({ x: 5, y, z: 5 });
  assert.equal(pumpkin.ok, true, pumpkin.error);
  assert.equal(pumpkin.stemKept, true);
  assert.equal(pumpkin.replanted, false);
  assert.equal(world.getBlock({ x: 6, y, z: 5 }).name, 'air');
  assert.equal(world.getBlock({ x: 5, y, z: 5 }).name, 'pumpkin_stem');
  assert.equal(bot.countItem('pumpkin'), 1);

  const immatureStem = await farming.harvest({ x: 8, y, z: 8 });
  assert.equal(immatureStem.ok, false);
  assert.equal(immatureStem.immature, true);
  assert.equal(world.getBlock({ x: 9, y, z: 8 }).name, 'melon', 'immature stems leave their fruit alone');
});

test('carrot and potato harvesting replants the produce itself', async () => {
  const { world, bot, y } = worldBot({ inventory: { carrot: 4, potato: 2 } });
  world.setBlock({ x: 2, y: y - 1, z: -2 }, 'farmland');
  world.setBlock({ x: 2, y, z: -2 }, 'carrots', { age: 7 });
  world.setBlock({ x: 4, y: y - 1, z: -4 }, 'farmland');
  world.setBlock({ x: 4, y, z: -4 }, 'potatoes', { age: 7 });
  const farming = new FarmingController({ bot });

  const carrots = await farming.harvest({ x: 2, y, z: -2 });
  assert.equal(carrots.ok, true, carrots.error);
  assert.equal(carrots.produce, 'carrot');
  assert.equal(carrots.replanted, true);
  assert.equal(world.getBlock({ x: 2, y, z: -2 }).name, 'carrots');
  assert.equal(world.getBlock({ x: 2, y, z: -2 }).properties.age, 0);
  assert.ok(bot.countItem('carrot') >= 4);

  const potatoes = await farming.harvest({ x: 4, y, z: -4 });
  assert.equal(potatoes.replanted, true);
  assert.ok(bot.countItem('potato') >= 2);
  assert.equal(world.getBlock({ x: 4, y, z: -4 }).name, 'potatoes');
});

test('feeding animals consumes real food and respects the per-animal cooldown', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat: 3, carrot: 2 } });
  world.addMob('cow', { x: 1, y, z: 1 });
  world.addMob('pig', { x: -2, y, z: 1 });
  const farming = new FarmingController({ bot });

  const fed = await farming.feedAnimals({ radius: 8 });
  assert.equal(fed.ok, true, fed.error);
  assert.equal(fed.fed.length, 2, JSON.stringify(fed));
  assert.equal(fed.fed.find((entry) => entry.animal === 'cow').food, 'wheat');
  assert.equal(fed.fed.find((entry) => entry.animal === 'pig').food, 'carrot');
  assert.equal(bot.countItem('wheat'), 2);
  assert.equal(bot.countItem('carrot'), 1);
  assert.equal(farming.stats.animalsFed, 2);

  const again = await farming.feedAnimals({ radius: 8 });
  assert.equal(again.fed.length, 0);
  assert.equal(again.skipped.length, 2);
  assert.equal(bot.countItem('wheat'), 2, 'cooldown must not consume more food');
});

test('FARM_CROP establishes and then collects from the same real plot', async () => {
  const { bot, y } = worldBot({ inventory: { wheat_seeds: 20, wooden_hoe: 1, water_bucket: 1 } });
  const actions = actionsFor(bot);
  const first = await actions.performTask({ id: 't1', type: 'FARM_CROP', params: { crop: 'wheat', count: 9, establish: true } }, {});
  assert.equal(first.ok, true, first.error);
  assert.equal(first.verified, true);
  assert.equal(first.quantity, 9);
  assert.equal(first.cropCount, 9);
  assert.equal(bot.position.y, y);

  bot.world.advanceCrops(8);
  const second = await actions.performTask({ id: 't2', type: 'FARM_CROP', params: { crop: 'wheat', count: 9 } }, {});
  assert.equal(second.ok, true, second.error);
  assert.equal(second.verified, true);
  assert.equal(second.quantity, 9);
  assert.equal(second.harvested, 9);
  assert.ok(bot.countItem('wheat') >= 9);
  assert.equal(actions.farming.cropCount({ crop: 'wheat' }), 9, 'collect re-planted what it harvested');
});

test('the idle farming tick keeps working without stalling once crops are mature', async () => {
  const { world, bot } = worldBot({ inventory: { wheat_seeds: 12, wooden_hoe: 1, water_bucket: 1 } });
  const farming = new FarmingController({ bot, home: { ...bot.position } });
  const planted = await farming.plantCrops({ crop: 'wheat', count: 4 });
  assert.equal(planted.planted, 4);
  const idle = await farming.tick();
  assert.equal(idle.ok, true);
  assert.equal(idle.worked, false, 'nothing is mature yet');
  assert.equal(idle.harvest.harvested, 0);
  world.advanceCrops(8);
  const worked = await farming.tick();
  assert.equal(worked.ok, true);
  assert.equal(worked.worked, true);
  assert.equal(worked.harvest.harvested, 4, JSON.stringify(worked));
});

test('an idle bot with seeds establishes its own farm instead of stalling', async () => {
  const { world, bot } = worldBot({ inventory: { wheat_seeds: 8, wooden_hoe: 1, water_bucket: 1 } });
  const farming = new FarmingController({ bot, home: { ...bot.position } });
  const result = await farming.tick();
  assert.equal(result.ok, true);
  assert.equal(result.worked, true);
  assert.equal(result.plant.planted, 8);
  assert.equal(result.plant.verified, true);
  assert.equal(farming.cropCount({ crop: 'wheat' }), 8);
  const second = await farming.tick();
  assert.equal(second.worked, false, 'a standing farm is not replanted over');
  assert.equal(second.plant, null);
  world.advanceCrops(8);
  const harvest = await farming.tick();
  assert.equal(harvest.worked, true);
  assert.equal(harvest.harvest.harvested, 8);
});

test('two fed adults produce a real baby and babies are not force-fed', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat: 4 } });
  const cowA = world.addMob('cow', { x: 1, y, z: 1 });
  const cowB = world.addMob('cow', { x: 2, y, z: 1 });
  const farming = new FarmingController({ bot });
  const result = await farming.feedAnimals({ radius: 8 });
  assert.equal(result.fed.length, 2, JSON.stringify(result));
  assert.equal(result.bred, 1);
  assert.equal(result.offspring.length, 1);
  assert.equal(farming.stats.animalsBred, 1);
  assert.equal(bot.countItem('wheat'), 2);
  const baby = world.entities.find((entity) => entity.baby);
  assert.ok(baby, 'breeding creates an actual baby entity');
  assert.equal(cowA.inLove, false);
  assert.equal(cowB.inLove, false);
  const before = bot.countItem('wheat');
  const again = await farming.feedAnimals({ radius: 8 });
  assert.equal(again.fed.length, 0);
  assert.equal(bot.countItem('wheat'), before, 'babies and cooling adults consume nothing');
});

test('expired animal cooldowns are pruned instead of accumulating for the process lifetime', async () => {
  const { bot } = worldBot();
  const farming = new FarmingController({ bot });
  farming._animalCooldowns.set('stale-cow', Date.now() - 400000);
  farming._animalCooldowns.set('fresh-cow', Date.now());
  await farming.feedAnimals({ radius: 8 });
  assert.equal(farming._animalCooldowns.has('stale-cow'), false);
  assert.equal(farming._animalCooldowns.has('fresh-cow'), true, 'a live cooldown still prevents double-feeding');
});

test('the farm soil scan is time-bounded instead of walking the whole cube', () => {
  const { FarmingController } = require('../src/actions/farming');
const { ResourceReservations, cropKey } = require('../src/actions/reservations');
  let lookups = 0;
  const bot = {
    name: '10101000',
    position: { x: 0, y: 64, z: 0 },
    inventory: {},
    getBlock(pos) {
      lookups++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      return { name: pos.y === 64 ? 'dirt' : 'air' };
    }
  };
  const controller = new FarmingController({ bot });
  const started = Date.now();
  const soil = controller._localSoil({ x: 0, y: 64, z: 0 }, 12, 400, { budgetMs: 25 });
  const elapsed = Date.now() - started;
  assert.ok(Array.isArray(soil));
  assert.ok(lookups < 1000, `budgeted soil scan visited ${lookups} positions`);
  assert.ok(elapsed < 500, `budgeted soil scan took ${elapsed}ms`);
});

test('a harvest with nothing to harvest reports failure, not a successful harvest', async () => {
  const { bot } = worldBot({ inventory: { wheat_seeds: 3 } });
  const farming = new FarmingController({ bot });

  const empty = await farming.harvestAll({ radius: 8 });
  assert.equal(empty.harvested, 0);
  assert.equal(empty.ok, false, 'zero harvested crops is not a success');
  assert.equal(empty.idle, true);
  assert.equal(empty.scanOk, true);
  assert.equal(empty.code, 'NO_CROPS');
  assert.match(empty.reason, /no crops/i);

  const { world, bot: immatureBot, y } = worldBot({ inventory: { wheat_seeds: 3 } });
  world.setBlock({ x: 1, y: y - 1, z: 1 }, 'farmland');
  world.setBlock({ x: 1, y, z: 1 }, 'wheat', { age: 2 });
  const immatureFarming = new FarmingController({ bot: immatureBot });
  const none = await immatureFarming.harvestAll({ radius: 8 });
  assert.equal(none.ok, false);
  assert.equal(none.idle, true);
  assert.equal(none.code, 'NO_MATURE_CROPS', JSON.stringify(none));
  assert.equal(none.mature, 0);
  assert.equal(none.standing, 1);
});

test('a crop already inside work reach is harvested without a redundant path request', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat_seeds: 3 } });
  world.setBlock({ x: 1, y: y - 1, z: 1 }, 'farmland');
  world.setBlock({ x: 1, y, z: 1 }, 'wheat', { age: 7 });
  let moves = 0;
  const originalGoTo = bot.goTo.bind(bot);
  bot.goTo = (...args) => { moves++; return originalGoTo(...args); };

  const farming = new FarmingController({ bot });
  const result = await farming.harvest({ x: 1, y, z: 1 });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.harvested, 1);
  assert.equal(moves, 0, 'harvest and replant must not path to a block within reach');
});

test('farm all reports an empty field as idle, not as skipped or failed bots', async () => {
  const { createRuntime } = require('../src/runtime');
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  runtime.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    runtime.pause();
    const result = await runtime.executeCommand('farm all', { source: 'test' });
    const payload = result.result;
    assert.equal(payload.ok, false, 'zero harvested crops is not success');
    assert.equal(payload.completed, 0);
    assert.equal(payload.failed, 0, 'idle is not a failure');
    assert.equal(payload.skipped, 0, 'the immature-crop array must not be counted as a skipped bot');
    assert.equal(payload.idle, payload.bots);
    assert.ok(payload.results.every((row) => row.idle === true && row.ok === false));
    assert.ok(payload.results.every((row) => row.code === 'NO_CROPS'));
  } finally {
    await runtime.shutdown('farm idle test');
  }
});

test('a crop leased by a teammate is deferred, and the lease is released after harvest', async () => {
  const { world, bot, y } = worldBot({ name: '10101000', inventory: { wheat_seeds: 4 } });
  const pos = { x: 4, y, z: 4 };
  world.setBlock({ x: 4, y: y - 1, z: 4 }, 'farmland');
  world.setBlock(pos, 'wheat', { age: 7 });
  const reservations = new ResourceReservations({ now: () => 5000 });
  const farming = new FarmingController({ bot, home: { ...pos }, reservations });

  const lease = reservations.claim(cropKey(pos), 'Bobthechicken', { ttlMs: 30000 });
  assert.equal(lease.ok, true);
  assert.equal(reservations.claim(cropKey(pos), '11001100').ok, false, 'third bot also sees the lease');
  assert.equal(reservations.claim(cropKey(pos), 'Bobthechicken').ok, true, 'the owner can renew its own lease');

  const blocked = await farming.harvest(pos);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'RESERVED');
  assert.equal(blocked.reserved, true);
  assert.equal(blocked.holder, 'Bobthechicken');
  assert.equal(world.getBlock(pos).name, 'wheat', 'a deferred bot must not dig the crop');
  assert.equal(farming.stats.cropsReserved, 1);

  const all = await farming.harvestAll({ crop: 'wheat', limit: 8 });
  assert.equal(all.ok, false);
  assert.equal(all.harvested, 0);
  assert.equal(all.reserved, 1);
  assert.equal(all.idle, false, 'teammate deferral is not an empty field');
  assert.equal(all.code, 'RESERVED');

  const maintained = await farming.maintain();
  assert.equal(maintained.ok, false, 'maintenance without work is not a success');
  assert.equal(maintained.idle, false, 'a leased crop is deferral, not an empty farm');
  assert.equal(maintained.reserved, 1);
  assert.equal(maintained.code, 'RESERVED');

  reservations.release(cropKey(pos), 'Bobthechicken');
  const harvested = await farming.harvest(pos);
  assert.equal(harvested.ok, true, harvested.error);
  assert.equal(reservations.holder(cropKey(pos)), null, 'the harvesting bot releases its crop lease');
});

test('two bots planting at once claim different plots instead of overwriting one', async () => {
  const world = new MockWorld();
  const y = world.surfaceY(0, 0) + 1;
  const reservations = new ResourceReservations();
  const bots = ['Bobthechicken', '10101000'].map((name) => new MockBot({
    name, world, inventory: { wheat_seeds: 8, wooden_hoe: 1, water_bucket: 1 }, position: { x: 0, y, z: 0 }
  }));
  const controllers = bots.map((bot) => new FarmingController({
    bot, home: { x: 0, y, z: 0 }, reservations
  }));

  const [first, second] = await Promise.all(controllers.map((farming) => farming.plantCrops({ crop: 'wheat', count: 6 })));
  assert.equal(first.ok, true, first.error);
  assert.equal(second.ok, true, second.error);
  assert.equal(first.planted, 6);
  assert.equal(second.planted, 6);
  assert.ok(first.farm && second.farm, 'both bots report their own prepared plot');
  assert.notDeepEqual(first.farm.origin, second.farm.origin, 'each bot gets a distinct site');

  const firstCells = new Set(first.farm.cells.map((cell) => `${cell.x},${cell.y},${cell.z}`));
  const overlap = second.farm.cells.filter((cell) => firstCells.has(`${cell.x},${cell.y},${cell.z}`));
  assert.deepEqual(overlap, [], 'a plot cell cannot belong to two bots');

  let wheat = 0;
  for (const [key, name] of world.overrides) {
    if (name === 'wheat' && Number(world.states.get(key)?.age) === 0) wheat++;
  }
  assert.equal(wheat, 12, 'twelve distinct crops exist, not six overwritten six times');
});

test('plot leases are released after planting and do not accumulate across runs', async () => {
  const { bot } = worldBot({ inventory: { wheat_seeds: 24, wooden_hoe: 1, water_bucket: 2 } });
  const reservations = new ResourceReservations();
  const farming = new FarmingController({ bot, home: { ...bot.position }, reservations });

  const first = await farming.plantCrops({ crop: 'wheat', count: 6 });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.planted, 6);
  assert.equal(first.farm.leaseKeys.length, 0, 'the published plot must not advertise released keys');
  assert.equal(reservations.status().count, 0, 'the prepare/plant window must release every plot cell');
  assert.equal(farming._farmAvailable(first.farm.cells[0]), true, 'a teammate can reuse the soil immediately');

  const second = await farming.plantCrops({ crop: 'wheat', count: 6 });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.planted, 6);
  assert.notDeepEqual(second.farm.origin, first.farm.origin, 'the second run establishes a different plot');
  assert.equal(reservations.status().count, 0, 'repeated planting must not accumulate leases');
});

test('a crop harvested by a teammate between scan and dig is contention, not failure', async () => {
  const { world, bot, y } = worldBot({ inventory: { wheat_seeds: 2 } });
  const pos = { x: 6, y, z: 6 };
  world.setBlock({ x: 6, y: y - 1, z: 6 }, 'farmland');
  world.setBlock(pos, 'wheat', { age: 7 });
  const farming = new FarmingController({ bot, home: { ...pos }, reservations: new ResourceReservations() });

  // The runtime's next event-loop turn removes the crop after harvestAll has
  // already validated and copied it into its work list.
  setImmediate(() => world.setBlock(pos, 'air'));
  const all = await farming.harvestAll({ crop: 'wheat', limit: 4 });
  assert.equal(all.harvested, 0);
  assert.equal(all.contended, 1);
  assert.equal(all.deferred, 1);
  assert.equal(all.failed, 0, 'losing a race to a teammate is not a failed harvest');
  assert.equal(all.idle, false, 'the field had work; the bot simply lost the race');
  assert.equal(all.code, 'CONTENDED');
  assert.match(all.reason, /teammates/);
});

test('a feed run that breeds nothing still reports a coded reason', async () => {
  const { world, y } = worldBot({ inventory: { wheat: 3 } });
  const empty = new FarmingController({ bot: new MockBot({ name: '10101000', world, inventory: { wheat: 3 }, position: { x: 0, y, z: 0 } }) });
  const none = await empty.feedAnimals({ radius: 8 });
  assert.equal(none.ok, false);
  assert.equal(none.code, 'NO_ANIMALS');
  assert.equal(none.error, 'no breedable animals nearby');

  world.addMob('cow', { x: 1, y, z: 1 });
  const hungry = new FarmingController({ bot: new MockBot({ name: '10101000', world, inventory: { wheat: 0 }, position: { x: 0, y, z: 0 } }) });
  const unfed = await hungry.feedAnimals({ radius: 8 });
  assert.equal(unfed.ok, false);
  assert.equal(unfed.code, 'ANIMALS_UNFED', JSON.stringify(unfed));
  assert.equal(unfed.error, 'no animal could be fed');
});
