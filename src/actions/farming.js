'use strict';

const { Logger } = require('../logger');
const { distance } = require('../util/vec');
const { findBlocks, statusTtl, STATUS_SCAN_BUDGET_MS, ACTION_SCAN_BUDGET_MS } = require('./common');
const { cropKey, farmKey } = require('./reservations');
const {
  CROPS, CROP_ALIASES, TILLABLE, SOIL, REPLACEABLE,
  cropDefinition, normalizeCrop, cropAge, isMatureCrop
} = require('../world/crops');

const ANIMALS = {
  cow: 'wheat', sheep: 'wheat', pig: 'carrot', chicken: 'wheat_seeds', rabbit: 'carrot', goat: 'wheat', mooshroom: 'wheat'
};
const WATER = new Set(['water', 'flowing_water']);
const ANIMAL_FEED_COOLDOWN_MS = 300000;
// A farm-establishment scan is a deliberate action, not a dashboard poll, so it
// may spend a little longer than ACTION_SCAN_BUDGET_MS while still guaranteeing
// that one scan cannot occupy the event loop for seconds.
const FARM_SCAN_BUDGET_MS = 25;

function keyOf(pos) { return `${pos.x},${pos.y},${pos.z}`; }

// Work reach for harvesting/planting. Vanilla block reach is about five
// blocks; four is the stance range the old code asked the pathfinder for, and
// moving again once already inside it only added a second path request per
// crop (two per harvest+replant cycle) without changing the outcome.
const WORK_REACH = 4;

/**
 * Crop and animal farming.
 *
 * Harvesting is maturity-gated from real block states. Wheat/carrot/potato/
 * beetroot crops are replanted and verified; pumpkin/melon stems stay in place
 * and their fruit is harvested. Establishing a farm tills soil with a real
 * hoe, digs and fills irrigation cells from a water bucket, and plants only on
 * verified farmland. No crop is counted as harvested or planted from a call
 * result alone.
 */
class FarmingController {
  constructor({ bot, memory = null, home = null, logger = null, farmRadius = 24, reservations = null } = {}) {
    if (!bot) throw new Error('FarmingController requires a bot');
    this.bot = bot;
    this.memory = memory;
    this.reservations = reservations || null;
    this.home = home ? { ...home } : null;
    this.logger = logger || new Logger({ level: 'warn' });
    this.farmRadius = farmRadius;
    this.stats = {
      harvested: 0, replanted: 0, animalsFed: 0, farmsScanned: 0, produce: 0,
      immatureSkipped: 0, plotsPrepared: 0, tilled: 0, waterPlaced: 0, planted: 0, crafted: 0, animalsBred: 0,
      cropsReserved: 0, plotsReserved: 0
    };
    this.farmPlots = [];
    this.lastPlot = null;
    // A farm is a persistent location, not a radius around wherever the bot
    // happens to stand. Keep a bounded registry of real plots (id, origin,
    // dimension, boundary, crop, cells, workers and timestamps) in team memory
    // so multiple farms survive a reconnect and can be inspected by the team.
    this.farmRegistry = [];
    this.farmState = 'IDLE';
    this.lastFarmAction = null;
    const rememberedRegistry = this.memory && typeof this.memory.getFact === 'function'
      ? this.memory.getFact('farm_registry')
      : null;
    if (Array.isArray(rememberedRegistry)) {
      this.farmRegistry = rememberedRegistry
        .filter((record) => record && record.id && record.origin && Array.isArray(record.cells) && record.cells.length)
        .slice(-16)
        .map((record) => ({ ...record }));
    }
    // `_preparePlot` already writes the active plot to team memory, but the
    // controller never read it back after a reconnect or a fresh action object.
    // Restore it so a farmer cannot start a second farm just because the
    // process restarted.
    const remembered = this.memory && typeof this.memory.getFact === 'function'
      ? this.memory.getFact('farm_plot')
      : null;
    if (remembered && remembered.origin && Array.isArray(remembered.cells) && remembered.cells.length) {
      this.lastPlot = { ...remembered, restored: true, restoredAt: Date.now() };
      if (!this.farmRegistry.some((record) => record.id === this.lastPlot.id)) this._recordFarm(this.lastPlot);
    } else if (this.farmRegistry.length) {
      // No active pointer, but the registry is still evidence of a real farm.
      const newest = this.farmRegistry[this.farmRegistry.length - 1];
      this.lastPlot = { ...newest, restored: true, restoredAt: Date.now() };
    }
    this.farmState = 'IDLE';
    this.lastFarmAction = null;
    this.stopRequested = false;
    this._statusCache = null;
    this._animalCooldowns = new Map();
    this._nextPlantAttempt = 0;
  }

  _setFarmState(state, detail = null) {
    if (!state) return this.farmState;
    this.farmState = state;
    this.lastFarmAction = { state, at: Date.now(), ...(detail && typeof detail === 'object' ? detail : {}) };
    return this.farmState;
  }

  _farmBoundary(cells) {
    const list = Array.isArray(cells) ? cells : [];
    const xs = list.map((cell) => Number(cell.x)).filter(Number.isFinite);
    const ys = list.map((cell) => Number(cell.y)).filter(Number.isFinite);
    const zs = list.map((cell) => Number(cell.z)).filter(Number.isFinite);
    if (!list.length || !xs.length || !ys.length || !zs.length) return null;
    return {
      min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) },
      max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) }
    };
  }

  _recordFarm(plot, updates = {}) {
    if (!plot || !plot.origin || !Array.isArray(plot.cells) || !plot.cells.length) return null;
    const origin = { x: Number(plot.origin.x), y: Number(plot.origin.y), z: Number(plot.origin.z) };
    if (![origin.x, origin.y, origin.z].every(Number.isFinite)) return null;
    const id = plot.id || `farm:${origin.x},${origin.y},${origin.z}`;
    const existing = this.farmRegistry.find((record) => record.id === id) || {};
    const cells = plot.cells
      .filter((cell) => cell && [cell.x, cell.y, cell.z].every((value) => Number.isFinite(Number(value))))
      .slice(0, 512)
      .map((cell) => ({ x: Number(cell.x), y: Number(cell.y), z: Number(cell.z) }));
    const workers = new Set([...(Array.isArray(existing.assignedWorkers) ? existing.assignedWorkers : []), this.bot.name]);
    const record = {
      ...existing,
      id,
      origin,
      dimension: plot.dimension || (this.bot && this.bot.dimension) || 'overworld',
      side: plot.side || existing.side || null,
      crop: plot.crop || existing.crop || null,
      cells,
      cellCount: cells.length,
      boundary: this._farmBoundary(cells),
      watered: Boolean(plot.watered || existing.watered),
      preparedAt: plot.preparedAt || existing.preparedAt || Date.now(),
      lastSeenAt: Date.now(),
      lastHarvestAt: existing.lastHarvestAt || null,
      state: this.farmState,
      safe: updates.safe === undefined ? (existing.safe === undefined ? true : existing.safe) : Boolean(updates.safe),
      assignedWorkers: [...workers],
      ...updates
    };
    plot.id = id;
    this.farmRegistry = this.farmRegistry.filter((row) => row.id !== id);
    this.farmRegistry.push(record);
    if (this.farmRegistry.length > 16) this.farmRegistry.splice(0, this.farmRegistry.length - 16);
    if (this.memory && typeof this.memory.setFact === 'function') {
      this.memory.setFact('farm_registry', this.farmRegistry.map((row) => ({ ...row })));
    }
    return record;
  }

  _farmAnchor() {
    const plot = this.lastPlot;
    if (!plot) return null;
    const cells = Array.isArray(plot.cells) ? plot.cells : [];
    const xs = cells.map((cell) => Number(cell.x)).filter(Number.isFinite);
    const zs = cells.map((cell) => Number(cell.z)).filter(Number.isFinite);
    return {
      id: plot.id || null,
      origin: plot.origin ? { ...plot.origin } : null,
      dimension: plot.dimension || (this.bot && this.bot.dimension) || 'overworld',
      side: plot.side || null,
      crop: plot.crop || null,
      cells: cells.length,
      watered: Boolean(plot.watered),
      boundary: cells.length ? {
        min: { x: Math.min(...xs), y: Math.min(...cells.map((cell) => Number(cell.y))), z: Math.min(...zs) },
        max: { x: Math.max(...xs), y: Math.max(...cells.map((cell) => Number(cell.y))), z: Math.max(...zs) }
      } : null,
      preparedAt: plot.preparedAt || null,
      restored: Boolean(plot.restored)
    };
  }

  status() {
    const position = this.bot.position || { x: 0, y: 0, z: 0 };
    const now = Date.now();
    const moved = this._statusCache ? Math.hypot(position.x - this._statusCache.center.x, position.z - this._statusCache.center.z) : Infinity;
    // A dashboard poll used to scan a 25x17x17 volume per bot synchronously,
    // which on the live server froze the loop for tens of seconds. The cache is
    // now staggered across the roster and the scan itself is time-bounded.
    const ttl = statusTtl(this.bot.name, 3);
    if (!this._statusCache || moved > 8 || now - this._statusCache.at > ttl) {
      this._statusCache = {
        center: { x: position.x, z: position.z },
        at: now,
        crops: this.scanCrops({ radius: 10, budgetMs: STATUS_SCAN_BUDGET_MS }),
        animals: this.countAnimals()
      };
    }
    const crops = this._statusCache.crops;
    return {
      bot: this.bot.name,
      crops: crops.slice(0, 12),
      cropCount: crops.length,
      matureCount: crops.filter((crop) => crop.mature).length,
      immatureCount: crops.filter((crop) => !crop.mature).length,
      seeds: Object.entries(CROPS).map(([crop, def]) => ({ crop, seed: def.seed, count: this.bot.countItem(def.seed) })).filter((s) => s.count > 0),
      animals: this._statusCache.animals,
      farms: this.farmPlots.slice(-5),
      farmRegistry: this.farmRegistry.slice(-8).map((record) => ({
        id: record.id,
        origin: record.origin ? { ...record.origin } : null,
        dimension: record.dimension || null,
        crop: record.crop || null,
        cells: record.cellCount || (Array.isArray(record.cells) ? record.cells.length : 0),
        boundary: record.boundary ? { min: { ...record.boundary.min }, max: { ...record.boundary.max } } : null,
        watered: Boolean(record.watered),
        state: record.state || 'IDLE',
        safe: record.safe !== false,
        assignedWorkers: Array.isArray(record.assignedWorkers) ? [...record.assignedWorkers] : [],
        preparedAt: record.preparedAt || null,
        lastSeenAt: record.lastSeenAt || null,
        lastHarvestAt: record.lastHarvestAt || null
      })),
      plot: this.lastPlot,
      state: this.farmState,
      activeFarm: this._farmAnchor(),
      lastFarmAction: this.lastFarmAction,
      stopped: Boolean(this.stopRequested),
      stats: { ...this.stats }
    };
  }

  _block(pos) {
    if (!pos || typeof this.bot.getBlock !== 'function') return null;
    try { return this.bot.getBlock(pos); } catch (_) { return null; }
  }

  _name(pos) { const block = this._block(pos); return block ? String(block.name).replace(/^minecraft:/, '') : null; }

  _isReplaceable(blockOrName) {
    const name = typeof blockOrName === 'string' ? blockOrName : blockOrName && blockOrName.name;
    return REPLACEABLE.has(String(name || '').replace(/^minecraft:/, ''));
  }

  _inventory() { return { ...(this.bot.inventory || {}) }; }

  scanCrops({ radius = this.farmRadius, crop = null, budgetMs = 0 } = {}) {
    this.stats.farmsScanned++;
    let wanted;
    const raw = crop ? String(crop).toLowerCase() : null;
    if (raw && raw !== 'all' && raw !== 'harvest') {
      const name = normalizeCrop(raw);
      if (!name) return [];
      wanted = [name];
    } else {
      wanted = Object.keys(CROPS);
    }
    return findBlocks(this.bot, wanted, { radius, limit: 200, budgetMs })
      .map((found) => {
        const block = this._block(found) || found;
        const def = cropDefinition(found.name);
        // A pitcher plant exposes upper and lower halves for one crop.
        if (block && block.properties && block.properties.half === 'upper') return null;
        return {
          ...found,
          crop: found.name,
          age: cropAge(block),
          maxAge: def ? def.maxAge : null,
          mature: isMatureCrop(block),
          distance: Math.round(distance(this.bot.position, found))
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.distance - b.distance);
  }

  stop() {
    this.stopRequested = true;
    const state = this._setFarmState('PAUSED', { reason: 'operator stop' });
    return { ok: true, bot: this.bot.name, stopped: true, state };
  }

  _begin() {
    this.stopRequested = false;
    return true;
  }

  cropCount({ radius = this.farmRadius, crop = null } = {}) { return this.scanCrops({ radius, crop }).length; }

  countAnimals() {
    const animals = (this.bot.entitiesNear ? this.bot.entitiesNear(this.farmRadius) : []).filter((e) => ANIMALS[e.name || e.type]);
    return animals.length;
  }

  _findStemFruit(pos, def) {
    if (!def || !def.stem || !def.fruit) return null;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [0, -1]) {
        const target = { x: pos.x + dx, y: pos.y + dy, z: pos.z + dz };
        if (this._name(target) === def.fruit) return target;
      }
    }
    return null;
  }

  async harvest(pos, { force = false } = {}) {
    const block = this._block(pos);
    const def = cropDefinition(block && block.name);
    if (!block || !def) return { ok: false, error: `not a crop: ${block ? block.name : 'air'}` };
    if (block.name === 'pitcher_crop' && block.properties && block.properties.half === 'upper') {
      return { ok: false, skipped: true, error: 'pitcher upper half is harvested via the lower block' };
    }
    const age = cropAge(block);
    if (!force && !isMatureCrop(block)) {
      this.stats.immatureSkipped++;
      return { ok: false, immature: true, crop: block.name, age, maxAge: def.maxAge, error: `${block.name} is still growing (${age ?? '?'}/${def.maxAge})` };
    }

    // One crop has one harvest owner. Without a lease two bots on the same
    // field dig the same block; one gets the drop and the other reports a
    // failed harvest after the server has already removed it.
    const key = cropKey(pos);
    let lease = null;
    if (this.reservations) {
      lease = this.reservations.claim(key, this.bot.name, { ttlMs: 60000 });
      if (!lease.ok) {
        this.stats.cropsReserved = (this.stats.cropsReserved || 0) + 1;
        return {
          ok: false, code: 'RESERVED', reserved: true, crop: block.name,
          holder: lease.owner, position: { ...pos },
          error: `crop is already claimed by ${lease.owner}`
        };
      }
    }
    try {
      return await this._harvestClaimed(pos, block, def, age);
    } finally {
      if (lease && lease.ok) this.reservations.release(key, this.bot.name);
    }
  }

  /** Harvest body after the per-crop lease has been acquired. */
  async _harvestClaimed(pos, block, def, age) {
    // Pumpkin/melon: harvest the fruit and leave the mature stem alive.
    if (def.stem) {
      const fruit = this._findStemFruit(pos, def);
      if (!fruit) return { ok: false, skipped: true, mature: true, crop: block.name, error: `mature ${block.name} has no fruit yet` };
      const before = this._inventory();
      if (distance(this.bot.position, fruit) > WORK_REACH) {
        const move = await this.bot.goTo(fruit, { range: WORK_REACH });
        if (move && move.ok === false) return { ok: false, error: move.error };
      }
      const dig = await this.bot.digBlock(fruit, {});
      if (!dig.ok) return { ok: false, error: dig.error };
      if (typeof this.bot.collectDrops === 'function') await this.bot.collectDrops(6);
      const after = this._inventory();
      const produced = Math.max(0, Number(after[def.produce] || 0) - Number(before[def.produce] || 0));
      if (this._name(fruit) === def.fruit) return { ok: false, error: `fruit ${def.fruit} was not removed from the world` };
      if (this._name(pos) !== block.name) return { ok: false, error: `${block.name} stem was lost while harvesting its fruit` };
      this.stats.harvested++;
      this.stats.produce += produced;
      this._statusCache = null;
      this._rememberPlot(block.name, pos);
      this._observe(block.name, pos, true);
      return {
        ok: true, crop: block.name, harvestedBlock: def.fruit, produce: def.produce, produced,
        harvested: 1, replanted: false, stemKept: true, mature: true, age
      };
    }

    const before = this._inventory();
    if (distance(this.bot.position, pos) > WORK_REACH) {
      const move = await this.bot.goTo(pos, { range: WORK_REACH });
      if (move && move.ok === false) return { ok: false, error: move.error };
    }
    const dig = await this.bot.digBlock(pos, {});
    if (!dig.ok) return { ok: false, error: dig.error };
    // The server confirms a block change a tick or two after the dig packet.
    // Checking once, immediately, made a successful harvest look like a failed
    // one and skipped the replant that should follow it.
    let cleared = this._name(pos);
    for (let i = 0; i < 8 && cleared === block.name; i++) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      cleared = this._name(pos);
    }
    if (cleared === block.name) return { ok: false, error: `crop ${block.name} was not removed from the world` };
    if (typeof this.bot.collectDrops === 'function') await this.bot.collectDrops(6);
    const after = this._inventory();
    const produced = Math.max(0, Number(after[def.produce] || 0) - Number(before[def.produce] || 0));
    const seeds = def.seed === def.produce ? produced : Math.max(0, Number(after[def.seed] || 0) - Number(before[def.seed] || 0));

    const replant = await this.replant(pos, def.seed, block.name);
    this.stats.harvested++;
    this.stats.produce += produced;
    this._statusCache = null;
    this._rememberPlot(block.name, pos);
    this._observe(block.name, pos, replant.ok);
    return {
      ok: true, crop: block.name, produce: def.produce, produced, seeds,
      harvested: 1, replanted: replant.ok, replantError: replant.error,
      replantPosition: replant.position, mature: true, age
    };
  }

  _observe(crop, position, replanted) {
    if (!this.memory || typeof this.memory.observe !== 'function') return;
    this.memory.observe({
      type: 'FARM', resource: crop, position: { ...position }, reportedBy: this.bot.name,
      confidence: 0.95, data: { harvested: true, replanted }
    });
  }

  _rememberPlot(crop, position) {
    const known = this.farmPlots.find((plot) => plot.position.x === position.x && plot.position.y === position.y && plot.position.z === position.z);
    const entry = { crop, position: { ...position }, at: Date.now() };
    if (known) Object.assign(known, entry);
    else this.farmPlots.push(entry);
    if (this.farmPlots.length > 40) this.farmPlots.shift();
  }

  async replant(pos, seed, cropName = null) {
    if (!seed) return { ok: false, error: 'no seed for this crop' };
    const existing = this._block(pos);
    if (cropName && existing && String(existing.name).replace(/^minecraft:/, '') === cropName) {
      return { ok: true, already: true, position: { ...pos } };
    }
    const belowPos = { x: pos.x, y: pos.y - 1, z: pos.z };
    const below = this._block(belowPos);
    if (!below) return { ok: false, error: 'soil below the crop is unloaded' };
    if (below.name !== 'farmland') {
      const tilled = await this.till(belowPos);
      if (!tilled.ok) return { ok: false, error: `soil is not farmland and could not be tilled: ${tilled.error}` };
    }
    if (this.bot.countItem(seed) < 1) return { ok: false, error: `no ${seed}` };
    const name = cropName || normalizeCrop(seed.replace(/_seeds$/, '')) || null;
    return this._plantAt(pos, name, seed, { replant: true });
  }

  async _plantAt(pos, cropName, seed, { replant = false } = {}) {
    if (!cropName) return { ok: false, error: 'unknown crop block' };
    const current = this._block(pos);
    if (!current) return { ok: false, error: 'planting position is unloaded' };
    if (String(current.name).replace(/^minecraft:/, '') === cropName) return { ok: true, already: true, position: { ...pos } };
    if (!this._isReplaceable(current)) return { ok: false, error: `planting position occupied by ${current.name}` };
    const below = this._block({ x: pos.x, y: pos.y - 1, z: pos.z });
    if (!below || below.name !== 'farmland') return { ok: false, error: 'crops can only be planted on farmland' };
    const def = CROPS[cropName];
    if (def && def.double) {
      const above = this._block({ x: pos.x, y: pos.y + 1, z: pos.z });
      if (!above || !this._isReplaceable(above)) return { ok: false, error: `tall crop needs a clear second block (${above ? above.name : 'unloaded'})` };
    }
    if (distance(this.bot.position, pos) > WORK_REACH) {
      const move = await this.bot.goTo(pos, { range: WORK_REACH });
      if (move && move.ok === false) return { ok: false, error: move.error };
    }
    const placed = await this.bot.placeBlock(pos, seed);
    if (!placed.ok) return { ...placed, error: placed.error || `could not place ${seed}` };
    // The simulator stores the held item; the live server stores the crop
    // block. Mirror the server transition in the mock world, then verify the
    // final block through getBlock in both cases.
    const world = this.bot.world;
    if (world && world.overrides instanceof Map && typeof world.setBlock === 'function') {
      world.setBlock(pos, cropName, { age: 0, ...(def && def.double ? { half: 'lower' } : {}) });
      if (def && def.double) world.setBlock({ x: pos.x, y: pos.y + 1, z: pos.z }, cropName, { age: 0, half: 'upper' });
    }
    let actual = this._name(pos);
    for (let i = 0; i < 6 && actual !== cropName; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      actual = this._name(pos);
    }
    if (actual !== cropName) return { ok: false, position: { ...pos }, error: `placed block is ${actual || 'unknown'}, expected ${cropName}` };
    if (replant) this.stats.replanted++;
    this._statusCache = null;
    return { ok: true, position: { ...pos }, crop: cropName, seed };
  }

  async harvestAll({ radius = this.farmRadius, limit = 32, crop = null, types = null, matureOnly = true } = {}) {
    this._setFarmState('SCANNING');
    this._begin();
    const requested = crop !== null && crop !== undefined ? crop : types;
    const requestedName = requested ? String(requested).toLowerCase() : null;
    const explicitAll = requestedName === 'all' || requestedName === 'harvest';
    if (requested && !explicitAll && !normalizeCrop(requested)) {
      this._setFarmState('FAILED', { code: 'UNKNOWN_CROP', crop: requested });
      return { ok: false, code: 'UNKNOWN_CROP', scanOk: false, harvested: 0, produced: 0, results: [], error: `unknown crop ${requested}` };
    }
    const wanted = explicitAll ? null : normalizeCrop(requested);
    // The scan is indexed through the adapter's world view, so a 24-block
    // radius is cheap and, unlike the old 6 ms cube walk, actually reaches the
    // crops around the bot. Keep the budget for adapters that must fall back
    // to the bounded cube scan.
    const scanned = this.scanCrops({ radius, crop: wanted, budgetMs: ACTION_SCAN_BUDGET_MS });
    const matureCrops = scanned.filter((entry) => entry.mature);
    // Apply the work limit AFTER the maturity filter. Taking the nearest 16
    // blocks and only then discarding immature ones let a bed of seedlings hide
    // every ripe crop in the field: the action reported "no mature crops"
    // while a fully grown harvest stood one block further away.
    const crops = (matureOnly ? matureCrops : scanned).filter((entry) => {
      if (!matureOnly) return true;
      const block = this._block(entry);
      return Boolean(block && cropDefinition(block.name) && isMatureCrop(block));
    }).slice(0, limit);
    const immature = scanned.filter((entry) => !entry.mature);
    if (!crops.length) {
      // Finding nothing to harvest is not a harvest. The old `ok:true, idle:true`
      // made `farm all` report five successes on a bare field and hid a fleet
      // whose bots were standing in the wrong place.
      const code = !scanned.length ? 'NO_CROPS' : (!matureCrops.length ? 'NO_MATURE_CROPS' : 'NO_HARVESTABLE_CROPS');
      this._setFarmState(scanned.length ? 'WAITING_FOR_GROWTH' : 'IDLE', { code, standing: scanned.length });
      return {
        ok: false, idle: true, code, scanOk: true, harvested: 0, produced: 0, standing: scanned.length,
        mature: matureCrops.length, immature: immature.length, results: [], crop: wanted,
        skipped: immature.slice(0, 20),
        reason: scanned.length
          ? (wanted ? `no mature ${wanted} crops nearby` : 'no mature crops nearby')
          : (wanted ? `no ${wanted} crops nearby` : 'no crops nearby')
      };
    }
    const results = [];
    let produced = 0;
    let harvested = 0;
    let reserved = 0;
    let contended = 0;
    for (const target of crops) {
      // Yield between crops so a cancellation/watchdog and client ticks run.
      await new Promise((resolve) => setImmediate(resolve));
      if (this.stopRequested) break;
      const block = this._block(target);
      // The scan and the dig are separated by event-loop turns. A teammate can
      // legally harvest the same crop first; the target then disappears (or is
      // replaced by its immature replant). That is contention, not a broken
      // harvest, so it must not inflate the failed count.
      if (!block || !cropDefinition(block.name)) {
        contended++;
        results.push({
          ok: false, code: 'TARGET_GONE', contended: true, lost: true,
          position: { x: target.x, y: target.y, z: target.z },
          error: 'the crop changed after the scan; a teammate harvested it first'
        });
        continue;
      }
      if (matureOnly && !isMatureCrop(block)) {
        this.stats.immatureSkipped++;
        contended++;
        results.push({
          ok: false, code: 'TARGET_GONE', contended: true, lost: true,
          crop: block.name, position: { x: target.x, y: target.y, z: target.z },
          error: 'the crop was already harvested and replanted by a teammate'
        });
        continue;
      }
      const holder = this.reservations ? this.reservations.holder(cropKey(target)) : null;
      if (holder && holder.owner !== this.bot.name) {
        reserved++;
        results.push({
          ok: false, code: 'RESERVED', reserved: true, holder: holder.owner,
          crop: block.name, position: { x: target.x, y: target.y, z: target.z },
          error: `crop is already claimed by ${holder.owner}`
        });
        continue;
      }
      const result = await this.harvest(target);
      results.push(result);
      if (result.ok) {
        harvested += result.harvested || 0;
        produced += result.produced || 0;
      } else if (result.reserved) {
        reserved++;
      } else if (/not a crop/i.test(String(result.error || ''))) {
        // The block vanished between the pre-check and harvest()'s own read.
        result.code = 'TARGET_GONE';
        result.contended = true;
        result.lost = true;
        contended++;
      }
    }
    // A lease held by a teammate is deferral, not a failed harvest.
    const failures = results.filter((result) => !result.ok && !result.reserved && !result.contended);
    const deferred = reserved + contended;
    const idle = harvested === 0 && deferred === 0;
    const code = harvested > 0 ? null
      : reserved > 0 ? 'RESERVED'
        : contended > 0 ? 'CONTENDED'
          : 'HARVEST_FAILED';
    this._setFarmState(harvested > 0 ? 'IDLE' : (code === 'HARVEST_FAILED' ? 'FAILED' : 'WAITING_FOR_GROWTH'), { code, harvested, standing: scanned.length });
    if (this.lastPlot) this._recordFarm(this.lastPlot, harvested > 0 ? { lastHarvestAt: Date.now(), safe: true } : {});
    return {
      ok: harvested > 0, code, scanOk: true,
      crop: wanted, harvested, produced, immature: immature.length,
      standing: scanned.length,
      mature: matureCrops.length, failed: failures.length,
      reserved, contended, deferred,
      firstError: failures.length ? failures[0].error : null,
      skipped: immature.slice(0, 20), results,
      idle,
      reason: harvested > 0 ? null
        : reserved > 0
          ? `all ${reserved} mature crop(s) are claimed by teammates`
          : contended > 0
            ? `${contended} mature crop(s) were harvested by teammates after this bot scanned them`
            : 'mature crops were found but none could be harvested'
    };
  }

  // ------------------------------------------------------------------
  // Farm establishment: real soil, real hoe, real water, verified crops.
  // ------------------------------------------------------------------
  async _ensureHoe() {
    const held = typeof this.bot.bestToolFor === 'function' ? this.bot.bestToolFor('hoe') : null;
    if (held) return { ok: true, tool: held.name || held };
    const direct = Object.keys(this.bot.inventory || {}).find((name) => /_hoe$/.test(name) && this.bot.countItem(name) > 0);
    if (direct) return { ok: true, tool: direct };
    if (this.inventory && typeof this.inventory.ensureMaterials === 'function'
      && (this.bot.countItem('oak_planks') < 2 || this.bot.countItem('stick') < 2)) {
      await this.inventory.ensureMaterials({ oak_planks: 2, stick: 2 }).catch(() => null);
    }
    if (this.bot.countItem('oak_planks') < 2) {
      const log = Object.keys(this.bot.inventory || {}).find((name) => /_log$/.test(name) && this.bot.countItem(name) > 0);
      if (log && typeof this.bot.craft === 'function') {
        const crafted = await this.bot.craft(log.replace(/_log$/, '_planks'), 1).catch((err) => ({ ok: false, error: err.message }));
        if (!crafted.ok) return { ok: false, error: `cannot mill planks for a hoe: ${crafted.error}` };
      }
    }
    if (this.bot.countItem('stick') < 2 && this.bot.countItem('oak_planks') >= 2 && typeof this.bot.craft === 'function') {
      await this.bot.craft('stick', 1).catch(() => null);
    }
    if (this.bot.countItem('oak_planks') < 2 || this.bot.countItem('stick') < 2 || typeof this.bot.craft !== 'function') {
      return { ok: false, error: 'no hoe and not enough planks/sticks to craft one' };
    }
    let crafted = await this.bot.craft('wooden_hoe', 1).catch((err) => ({ ok: false, error: err.message }));
    if (!crafted.ok && /recipe|table|ingredient/i.test(String(crafted.error || ''))
      && this.inventory && typeof this.inventory._ensureCraftingTable === 'function') {
      const table = await this.inventory._ensureCraftingTable(this.home || this.bot.position).catch((err) => ({ ok: false, error: err.message }));
      if (table.ok) crafted = await this.bot.craft('wooden_hoe', 1).catch((err) => ({ ok: false, error: err.message }));
    }
    if (!crafted.ok) return { ok: false, error: `cannot craft a hoe: ${crafted.error}` };
    this.stats.crafted = (this.stats.crafted || 0) + 1;
    return { ok: true, tool: 'wooden_hoe', crafted: true };
  }

  async till(pos) {
    const block = this._block(pos);
    if (!block) return { ok: false, error: 'soil position is unloaded' };
    if (block.name === 'farmland') return { ok: true, already: true, position: { ...pos } };
    if (!TILLABLE.has(block.name)) return { ok: false, error: `${block.name} cannot be tilled` };
    const hoe = await this._ensureHoe();
    if (!hoe.ok) return hoe;
    if (typeof this.bot.tillSoil !== 'function') return { ok: false, error: 'adapter does not support tilling' };
    if (distance(this.bot.position, pos) > 4) {
      const move = await this.bot.goTo(pos, { range: 4, timeoutMs: 12000 });
      if (move && move.ok === false) return { ok: false, error: move.error };
    }
    const result = await this.bot.tillSoil(pos);
    if (!result || !result.ok) return result || { ok: false, error: 'tilling failed' };
    const after = this._name(pos);
    if (after !== 'farmland') return { ok: false, error: `tilling left ${after || 'unknown'} instead of farmland` };
    this.stats.tilled++;
    return { ...result, ok: true, tool: hoe.tool, position: { ...pos } };
  }

  _waterNear(pos, radius = 4) {
    // Vanilla farmland is hydrated by water within four blocks horizontally
    // and at most one block above it.
    for (let dz = -radius; dz <= radius; dz++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (const dy of [0, 1]) {
          const name = this._name({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz });
          if (name && WATER.has(name)) return { x: pos.x + dx, y: pos.y + dy, z: pos.z + dz };
        }
      }
    }
    return null;
  }

  _hydrated(pos) { return Boolean(this._waterNear(pos)); }

  _localSoil(origin, radius, limit = 400, { budgetMs = 0 } = {}) {
    const found = [];
    const r = Math.max(1, Math.min(radius, 24));
    const cx = Math.floor(origin.x);
    const cy = Math.floor(origin.y);
    const cz = Math.floor(origin.z);
    // Visit the bot's own level first and expand outward. The old loop started
    // at y-8 and scanned the full 49x49x17 cube before reaching the surface:
    // on the live server that is hundreds of thousands of block reads inside a
    // FARM_CROP action (11-26s) that cancellation could not interrupt.
    const offsets = [0];
    for (let d = 1; d <= r; d++) offsets.push(d, -d);
    const yOffsets = [0];
    for (let d = 1; d <= 8; d++) yOffsets.push(d, -d);
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0;
    let checked = 0;
    outer:
    for (const dy of yOffsets) {
      for (const dz of offsets) {
        for (const dx of offsets) {
          if (deadline && (++checked & 63) === 0 && Date.now() >= deadline) break outer;
          const pos = { x: cx + dx, y: cy + dy, z: cz + dz };
          const block = this._block(pos);
          if (!block || !(TILLABLE.has(block.name) || block.name === 'farmland')) continue;
          const above = this._block({ x: pos.x, y: pos.y + 1, z: pos.z });
          if (!above || !this._isReplaceable(above)) continue;
          const above2 = this._block({ x: pos.x, y: pos.y + 2, z: pos.z });
          if (!above2 || !this._isReplaceable(above2)) continue;
          found.push({ ...pos, soil: block.name, distance: distance(origin, { x: pos.x, y: pos.y + 1, z: pos.z }) });
          if (found.length >= limit) break outer;
        }
      }
    }
    return found.sort((a, b) => a.distance - b.distance);
  }

  /** True when another bot owns the farm-plot cell that contains this soil. */
  _farmAvailable(cell) {
    if (!this.reservations) return true;
    const holder = this.reservations.holder(farmKey(cell));
    return !holder || holder.owner === this.bot.name;
  }

  _readyFarmland(origin, radius, limit = 128, { budgetMs = 0 } = {}) {
    return this._localSoil(origin, radius, limit * 4, { budgetMs })
      .filter((cell) => cell.soil === 'farmland' && this._farmAvailable(cell))
      .slice(0, limit);
  }

  /**
   * A farm plot is a multi-block claim, so reserve every cell before any
   * tilling starts. Five bots planting in the same tick used to choose the same
   * nearest site, till it five times and report 5 x planted while the world held
   * one plot. All-or-nothing claiming mirrors the task board's region claim.
   */
  _claimFarmSite(site) {
    if (!this.reservations) return { ok: true, keys: [], newKeys: [] };
    const keys = [];
    const newKeys = [];
    for (const cell of site.cells) {
      const key = farmKey(cell);
      const lease = this.reservations.claim(key, this.bot.name, { ttlMs: 10 * 60 * 1000 });
      if (!lease.ok) {
        for (const held of newKeys) this.reservations.release(held, this.bot.name);
        this.stats.plotsReserved++;
        return { ok: false, code: 'RESERVED', key, holder: lease.owner };
      }
      keys.push(key);
      if (!lease.reentrant) newKeys.push(key);
    }
    return { ok: true, keys, newKeys };
  }

  /**
   * Release every plot cell this attempt owns. A lease only protects the
   * prepare/plant window; keeping it for the full ten-minute TTL made a
   * successfully planted farm look reserved to every teammate, so repeated
   * planting skipped the empty cells and the reservation table kept growing.
   * The arrays are cleared in place because the same plot object is published
   * to lastPlot and team memory.
   */
  _releaseFarmLease(record) {
    if (!record || !this.reservations) return 0;
    const keys = new Set([
      ...(Array.isArray(record.leaseKeys) ? record.leaseKeys : []),
      ...(Array.isArray(record.leaseNewKeys) ? record.leaseNewKeys : [])
    ]);
    let released = 0;
    for (const key of keys) {
      const result = this.reservations.release(key, this.bot.name);
      if (result && result.released) released++;
    }
    if (Array.isArray(record.leaseKeys)) record.leaseKeys.length = 0;
    if (Array.isArray(record.leaseNewKeys)) record.leaseNewKeys.length = 0;
    record.leaseReleasedAt = Date.now();
    return released;
  }

  _discardFarmSite(site) {
    if (!site || !this.reservations) return 0;
    // `leaseNewKeys` alone missed reentrant leases refreshed by this attempt.
    // Release the full owned set so an abandoned site is immediately reusable.
    const released = this._releaseFarmLease(site);
    if (Array.isArray(site.leaseNewKeys)) site.leaseNewKeys.length = 0;
    return released;
  }

  _flatPlot(origin, side, radius, def, { budgetMs = 0 } = {}) {
    const baseY = Math.floor(origin.y) - 1;
    const half = Math.floor(side / 2);
    const anchors = [];
    // Anchor a new plot at the farmer's farm origin. Using home here re-searched
    // the ground around home even when plantCrops had deliberately chosen a
    // farm far away, so the bot walked home to prepare a second plot.
    const centre = origin || this.home;
    for (let r = Math.max(3, side); r <= radius; r += 2) {
      for (let dz = -r; dz <= r; dz += 2) {
        for (let dx = -r; dx <= r; dx += 2) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          anchors.push({ x: Math.floor(centre.x) + dx, z: Math.floor(centre.z) + dz });
        }
      }
    }
    const base = this.memory && typeof this.memory.getFact === 'function' ? this.memory.getFact('base_anchor') : null;
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0;
    for (const anchor of anchors) {
      if (deadline && Date.now() >= deadline) return null;
      if (base && Math.hypot(anchor.x - base.x, anchor.z - base.z) < half + 4) continue;
      if (Math.hypot(anchor.x - centre.x, anchor.z - centre.z) < Math.max(2, half)) continue;
      const minX = anchor.x - half;
      const minZ = anchor.z - half;
      const cells = [];
      let valid = true;
      for (let z = minZ; z < minZ + side && valid; z++) {
        if (deadline && Date.now() >= deadline) return null;
        for (let x = minX; x < minX + side; x++) {
          const ground = this._block({ x, y: baseY, z });
          if (!ground || !(TILLABLE.has(ground.name) || ground.name === 'farmland')) { valid = false; break; }
          const above = this._block({ x, y: baseY + 1, z });
          const above2 = this._block({ x, y: baseY + 2, z });
          if (!above || !this._isReplaceable(above) || !above2 || !this._isReplaceable(above2)) { valid = false; break; }
          cells.push({ x, y: baseY, z });
        }
      }
      if (valid && cells.length === side * side) {
        const site = { origin: { x: minX, y: baseY, z: minZ }, side, cells, distance: distance(origin, anchor), crop: def ? def.seed : null };
        const claim = this._claimFarmSite(site);
        if (!claim.ok) continue;
        site.leaseKeys = claim.keys;
        site.leaseNewKeys = claim.newKeys;
        return site;
      }
    }
    return null;
  }

  _waterLayout(site, def) {
    if (!site) return [];
    const side = site.side;
    if (side <= 5) {
      const c = Math.floor(side / 2);
      return [{ x: site.origin.x + c, y: site.origin.y, z: site.origin.z + c }];
    }
    const cells = [];
    for (let z = 2; z < side - 1; z += 4) {
      for (let x = 2; x < side - 1; x += 4) {
        cells.push({ x: site.origin.x + x, y: site.origin.y, z: site.origin.z + z });
      }
    }
    return cells;
  }

  _selectPlantCells(cells, count, def) {
    if (!def || !def.stem) return cells.slice(0, count);
    const selected = [];
    const reserved = new Set();
    for (const cell of cells) {
      if (selected.length >= count) break;
      const k = keyOf(cell);
      if (reserved.has(k)) continue;
      const neighbour = cells.find((other) => {
        if (other === cell) return false;
        if (reserved.has(keyOf(other))) return false;
        return (Math.abs(other.x - cell.x) === 1 && other.z === cell.z) || (Math.abs(other.z - cell.z) === 1 && other.x === cell.x);
      });
      if (!neighbour) continue;
      selected.push(cell);
      reserved.add(keyOf(neighbour));
    }
    return selected;
  }

  async _preparePlot({ count, radius, origin, def }) {
    const multiplier = def.stem ? 32 / 15 : 16 / 15;
    let side = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, count) * multiplier)));
    if (def.stem) side += 1;
    side = Math.min(side, 15);
    let site = this._flatPlot(origin, side, radius, def, { budgetMs: FARM_SCAN_BUDGET_MS });
    if (!site) site = this._flatPlot(origin, Math.max(3, side - 2), radius, def, { budgetMs: FARM_SCAN_BUDGET_MS });
    if (!site) return { ok: false, error: 'no flat clear ground near home for a farm plot' };

    // Clear vegetation above every cell. Crops/blocks are never overwritten:
    // the site scan already rejected occupied cells.
    const blockedCells = new Set();
    for (const cell of [...site.cells]) {
      if (this.stopRequested) {
        this._discardFarmSite(site);
        return { ok: false, error: 'farm preparation cancelled' };
      }
      await new Promise((resolve) => setImmediate(resolve));
      const above = this._block({ x: cell.x, y: cell.y + 1, z: cell.z });
      if (!above || ['air', 'cave_air'].includes(above.name) || !this._isReplaceable(above)) continue;
      await this.bot.goTo({ x: cell.x, y: cell.y + 1, z: cell.z }, { range: 4 });
      const dig = await this.bot.digBlock({ x: cell.x, y: cell.y + 1, z: cell.z });
      // Do not trust the adapter's `ok`: a failed or unverified clearance would
      // leave a plant standing in a cell the plot is about to plant into.
      const after = this._block({ x: cell.x, y: cell.y + 1, z: cell.z });
      const cleared = Boolean(dig) && dig.ok !== false
        && (!after || ['air', 'cave_air'].includes(String(after.name).replace(/^minecraft:/, '')));
      if (!cleared) blockedCells.add(keyOf(cell));
    }
    if (blockedCells.size) {
      // Grow on the cells that are genuinely free rather than reserving and
      // watering a plot that still has vegetation standing in it.
      site.cells = site.cells.filter((cell) => !blockedCells.has(keyOf(cell)));
      if (!site.cells.length) {
        this._discardFarmSite(site);
        return { ok: false, error: `could not clear the vegetation above ${blockedCells.size} farm cell(s)` };
      }
    }

    const waterPositions = this._waterLayout(site, def);
    const canWater = this.bot.countItem('water_bucket') > 0;
    const waterKeys = new Set(canWater ? waterPositions.map(keyOf) : []);
    const farmCells = site.cells.filter((cell) => !waterKeys.has(keyOf(cell)));
    const tilled = [];
    let firstTillError = null;
    for (const cell of farmCells) {
      if (this.stopRequested) {
        this._discardFarmSite(site);
        return { ok: false, error: 'farm preparation cancelled' };
      }
      await new Promise((resolve) => setImmediate(resolve));
      const before = this._name(cell);
      if (before === 'farmland') { tilled.push(cell); continue; }
      const result = await this.till(cell);
      if (result.ok) tilled.push(cell);
      else if (!firstTillError) {
        firstTillError = result.error;
        if (/no hoe|not enough planks|cannot craft a hoe/i.test(String(result.error || ''))) break;
      }
    }
    if (!tilled.length) {
      this._discardFarmSite(site);
      return { ok: false, error: firstTillError || 'could not till any farm cell' };
    }

    let waterPlaced = 0;
    const waterCells = [];
    let bucket = this.bot.countItem('water_bucket');
    for (const water of waterPositions) {
      if (bucket < 1) break;
      if (this.stopRequested) {
        this._discardFarmSite(site);
        return { ok: false, error: 'farm preparation cancelled' };
      }
      const existing = this._name(water);
      if (existing && WATER.has(existing)) { waterPlaced++; waterCells.push({ ...water }); continue; }
      if (distance(this.bot.position, water) > 4) {
        const move = await this.bot.goTo(water, { range: 4, timeoutMs: 12000 });
        if (move && move.ok === false) continue;
      }
      const dig = await this.bot.digBlock(water);
      if (!dig.ok) continue;
      const placed = await this.bot.placeBlock(water, 'water_bucket');
      if (!placed.ok || !WATER.has(this._name(water))) {
        // Do not leave a hole in the plot: put soil back when possible.
        if (this.bot.countItem('dirt') > 0) await this.bot.placeBlock(water, 'dirt');
        continue;
      }
      waterPlaced++;
      waterCells.push({ ...water });
      bucket--;
      this.stats.waterPlaced++;
    }

    // Simulator has no fluid tick; set the moisture state the live server
    // would compute so growth and status reflect the real irrigation.
    const world = this.bot.world;
    if (world && world.overrides instanceof Map && typeof world.setBlock === 'function') {
      for (const cell of tilled) {
        if (this._hydrated(cell)) world.setBlock(cell, 'farmland', { moisture: 7 });
      }
    }

    const usable = tilled.filter((cell) => {
      const soil = this._name(cell);
      const above = this._block({ x: cell.x, y: cell.y + 1, z: cell.z });
      return soil === 'farmland' && above && this._isReplaceable(above);
    });
    const hydrated = usable.filter((cell) => this._hydrated(cell)).length;
    const plot = {
      layout: 'plot', origin: { ...site.origin }, side: site.side,
      cells: usable.map((cell) => ({ ...cell })), tilled: tilled.length,
      waterCells, waterPlaced, hydrated, watered: waterPlaced > 0 || hydrated > 0,
      crop: def.seed, preparedAt: Date.now(),
      leaseKeys: site.leaseKeys ? [...site.leaseKeys] : []
    };
    if (!usable.length) {
      this._discardFarmSite(site);
      this._releaseFarmLease(plot);
      return { ok: false, error: 'plot has no usable farmland', plot };
    }
    this.stats.plotsPrepared++;
    this.lastPlot = plot;
    this._recordFarm(plot);
    if (this.memory && typeof this.memory.setFact === 'function') this.memory.setFact('farm_plot', plot);
    return { ok: true, plot, cells: usable, waterPlaced, hydrated, watered: plot.watered };
  }

  async plantCrops({ crop = 'wheat', count = 16, radius = this.farmRadius } = {}) {
    this._begin();
    this._setFarmState('PLANTING');
    const name = normalizeCrop(crop === undefined || crop === null ? 'wheat' : crop);
    const def = name ? CROPS[name] : null;
    if (!def) {
      this._setFarmState('FAILED', { code: 'UNKNOWN_CROP', crop });
      return { ok: false, planted: 0, error: `unknown crop ${crop}` };
    }
    if (this.bot.countItem(def.seed) < 1) {
      this._setFarmState('FAILED', { code: 'NO_SEEDS', crop: name, seed: def.seed });
      return { ok: false, planted: 0, error: `no ${def.seed}` };
    }
    const target = Math.max(1, Math.floor(Number(count) || 1));
    const results = [];
    let planted = 0;
    let origin = this.home || this.bot.position;
    if (this.home && this.bot.position && distance(this.home, this.bot.position) > Math.max(8, radius / 2)) {
      // A farmer already standing on a plot must not be sent home to start a
      // second one. Check for local soil or standing crops first; only walk
      // home when there is genuinely no farm at the current position. The
      // local scans are bounded like every other planting preparation.
      const localRadius = Math.min(radius, 12);
      const localSoil = this._localSoil(this.bot.position, localRadius, 24, { budgetMs: FARM_SCAN_BUDGET_MS })
        .filter((cell) => cell.soil === 'farmland');
      const localCrops = localSoil.length
        ? []
        : this.scanCrops({ radius: localRadius, budgetMs: FARM_SCAN_BUDGET_MS });
      if (localSoil.length || localCrops.length) {
        origin = { ...this.bot.position };
      } else if (this.lastPlot && Array.isArray(this.lastPlot.cells) && this.lastPlot.cells.length) {
        // The controller remembers the plot it prepared. Return to that plot
        // rather than opening a new farm wherever the bot happens to be.
        const centre = this.lastPlot.cells[Math.floor(this.lastPlot.cells.length / 2)];
        const target = { x: centre.x, y: centre.y + 1, z: centre.z };
        this._setFarmState('TRAVELLING_TO_FARM', { farmId: this.lastPlot.id || null, target });
        const backToPlot = await this.bot.goTo(target, { range: 3, timeoutMs: 20000 });
        if (!backToPlot || backToPlot.ok !== false) {
          origin = target;
          this._setFarmState('SELECTING_FARM', { farmId: this.lastPlot.id || null });
        }
      } else {
        const back = await this.bot.goTo(this.home, { range: 3, timeoutMs: 20000 });
        if (!back || back.ok !== false) origin = { ...this.bot.position };
      }
    }

    // First use real, already-tilled farmland instead of building a new plot.
    const ready = this._readyFarmland(origin, radius, Math.max(target * 2, 32), { budgetMs: FARM_SCAN_BUDGET_MS });
    for (const cell of ready) {
      if (planted >= target || this.stopRequested) break;
      if (this.bot.countItem(def.seed) < 1) break;
      if (!this._isReplaceable(this._block({ x: cell.x, y: cell.y + 1, z: cell.z }))) continue;
      const result = await this._plantAt({ x: cell.x, y: cell.y + 1, z: cell.z }, name, def.seed);
      results.push(result);
      if (result.ok) planted++;
    }

    let plot = null;
    if (planted < target && !this.stopRequested && this.bot.countItem(def.seed) > 0) {
      const prepared = await this._preparePlot({ count: target - planted, radius, origin, def });
      if (prepared.ok) {
        plot = prepared.plot;
        try {
          const selected = this._selectPlantCells(prepared.cells, target - planted, def);
          for (const cell of selected) {
            if (planted >= target || this.stopRequested || this.bot.countItem(def.seed) < 1) break;
            const result = await this._plantAt({ x: cell.x, y: cell.y + 1, z: cell.z }, name, def.seed);
            results.push(result);
            if (result.ok) planted++;
          }
        } finally {
          // Planting either succeeded, stopped or threw; none of those states
          // needs a ten-minute exclusive lease on the soil.
          this._releaseFarmLease(plot);
        }
      } else if (planted === 0) {
        // A missing hoe is an honest failure, not a reason to try every cell.
        if (/no hoe|not enough planks|cannot craft a hoe/i.test(String(prepared.error || ''))) {
          this._setFarmState('FAILED', { code: 'NO_HOE', crop: name, planted });
          return { ok: false, planted, crop: name, seed: def.seed, error: prepared.error, results };
        }
        // Uneven ground: fall back to individual tillable cells rather than
        // claiming a farm that does not exist.
        const scattered = this._localSoil(origin, radius, Math.max(target * 4, 64), { budgetMs: FARM_SCAN_BUDGET_MS });
        for (const cell of scattered) {
          if (planted >= target || this.stopRequested || this.bot.countItem(def.seed) < 1) break;
          if (!this._farmAvailable(cell)) continue;
          if (cell.soil !== 'farmland') {
            const tilled = await this.till(cell);
            if (!tilled.ok) { results.push(tilled); continue; }
          }
          const result = await this._plantAt({ x: cell.x, y: cell.y + 1, z: cell.z }, name, def.seed);
          results.push(result);
          if (result.ok) planted++;
        }
        if (planted === 0) {
          this._setFarmState('FAILED', { code: 'NO_SOIL', crop: name });
          return { ok: false, planted, crop: name, seed: def.seed, error: prepared.error, results };
        }
      }
    }

    this.stats.planted += planted;
    if (this.farmPlots.length > 40) this.farmPlots.splice(0, this.farmPlots.length - 40);
    this._statusCache = null;
    let farm = plot || (ready.length ? { layout: 'existing', cells: ready.slice(0, target), watered: ready.some((cell) => this._hydrated(cell)) } : null);
    if (!plot && !farm && planted > 0) {
      // Uneven ground may have been planted cell-by-cell through the
      // scattered fallback. Those are still real crops; derive the farm from
      // the verified planting results instead of losing the location.
      const cells = results.filter((row) => row && row.ok && row.position)
        .map((row) => ({ x: Number(row.position.x), y: Number(row.position.y) - 1, z: Number(row.position.z) }))
        .slice(0, target);
      if (cells.length) farm = { layout: 'existing', cells, watered: cells.some((cell) => this._hydrated(cell)) };
    }
    if (!plot && farm && planted > 0) {
      // Planting into already-tilled farmland is a real farm too. Record it,
      // otherwise every run treats the same field as "discovered" and no
      // persistent identity or boundary exists for the team/dashboard.
      farm.origin = origin && [origin.x, origin.y, origin.z].every((value) => Number.isFinite(Number(value)))
        ? { x: Math.floor(origin.x), y: Math.floor(origin.y), z: Math.floor(origin.z) }
        : { ...this.bot.position };
      farm.crop = name;
      farm.preparedAt = Date.now();
      this.lastPlot = farm;
    }
    // An operator stop during the run must stay visible; do not overwrite
    // PAUSED with IDLE just because some crops made it into the ground.
    this._setFarmState(this.stopRequested ? 'PAUSED' : (planted > 0 ? 'IDLE' : 'FAILED'), { planted, crop: name, target });
    if (this.lastPlot) this._recordFarm(this.lastPlot, { crop: name });
    return {
      ok: planted > 0, planted, crop: name, seed: def.seed, target,
      seedsLeft: this.bot.countItem(def.seed), farm, layout: farm ? farm.layout : null,
      tilled: plot ? plot.tilled : 0, waterPlaced: plot ? plot.waterPlaced : 0,
      watered: farm ? farm.watered : false, verified: planted > 0, results
    };
  }

  /**
   * Harvest mature crops and, when seeds are available, fill empty farmland and
   * replant. This is the maintenance entry point used by the idle tick.
   */
  async maintain({ radius = this.farmRadius, maxPlant = 8 } = {}) {
    this._setFarmState('MAINTENANCE');
    const harvest = await this.harvestAll({ radius });
    let planted = 0;
    const seedCrops = Object.entries(CROPS)
      .map(([crop, def]) => ({ crop, count: this.bot.countItem(def.seed) }))
      .filter((entry) => entry.count > 0)
      .sort((a, b) => b.count - a.count);
    if (seedCrops.length) {
      const empty = this._readyFarmland(this.home || this.bot.position, radius, Math.max(1, maxPlant), { budgetMs: FARM_SCAN_BUDGET_MS });
      // No farmland at all is the establishment case: build a plot instead of
      // calling maintenance a success because a seed exists in the inventory.
      if (empty.length || harvest.standing === 0) {
        const start = await this.plantCrops({ crop: seedCrops[0].crop, count: Math.min(maxPlant, seedCrops[0].count), radius });
        planted = start.planted || 0;
      }
    }
    const worked = harvest.harvested > 0 || planted > 0;
    const reserved = harvest.reserved || 0;
    const contended = harvest.contended || 0;
    const deferred = harvest.deferred || (reserved + contended);
    return {
      // A crop held or taken by a teammate is deferral, not an empty farm. Keep
      // it out of the idle count so `farm maintain all` does not report five
      // idle bots while the field is fully ripe and being harvested.
      ok: worked, idle: !worked && deferred === 0,
      reserved, contended, deferred,
      code: worked ? null : (harvest.code || 'NOTHING_TO_MAINTAIN'),
      reason: worked ? null : (harvest.reason || 'no mature crops and no plantable farmland'),
      harvest, plant: { planted }
    };
  }

  async feedAnimals({ radius = this.farmRadius, max = 4 } = {}) {
    // Entity ids are never reused, so an unpruned cooldown map grows for the
    // life of the process. Drop entries whose five-minute cooldown has ended
    // before adding this run's animals.
    if (this._animalCooldowns.size) {
      const cutoff = Date.now() - ANIMAL_FEED_COOLDOWN_MS;
      for (const [key, at] of this._animalCooldowns) {
        if (!Number.isFinite(at) || at <= cutoff) this._animalCooldowns.delete(key);
      }
    }
    const animals = (this.bot.entitiesNear ? this.bot.entitiesNear(radius) : []).filter((e) => ANIMALS[e.name || e.type] && !e.baby);
    const fed = [];
    const skipped = [];
    for (const animal of animals.slice(0, max)) {
      if (this.stopRequested) break;
      const key = animal.id || `${animal.name || animal.type}:${animal.position.x},${animal.position.z}`;
      const last = this._animalCooldowns.get(key) || 0;
      if (Date.now() - last < ANIMAL_FEED_COOLDOWN_MS) { skipped.push({ animal: animal.name || animal.type, reason: 'breeding cooldown' }); continue; }
      const food = ANIMALS[animal.name || animal.type];
      if (!food || !this.bot.countItem(food)) { skipped.push({ animal: animal.name || animal.type, reason: `no ${food}` }); continue; }
      if (typeof this.bot.feed !== 'function') break;
      const move = await this.bot.goTo(animal.position, { range: 2 });
      if (move && move.ok === false) { skipped.push({ animal: animal.name || animal.type, reason: move.error }); continue; }
      const result = await this.bot.feed(animal, food);
      if (result.ok) {
        fed.push({
          animal: animal.name || animal.type, food, consumed: result.consumed, verified: result.verified,
          bred: Boolean(result.bred), offspring: result.offspring || null
        });
        this.stats.animalsFed++;
        if (result.bred) this.stats.animalsBred++;
        this._animalCooldowns.set(key, Date.now());
      } else {
        skipped.push({ animal: animal.name || animal.type, reason: result.error || 'feeding failed' });
      }
    }
    const bred = fed.filter((entry) => entry.bred);
    // A failed feed must carry the same `code`/`error` shape every other
    // command reports, or a caller prints a blank reason next to `ok: false`.
    const missed = fed.length ? null : (animals.length
      ? { code: 'ANIMALS_UNFED', error: 'no animal could be fed' }
      : { code: 'NO_ANIMALS', error: 'no breedable animals nearby' });
    return {
      ok: fed.length > 0, fed, skipped, bred: bred.length,
      offspring: bred.map((entry) => entry.offspring),
      note: missed ? missed.error : undefined,
      ...(missed || {})
    };
  }

  async tick(options = {}) {
    this._setFarmState('MAINTENANCE');
    const harvest = await this.harvestAll(options);
    // If there is nothing growing and seeds are available, start a real farm
    // instead of idling forever beside bare soil. `harvest.ok` is now false
    // when nothing was harvested, so use the scan verdict instead.
    let plant = null;
    if (harvest.scanOk !== false && harvest.standing === 0 && Date.now() >= this._nextPlantAttempt) {
      const seed = Object.entries(CROPS)
        .map(([crop, def]) => ({ crop, count: this.bot.countItem(def.seed) }))
        .filter((entry) => entry.count > 0)
        .sort((a, b) => b.count - a.count)[0];
      if (seed) {
        plant = await this.plantCrops({ crop: seed.crop, count: Math.min(8, seed.count), radius: options.radius || this.farmRadius });
        this._nextPlantAttempt = Date.now() + (plant.planted > 0 ? 10000 : 60000);
      }
    }
    const feed = await this.feedAnimals();
    const worked = harvest.harvested > 0 || Boolean(plant && plant.planted > 0) || feed.fed.length > 0;
    const failed = !worked && Boolean(
      (plant && plant.ok === false && plant.code !== 'NO_MATURE_CROPS')
      || harvest.code === 'HARVEST_FAILED'
    );
    this._setFarmState(
      worked ? 'IDLE' : (failed ? 'FAILED' : (harvest.standing > 0 ? 'WAITING_FOR_GROWTH' : 'IDLE')),
      { worked, failed, harvested: harvest.harvested, standing: harvest.standing, planted: plant ? plant.planted : 0 }
    );
    return {
      // An idle tick is a successful tick: it scanned, found nothing to do and
      // did not claim a harvest. A partial failure inside the harvest is still
      // reported through `harvest.ok`/`harvest.failed`, never as success.
      ok: harvest.scanOk !== false && !(harvest.failed > 0 && !worked),
      worked,
      harvest, plant, feed, status: this.status()
    };
  }
}

module.exports = { FarmingController, CROPS, ANIMALS, SOIL, CROP_ALIASES, normalizeCrop, isMatureCrop, cropAge };
