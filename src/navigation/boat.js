'use strict';

const { distance, distance2d, key } = require('../util/vec');

const WATER = new Set(['water', 'flowing_water']);
const EMPTY = new Set(['air', 'cave_air', 'void_air']);
const BOAT_ITEM = /(^|_)boat$/;
const MAX_FOLLOW_DISTANCE = 16;

function finite(pos) {
  return Boolean(pos) && [pos.x, pos.y, pos.z].every((value) => Number.isFinite(Number(value)));
}

function clampDistance(value, fallback = 3) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(MAX_FOLLOW_DISTANCE, number));
}

/**
 * Boat-aware player following.
 *
 * The walking follow controller cannot cross a lake: its pathfinder either
 * swims (slow, and it loses the player) or refuses the route. This controller
 * keeps the same follow contract but adds four bounded phases:
 *
 *   dock   - walk to a reachable shore cell when the player is on water
 *   place  - put a boat on a verified water block and wait for the entity
 *   board  - mount that exact entity and wait for the server's confirmation
 *   paddle - steer with the client's vehicle input while the player is afloat
 *
 * Every step has an explicit failure and a bounded recovery. A failed
 * placement, a destroyed boat or a beached hull falls back to walking; it never
 * leaves the bot pressing forward into terrain forever.
 */
class BoatController {
  constructor({ bot, logger = null, enabled = true } = {}) {
    if (!bot) throw new Error('BoatController requires a bot');
    this.bot = bot;
    this.logger = logger;
    this.enabled = Boolean(enabled);
    this.target = null;
    this.state = 'idle';
    this.lastAction = null;
    this.lastActionAt = 0;
    this.lastError = null;
    this.lastMoveResult = null;
    this.lastSteer = null;
    this._lastPlaceAt = 0;
    this._placeCooldownMs = 5000;
    this._lastCraftAt = 0;
    this._craftCooldownMs = 30000;
    this._lastDockAt = 0;
    this._dockCooldownMs = 1200;
    this._waterCache = null;
    this._waterCacheAt = 0;
    this._route = null;
    this.releasePromise = null;
    this._progress = null;
    this._mountedAt = 0;
    this._stuck = 0;
    this.stats = {
      placed: 0, mounts: 0, dismounts: 0, steps: 0, dockMoves: 0,
      failedPlacements: 0, failedMounts: 0, blocked: 0, recoveries: 0,
      crafted: 0, recovered: 0, releases: 0
    };
  }

  supported() {
    return Boolean(this.bot && this.bot.boatSupport)
      && typeof this.bot.placeBoat === 'function'
      && typeof this.bot.mountVehicle === 'function'
      && typeof this.bot.steerBoat === 'function';
  }

  isMounted() {
    return Boolean(this.bot && this.bot.vehicle);
  }

  setEnabled(value) {
    const enabled = Boolean(value);
    const changed = enabled !== this.enabled;
    this.enabled = enabled;
    if (!enabled) {
      this.setAction('disabled', 'boat following disabled by operator');
      this.releasePromise = this.release({ reason: 'disabled' }).catch((err) => {
        this.lastError = err.message;
        return { ok: false, error: err.message };
      });
    } else if (changed) {
      this.setAction('idle', null);
    }
    return { ok: true, enabled, changed, status: this.status() };
  }

  boatItem() {
    if (this.bot && typeof this.bot.boatItem === 'function') return this.bot.boatItem();
    return Object.keys(this.bot.inventory || {})
      .filter((name) => BOAT_ITEM.test(name) && Number(this.bot.inventory[name]) > 0)
      .sort((a, b) => (a === 'oak_boat' ? -1 : b === 'oak_boat' ? 1 : a.localeCompare(b)))[0] || null;
  }

  status() {
    const native = this.bot && typeof this.bot.boatStatus === 'function'
      ? this.bot.boatStatus()
      : null;
    return {
      enabled: this.enabled,
      supported: this.supported(),
      mounted: this.isMounted(),
      state: this.state,
      target: this.target,
      item: native ? native.item : this.boatItem(),
      water: native ? Boolean(native.water) : null,
      vehicle: native ? native.vehicle : (this.bot.vehicle ? { id: this.bot.vehicle.id } : null),
      lastAction: this.lastAction,
      lastActionAt: this.lastActionAt,
      lastError: this.lastError,
      lastSteer: this.lastSteer,
      lastMoveResult: this.lastMoveResult,
      stuck: this._stuck,
      stats: { ...this.stats }
    };
  }

  setAction(state, message = null) {
    this.state = state;
    this.lastAction = message || state;
    this.lastActionAt = Date.now();
    return this.lastAction;
  }

  fail(message, state = 'error') {
    this.lastError = String(message || 'boat operation failed');
    this.setAction(state, this.lastError);
    return { ok: false, engaged: false, error: this.lastError, status: this.status() };
  }

  _block(pos) {
    if (!finite(pos) || typeof this.bot.getBlock !== 'function') return null;
    try { return this.bot.getBlock({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }); } catch (_) { return null; }
  }

  _isWater(pos) {
    const block = this._block(pos);
    return Boolean(block && WATER.has(block.name));
  }

  _isPassable(pos) {
    const block = this._block(pos);
    return Boolean(block && (EMPTY.has(block.name) || WATER.has(block.name)));
  }

  _isEmpty(pos) {
    const block = this._block(pos);
    return Boolean(block && EMPTY.has(block.name));
  }

  _isSolid(pos) {
    const block = this._block(pos);
    if (!block) return false;
    if (block.solid !== undefined) return Boolean(block.solid);
    return !EMPTY.has(block.name) && !WATER.has(block.name);
  }

  /** True when the player is swimming, standing in water or riding a boat. */
  targetOnWater(position, entity = null) {
    const riding = entity && entity.vehicle ? String(entity.vehicle.name || entity.vehicle.type || '').toLowerCase() : '';
    if (riding === 'boat' || riding.endsWith('_boat')) return true;
    if (!finite(position)) return false;
    const x = Math.floor(position.x);
    const z = Math.floor(position.z);
    const feet = Math.floor(position.y);
    for (const dy of [0, -1, -2]) {
      if (this._isWater({ x, y: feet + dy, z })) return true;
    }
    return false;
  }

  _surroundingWater(cell, radius = 1) {
    let count = 0;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        if (this._isWater({ x: cell.x + dx, y: cell.y, z: cell.z + dz })) count++;
      }
    }
    return count;
  }

  _usable(cell) {
    if (!this._isWater(cell)) return false;
    // A boat needs two free cells above the water block for its passenger.
    if (!this._isEmpty({ x: cell.x, y: cell.y + 1, z: cell.z })) return false;
    if (!this._isEmpty({ x: cell.x, y: cell.y + 2, z: cell.z })) return false;
    return this._surroundingWater(cell, 1) >= 2;
  }

  /**
   * Water cells near the bot, cached briefly. The scan is a bounded 15x15
   * footprint at the bot's own level; it never scans a whole lake.
   */
  waterCells(radius = 9) {
    const now = Date.now();
    if (this._waterCache && now - this._waterCacheAt < 500) return this._waterCache;
    const origin = this.bot.position;
    const y = Math.floor(origin.y);
    const cells = [];
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dy = -4; dy <= 2; dy++) {
          const cell = { x: Math.floor(origin.x) + dx, y: y + dy, z: Math.floor(origin.z) + dz };
          if (this._usable(cell)) cells.push(cell);
        }
      }
    }
    this._waterCache = cells;
    this._waterCacheAt = now;
    return cells;
  }

  _findPlacement(target, maxReach = 4.4) {
    const targetPoint = finite(target) ? target : this.bot.position;
    const boats = typeof this.bot.entitiesNear === 'function' ? (this.bot.entitiesNear(8) || []).filter((entity) => {
      const kind = String(entity.type || entity.name || '').toLowerCase();
      return entity.alive !== false && (kind === 'boat' || kind.endsWith('_boat'));
    }) : [];
    return this.waterCells(9)
      .map((cell) => ({
        cell,
        reach: distance(this.bot.position, { x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }),
        targetGap: distance2d(cell, targetPoint)
      }))
      .filter((entry) => entry.reach <= maxReach && !boats.some((boat) =>
        Math.hypot(boat.position.x - (entry.cell.x + 0.5), boat.position.z - (entry.cell.z + 0.5)) < 1.4))
      .sort((a, b) => (a.reach + a.targetGap * 0.25) - (b.reach + b.targetGap * 0.25))[0] || null;
  }

  _nearestWater(target, maxDistance = 14) {
    const targetPoint = finite(target) ? target : this.bot.position;
    return this.waterCells(9)
      .map((cell) => ({
        cell,
        gap: distance2d(cell, targetPoint),
        reach: distance2d(cell, this.bot.position)
      }))
      .filter((entry) => entry.reach <= maxDistance)
      .sort((a, b) => (a.gap + a.reach * 0.3) - (b.gap + b.reach * 0.3))[0] || null;
  }

  _nearbyBoat(maxDistance = 6) {
    if (typeof this.bot.entitiesNear !== 'function') return null;
    return (this.bot.entitiesNear(maxDistance) || [])
      .filter((entity) => {
        const kind = String(entity.type || entity.name || '').toLowerCase();
        // Never steal the player's boat or a boat another bot is already in.
        const occupied = Array.isArray(entity.passengers) && entity.passengers.length > 0;
        return entity.alive !== false && !occupied && (kind === 'boat' || kind.endsWith('_boat'));
      })
      .sort((a, b) => distance(a.position, this.bot.position) - distance(b.position, this.bot.position))[0] || null;
  }

  _findLanding(boatPosition = this.bot.position) {
    for (let radius = 1; radius <= 4; radius++) {
      for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
          for (let dy = 3; dy >= -2; dy--) {
            const feet = {
              x: Math.floor(boatPosition.x) + dx,
              y: Math.floor(boatPosition.y) + dy,
              z: Math.floor(boatPosition.z) + dz
            };
            if (this._isSolid(feet) || this._isWater(feet)) continue;
            if (!this._isPassable({ x: feet.x, y: feet.y + 1, z: feet.z })) continue;
            if (!this._isSolid({ x: feet.x, y: feet.y - 1, z: feet.z })) continue;
            if (this._isWater({ x: feet.x, y: feet.y - 1, z: feet.z })) continue;
            return feet;
          }
        }
      }
    }
    return null;
  }

  /**
   * Nearest top-level water cell that touches a solid shore near `target`.
   * Used when the player has stepped inland: the hull must aim at the beach,
   * not at a point behind it where every forward sample is land.
   */
  _shoreCellNear(target, radius = 8) {
    if (!finite(target)) return null;
    const cx = Math.floor(target.x);
    const cz = Math.floor(target.z);
    const yBase = Math.floor(Math.min(Number(target.y) || this.bot.position.y, this.bot.position.y));
    let best = null;
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dz = -radius; dz <= radius; dz++) {
        for (let dy = -2; dy <= 2; dy++) {
          const cell = { x: cx + dx, y: yBase + dy, z: cz + dz };
          if (!this._isWater(cell) || !this._isEmpty({ x: cell.x, y: cell.y + 1, z: cell.z })) continue;
          const touchesShore = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([sx, sz]) =>
            this._isSolid({ x: cell.x + sx, y: cell.y + 1, z: cell.z + sz })
            || this._isSolid({ x: cell.x + sx, y: cell.y + 2, z: cell.z + sz })
            || this._isSolid({ x: cell.x + sx, y: cell.y, z: cell.z + sz }));
          if (!touchesShore) continue;
          const score = distance2d(cell, this.bot.position) + distance2d(cell, target) * 0.5;
          if (!best || score < best.score) best = { cell, score };
        }
      }
    }
    return best ? best.cell : null;
  }

  /** Standable land cell adjacent to a water block, used as the dock stance. */
  _shoreAccess(cell) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const dy of [3, 2, 1, 0]) {
        const feet = { x: cell.x + dx, y: cell.y + dy, z: cell.z + dz };
        if (this._isSolid(feet) || this._isWater(feet)) continue;
        if (!this._isPassable({ x: feet.x, y: feet.y + 1, z: feet.z })) continue;
        if (!this._isSolid({ x: feet.x, y: feet.y - 1, z: feet.z })) continue;
        if (this._isWater({ x: feet.x, y: feet.y - 1, z: feet.z })) continue;
        return feet;
      }
    }
    return null;
  }

  _budget(deadlineAt) {
    if (!deadlineAt) return 2400;
    return Math.max(0, deadlineAt - Date.now() - 200);
  }

  async tick({ entity = null, targetPosition = null, distance: followDistance = 3, deadlineAt = null, fresh = true } = {}) {
    this.target = entity && (entity.name || entity.username) ? (entity.name || entity.username) : this.target;
    const target = finite(targetPosition)
      ? targetPosition
      : (entity && finite(entity.position) ? entity.position : null);
    const range = clampDistance(followDistance);
    if (!this.enabled) {
      if (this.isMounted()) {
        await this._stopInputs();
        return { engaged: true, phase: 'disabling', reason: 'disabled', status: this.status() };
      }
      return { engaged: false, reason: 'disabled', status: this.status() };
    }
    if (!this.supported()) return { engaged: false, reason: 'unsupported', status: this.status() };
    if (!target) return { engaged: false, reason: 'no-target-position', status: this.status() };

    if (this.isMounted()) return this._mountedTick({ entity, target, range, deadlineAt,
      fresh, targetOnWater: this.targetOnWater(target, entity) });

    if (!fresh) return { engaged: false, reason: 'target-stale', status: this.status() };
    if (!this.targetOnWater(target, entity)) return { engaged: false, reason: 'target-on-land', status: this.status() };

    const budget = this._budget(deadlineAt);
    if (budget < 700) {
      return { engaged: false, deferred: true, reason: 'budget-low', status: this.status() };
    }

    let item = this.boatItem();
    if (!item) {
      const crafted = await this._tryCraft();
      item = this.boatItem();
      if (!item) return this.fail(crafted.error || 'no boat item in inventory', 'no-boat');
    }

    const existing = this._nearbyBoat(5);
    if (existing) {
      const mounted = await this._mount(existing, budget);
      if (mounted.ok) return this._mountedTick({ entity, target, range, deadlineAt, fresh, targetOnWater: this.targetOnWater(target, entity) });
    }

    const placement = this._findPlacement(target);
    if (!placement) {
      return this._dockToward(target, budget);
    }

    if (Date.now() < this._lastPlaceAt + this._placeCooldownMs) {
      return { engaged: false, reason: 'placement-cooldown', status: this.status() };
    }
    if (budget < 1200) {
      return { engaged: false, deferred: true, reason: 'budget-low-for-placement', status: this.status() };
    }

    this.setAction('placing', `placing ${item} at ${key(placement.cell)}`);
    this._lastPlaceAt = Date.now();
    const placed = await this._withDeadline(
      this.bot.placeBoat(placement.cell, item),
      Math.min(5500, budget - 300),
      'boat placement'
    );
    if (!placed.ok) {
      this.stats.failedPlacements++;
      this._placeCooldownMs = Math.min(15000, this._placeCooldownMs + 2500);
      return this.fail(placed.error || 'boat placement failed', 'placement-failed');
    }
    this.stats.placed++;
    const mounted = await this._mount(placed.entity, this._budget(deadlineAt));
    if (!mounted.ok) {
      this.stats.failedMounts++;
      return this.fail(mounted.error || 'boat mount failed', 'mount-failed');
    }
    this._placeCooldownMs = 5000;
    this.setAction('boating', `mounted ${item}; following ${this.target || 'player'} by boat`);
    return this._mountedTick({ entity, target, range, deadlineAt, fresh, targetOnWater: this.targetOnWater(target, entity) });
  }

  _withDeadline(promise, ms, label = 'boat operation') {
    const timeoutMs = Math.max(250, Number(ms) || 1000);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, timeout: true, error: `${label} exceeded ${Math.round(timeoutMs)}ms` });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      Promise.resolve(promise).then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }).catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err.message || `${label} failed` });
      });
    });
  }

  /** Logs that can be milled into the matching plank type. */
  _logFor(planks) {
    const prefix = planks.replace(/_planks$/, '');
    return [`${prefix}_log`, `${prefix}_wood`, `${prefix}_stem`, `${prefix}_hyphae`]
      .find((name) => Number(this.bot.inventory && this.bot.inventory[name]) > 0) || null;
  }

  async _tryCraft() {
    if (!this.bot || typeof this.bot.craft !== 'function') return { ok: false, error: 'no boat item in inventory' };
    if (Date.now() < this._lastCraftAt + this._craftCooldownMs) {
      return { ok: false, error: 'no boat item in inventory' };
    }
    const inventory = this.bot.inventory || {};
    const planks = Object.keys(inventory).filter((name) => /_planks$/.test(name) && Number(inventory[name]) > 0);
    const candidates = [...new Set([
      ...planks,
      ...Object.keys(inventory)
        .filter((name) => /(_log|_wood|_stem|_hyphae)$/.test(name) && Number(inventory[name]) > 0)
        .map((name) => name.replace(/(_log|_wood|_stem|_hyphae)$/, '_planks'))
    ])].sort((a, b) => {
      const have = (Number(inventory[b]) || 0) - (Number(inventory[a]) || 0);
      if (have) return have;
      return a === 'oak_planks' ? -1 : b === 'oak_planks' ? 1 : a.localeCompare(b);
    });
    if (!candidates.length) return { ok: false, error: 'no boat item and no planks or logs to craft one' };
    this._lastCraftAt = Date.now();

    for (const plankType of candidates) {
      let count = Number(this.bot.inventory && this.bot.inventory[plankType]) || 0;
      if (count < 5) {
        const log = this._logFor(plankType);
        if (!log) continue;
        const batches = Math.ceil((5 - count) / 4);
        if (Number(this.bot.inventory[log]) < batches) continue;
        this.setAction('crafting', `milling ${batches} ${log} into ${plankType}`);
        const milled = await this.bot.craft(plankType, batches).catch((err) => ({ ok: false, error: err.message }));
        if (!milled || milled.ok === false) continue;
        count = Number(this.bot.inventory && this.bot.inventory[plankType]) || 0;
      }
      if (count < 5) continue;
      const item = plankType.replace(/_planks$/, '_boat');
      this.setAction('crafting', `crafting ${item} for the player watch`);
      const result = await this.bot.craft(item, 1).catch((err) => ({ ok: false, error: err.message }));
      if (!result || result.ok === false) continue;
      // Require evidence in the inventory; a resolved craft is not proof.
      if (typeof this.bot.boatItem === 'function' && !this.bot.boatItem()) continue;
      this.stats.crafted++;
      return { ok: true, item };
    }
    // Vanilla's boat recipe accepts any plank type, so mixed planks can still
    // craft one even when no single stack reaches five.
    const total = planks.reduce((sum, name) => sum + (Number(this.bot.inventory[name]) || 0), 0);
    if (total >= 5) {
      for (const plankType of planks) {
        const item = plankType.replace(/_planks$/, '_boat');
        this.setAction('crafting', `crafting ${item} from mixed planks`);
        const result = await this.bot.craft(item, 1).catch((err) => ({ ok: false, error: err.message }));
        if (!result || result.ok === false) continue;
        if (typeof this.bot.boatItem === 'function' && !this.bot.boatItem()) continue;
        this.stats.crafted++;
        return { ok: true, item };
      }
    }
    return { ok: false, error: 'no boat item and not enough planks or logs to craft one' };
  }

  async _mount(entity, budget = 2600) {
    if (!entity) return { ok: false, error: 'no boat entity to mount' };
    this.setAction('boarding', `mounting boat ${entity.id}`);
    const mounted = await this._withDeadline(
      this.bot.mountVehicle(entity),
      Math.min(2600, Math.max(500, budget - 150)),
      'boat mount'
    );
    if (!mounted.ok) {
      // The server may confirm just after the caller's budget elapsed. Do not
      // report a failed mount if the authoritative vehicle is now present.
      if (this.isMounted()) return { ok: true, vehicle: this.bot.vehicle, late: true };
      return mounted;
    }
    this._progress = null;
    this._mountedAt = Date.now();
    this._stuck = 0;
    this.stats.mounts++;
    return mounted;
  }

  async _dockToward(target, budget) {
    const water = this._nearestWater(target, 14);
    if (!water) {
      this.setAction('idle', 'player is on water but no navigable water is within reach');
      return { engaged: false, reason: 'no-navigable-water', status: this.status() };
    }
    if (Date.now() < this._lastDockAt + this._dockCooldownMs) {
      return { engaged: true, phase: 'docking', waiting: true, status: this.status() };
    }
    if (budget < 900) {
      return { engaged: false, deferred: true, reason: 'budget-low-for-dock', status: this.status() };
    }
    this._lastDockAt = Date.now();
    this.stats.dockMoves++;
    this.setAction('docking', `moving to the water at ${key(water.cell)}`);
    const access = this._shoreAccess(water.cell);
    const stance = access
      ? { x: access.x + 0.5, y: access.y, z: access.z + 0.5 }
      : { x: water.cell.x + 0.5, y: water.cell.y + 1.5, z: water.cell.z + 0.5 };
    const move = await this.bot.goNear({ name: 'boat-dock', position: stance }, 2.6, {
      timeoutMs: Math.min(2400, budget),
      priority: 'operator',
      owner: 'player-follow:boat-dock'
    });
    this.lastMoveResult = move ? {
      ok: move.ok !== false,
      error: move.error || null,
      durationMs: move.durationMs || null
    } : null;
    if (move && move.ok === false) {
      this._lastDockAt = Date.now() + 1000;
      return { engaged: true, phase: 'docking', move, error: move.error || 'could not reach the shore', status: this.status() };
    }
    return { engaged: true, phase: 'docking', move, status: this.status() };
  }

  _openWater(cell) {
    return this._isWater(cell) && this._isEmpty({ x: cell.x, y: cell.y + 1, z: cell.z });
  }

  /** Top water block under a bobbing hull, or null when not on water. */
  _surfaceCell(position) {
    if (!finite(position)) return null;
    const x = Math.floor(position.x);
    const z = Math.floor(position.z);
    const top = Math.floor(position.y) + 1;
    for (let y = top; y >= top - 3; y--) {
      if (this._openWater({ x, y, z })) return { x, y, z };
    }
    return null;
  }

  /**
   * Bounded breadth-first search over the local water surface. It is only used
   * when the straight line ahead is blocked, so an open lake costs three block
   * reads per step. The search is capped by both a node budget and a radius and
   * never assumes an unloaded block is water.
   */
  _waterRoute(target, { radius = 24, maxNodes = 450 } = {}) {
    const origin = this._surfaceCell(this.bot.position);
    if (!origin) return null;
    const tx = Math.floor(target.x);
    const tz = Math.floor(target.z);
    const goals = new Set();
    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          const cell = { x: tx + dx, y: origin.y + dy, z: tz + dz };
          if (this._openWater(cell)) goals.add(key(cell));
        }
      }
    }
    if (!goals.size) return null;
    const cellKey = (cell) => key(cell);
    const startKey = cellKey(origin);
    if (goals.has(startKey)) return { cells: [], reached: true };
    const parent = new Map([[startKey, null]]);
    const queue = [origin];
    let head = 0;
    let found = null;
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    while (head < queue.length && parent.size < maxNodes) {
      const cell = queue[head++];
      if (Math.abs(cell.x - origin.x) > radius || Math.abs(cell.z - origin.z) > radius) continue;
      for (const [dx, dz] of dirs) {
        const next = { x: cell.x + dx, y: origin.y, z: cell.z + dz };
        const nextKey = cellKey(next);
        if (parent.has(nextKey)) continue;
        if (!this._openWater(next)) continue;
        // Do not cut a diagonal corner through a solid block.
        if (dx && dz) {
          if (!this._openWater({ x: cell.x + dx, y: origin.y, z: cell.z })
            || !this._openWater({ x: cell.x, y: origin.y, z: cell.z + dz })) continue;
        }
        parent.set(nextKey, cellKey(cell));
        if (goals.has(nextKey)) {
          found = next;
          break;
        }
        queue.push(next);
      }
      if (found) break;
    }
    if (!found) return null;
    const cells = [];
    let current = cellKey(found);
    while (current && current !== startKey) {
      const [x, y, z] = current.split(',').map(Number);
      cells.push({ x, y, z });
      current = parent.get(current);
    }
    cells.reverse();
    return { cells, reached: false };
  }

  _routeFor(target) {
    const now = Date.now();
    const targetKey = `${Math.floor(target.x)},${Math.floor(target.z)}`;
    if (this._route && this._route.targetKey === targetKey && now - this._route.at < 900) {
      return this._route;
    }
    const found = this._waterRoute(target);
    if (!found) {
      this._route = null;
      return null;
    }
    this._route = { ...found, at: now, targetKey };
    return this._route;
  }

  /** Pick a water waypoint that is actually open ahead of the hull. */
  _waypoint(target) {
    const origin = this.bot.position;
    const base = Math.atan2(target.x - origin.x, target.z - origin.z);
    const offsets = [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.5, -1.5];
    let fallback = null;
    for (const offset of offsets) {
      const angle = base + offset;
      const points = [1.2, 2.4, 3.6].map((step) => ({
        x: origin.x + Math.sin(angle) * step,
        y: origin.y,
        z: origin.z + Math.cos(angle) * step
      }));
      const clear = points.every((point) => Boolean(this._surfaceCell(point)));
      if (!clear) continue;
      const candidate = {
        lookAt: { x: origin.x + Math.sin(angle) * 4, y: origin.y + 0.4, z: origin.z + Math.cos(angle) * 4 },
        offset,
        clear: true
      };
      if (offset === 0) return candidate;
      if (!fallback) fallback = candidate;
    }
    // The local fan could not see around a headland or island. Follow a
    // bounded water route instead of turning back into the obstacle.
    const route = this._routeFor(target);
    if (route && route.cells.length) {
      while (route.cells.length
        && distance2d(this.bot.position, { x: route.cells[0].x + 0.5, z: route.cells[0].z + 0.5 }) < 1.05) {
        route.cells.shift();
      }
      const next = route.cells[0];
      if (next && this._openWater(next)) {
        return {
          lookAt: { x: next.x + 0.5, y: this.bot.position.y + 0.4, z: next.z + 0.5 },
          offset: 0,
          route: true
        };
      }
    }
    return fallback;
  }

  async _mountedTick({ target, range, deadlineAt, fresh, targetOnWater }) {
    const native = this.bot && typeof this.bot.boatStatus === 'function'
      ? this.bot.boatStatus()
      : null;
    if (!this.isMounted()) {
      this.stats.recoveries++;
      this.setAction('recovering', 'the boat disappeared before the next steering step');
      return { engaged: false, reason: 'boat-lost', status: this.status() };
    }
    if (native && native.mounted === false) {
      // The adapter's cached vehicle is stale. Release it through the normal
      // dismount path instead of leaving a recovering state forever.
      this.stats.recoveries++;
      this.setAction('recovering', 'the server no longer reports the boat; clearing the stale seat');
      const released = await this.release({ reason: 'boat disappeared' });
      return { engaged: false, reason: 'boat-lost', release: released, status: this.status() };
    }
    if (!fresh) {
      await this._stopInputs();
      this.setAction('waiting', 'player position is stale; holding the boat');
      return { engaged: true, phase: 'waiting', status: this.status() };
    }
    const budget = this._budget(deadlineAt);
    if (budget < 120) {
      return { engaged: true, phase: 'boating', deferred: true, reason: 'budget-low', status: this.status() };
    }

    const origin = this.bot.position;
    const surface = this._surfaceCell(origin);
    const under = Boolean(surface);
    const gap = distance2d(origin, target);
    let shoreTarget = null;
    let steerTarget = target;

    if (!targetOnWater) {
      const landing = this._findLanding(origin);
      if (landing && gap <= range + 6) {
        return this._leaveBoat(landing, 'player reached land');
      }
      // The player is inland. Aim for the nearest beach cell instead of the
      // player, otherwise collision avoidance keeps the hull circling open
      // water while the gap never closes.
      shoreTarget = this._shoreCellNear(target);
      if (shoreTarget) {
        steerTarget = { x: shoreTarget.x + 0.5, y: origin.y, z: shoreTarget.z + 0.5 };
      }
    }

    if (!under) {
      // The passenger position often arrives one tick after the mount packet.
      // Do not call a fresh mount "beached" before the server has moved us.
      if (this._mountedAt && Date.now() - this._mountedAt < 1800) {
        return { engaged: true, phase: 'boarding', waitingForSeat: true, status: this.status() };
      }
      // A hull pushed onto a beach cannot be steered from the water side. Step
      // out at the nearest solid cell instead of pressing forward forever.
      const landing = this._findLanding(origin);
      this.stats.blocked++;
      if (landing) return this._leaveBoat(landing, 'boat is beached');
      await this._stopInputs();
      return { engaged: true, phase: 'beached', error: 'boat is beached and no landing is in reach', status: this.status() };
    }

    const waypoint = this._waypoint(steerTarget);
    const navGap = distance2d(origin, steerTarget);
    let forward = 0;
    if (navGap > (shoreTarget ? 1.4 : range + 1.2)) forward = 1;
    else if (!shoreTarget && gap < Math.max(1, range - 1.5)) forward = -1;

    if (!waypoint) {
      // No water ahead: stop, then try to step onto land. If the target is
      // still afloat, a short reverse gives the next tick a new angle.
      this.stats.blocked++;
      this.setAction('blocked', 'no open water ahead of the boat');
      if (this._stuck >= 3) {
        const landing = this._findLanding(origin);
        if (landing) return this._leaveBoat(landing, 'water route is blocked');
      }
      this._stuck++;
      const reverse = { x: origin.x * 2 - target.x, y: origin.y, z: origin.z * 2 - target.z };
      const steer = await this.bot.steerBoat({ lookAt: reverse, forward: -1, strafe: this._stuck % 2 ? 1 : -1 });
      this.lastSteer = steer;
      if (!steer.ok) this.lastError = steer.error || 'reversing away from a blocked shore failed';
      return { engaged: true, phase: 'unsticking', forward: -1, blocked: true, status: this.status() };
    }

    if (forward === 0) {
      await this._stopInputs();
      this.setAction('holding', `holding ${gap.toFixed(1)} blocks from ${this.target || 'player'}`);
      return { engaged: true, phase: 'holding', distance: gap, status: this.status() };
    }

    const steer = await this.bot.steerBoat({ lookAt: waypoint.lookAt, forward, strafe: 0 });
    this.lastSteer = steer;
    if (!steer.ok) {
      this.stats.blocked++;
      this.lastError = steer.error || 'boat steering was rejected';
      if (this._stuck >= 3) {
        const landing = this._findLanding(origin);
        if (landing) return this._leaveBoat(landing, 'steering failed repeatedly');
      }
      this._stuck++;
      return { engaged: true, phase: 'blocked', forward, error: this.lastError, status: this.status() };
    }

    this._trackProgress(origin, forward, gap);
    if (this._stuck >= 4) {
      const landing = this._findLanding(origin);
      if (landing) return this._leaveBoat(landing, 'boat made no progress');
      await this._stopInputs();
      return { engaged: false, reason: 'stuck', status: this.status() };
    }

    this.stats.steps++;
    if (forward > 0) this.setAction('boating', `paddling to ${this.target || 'player'} (${gap.toFixed(1)}m)`);
    else this.setAction('braking', `backing off from ${this.target || 'player'} (${gap.toFixed(1)}m)`);
    return {
      engaged: true, phase: 'boating', distance: gap, forward,
      waypoint: { offset: waypoint.offset }, move: steer, status: this.status()
    };
  }

  _trackProgress(position, forward, gap) {
    const now = Date.now();
    if (!this._progress) {
      this._progress = { at: now, position: { ...position }, gap };
      return;
    }
    if (now - this._progress.at < 1400) return;
    const moved = distance2d(position, this._progress.position);
    if (forward > 0 && moved < 0.3) {
      this._stuck++;
      this.stats.blocked++;
      this.lastError = `boat moved ${moved.toFixed(2)}m in ${now - this._progress.at}ms`;
    } else if (forward < 0 || (this._progress.gap !== null && gap > this._progress.gap - 0.2 && moved > 0.3)) {
      // Reversing or failing to close the gap is not progress; keep the
      // counter but do not reset it on the first honest reverse.
      if (forward > 0) this._stuck++;
    } else {
      this._stuck = 0;
    }
    this._progress = { at: now, position: { ...position }, gap };
  }

  async _leaveBoat(landing, reason) {
    this.setAction('dismounting', reason);
    const hull = this.bot.vehicle ? { id: this.bot.vehicle.id } : null;
    if (/blocked|no progress|steering failed|beached/i.test(reason)) {
      // Do not immediately re-place a hull into the same blocked channel.
      this._lastPlaceAt = Date.now();
      this._placeCooldownMs = Math.max(this._placeCooldownMs, 10000);
    }
    const dismount = await this.bot.dismountVehicle();
    this.stats.dismounts++;
    this._progress = null;
    this._route = null;
    this._mountedAt = 0;
    this._stuck = 0;
    if (!dismount.ok) {
      if (this.isMounted()) {
        this.lastError = dismount.error || 'dismount was rejected';
        this.setAction('dismounting', this.lastError);
        // Still inside the hull: walking now would fight the vehicle. Retry on
        // the next pass instead of handing the bot to the pathfinder.
        return { engaged: true, phase: 'dismount-failed', error: this.lastError, status: this.status() };
      }
      return this.fail(dismount.error || 'dismount was rejected', 'dismount-failed');
    }
    // Recover the empty hull so the next crossing does not need a fresh item.
    // A failed pickup is not a failed dismount; report it without inventing a
    // drop that the server never confirmed.
    let recovery = null;
    if (hull && typeof this.bot.pickupBoat === 'function') {
      recovery = await this._withDeadline(this.bot.pickupBoat(hull), 2200, 'boat recovery');
      if (recovery && recovery.recovered) this.stats.recovered++;
    }
    let moved = null;
    if (landing) {
      moved = await this.bot.goNear({ name: 'boat-landing', position: { x: landing.x + 0.5, y: landing.y, z: landing.z + 0.5 } }, 1, {
        timeoutMs: 1800, priority: 'operator', owner: 'player-follow:boat-landing'
      }).catch((err) => ({ ok: false, error: err.message }));
    }
    const recovered = Boolean(recovery && recovery.recovered);
    this.setAction('idle', `left the boat: ${reason}${recovered ? '; hull recovered' : ''}`);
    return {
      engaged: false, phase: 'dismounted', reason, dismount,
      landing: moved, boat: dismount.boat || hull, recovery,
      recovered, status: this.status()
    };
  }

  async _stopInputs() {
    if (!this.isMounted()) return { ok: true };
    try { return await this.bot.steerBoat({ forward: 0, strafe: 0 }); } catch (err) {
      this.lastError = err.message;
      return { ok: false, error: err.message };
    }
  }

  /** Stop following and leave the boat. Safe to call when already on foot. */
  async release({ reason = 'operator stop' } = {}) {
    if (!this.isMounted()) {
      this._progress = null;
      this._stuck = 0;
      this.state = 'idle';
      return { ok: true, dismounted: false, reason };
    }
    const hull = this.bot.vehicle ? { id: this.bot.vehicle.id } : null;
    const dismount = await this.bot.dismountVehicle();
    this.stats.releases++;
    this._progress = null;
    this._route = null;
    this._mountedAt = 0;
    this._stuck = 0;
    this.state = 'idle';
    this.lastAction = `released boat: ${reason}`;
    this.lastActionAt = Date.now();
    if (!dismount.ok) this.lastError = dismount.error || 'release dismount failed';
    let recovery = null;
    if (dismount.ok && hull && typeof this.bot.pickupBoat === 'function') {
      recovery = await this._withDeadline(this.bot.pickupBoat(hull), 2200, 'boat recovery');
      if (recovery && recovery.recovered) {
        this.stats.recovered++;
        this.lastAction = `released boat and recovered the hull: ${reason}`;
      }
    }
    return { ok: dismount.ok !== false, dismounted: true, dismount, recovery, reason };
  }
}

module.exports = { BoatController, BOAT_ITEM, WATER };
