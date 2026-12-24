'use strict';

const { config } = require('../config');
const { Logger } = require('../logger');
const { distance } = require('../util/vec');
const { statusTtl, STATUS_SCAN_BUDGET_MS, ACTION_SCAN_BUDGET_MS } = require('./common');

const {
  ORE_TIERS, ORE_DROPS, ORE_NAMES, requiredPickaxeTier, oreVariants, isOreName
} = require('./miningCatalog');
const { inWorkZone, clampToWorkZone, outsideWorkZone, workZone } = require('../world/workZone');
const { oreKey } = require('./reservations');

/** Items gained between two aggregate inventory maps. */
function inventoryGain(before = {}, after = {}) {
  const gained = {};
  for (const [name, count] of Object.entries(after || {})) {
    const delta = Number(count) - Number(before[name] || 0);
    if (delta > 0) gained[name] = delta;
  }
  return gained;
}

const PICKAXE_FOR_TIER = { 1: 'wooden_pickaxe', 2: 'stone_pickaxe', 3: 'iron_pickaxe', 4: 'diamond_pickaxe' };
const PICKAXE_RECIPES = {
  wooden_pickaxe: { planks: 3, stick: 2 },
  stone_pickaxe: { cobblestone: 3, stick: 2 },
  iron_pickaxe: { iron_ingot: 3, stick: 2 },
  diamond_pickaxe: { diamond: 3, stick: 2 }
};

const HAZARDS = new Set(['lava', 'flowing_lava', 'water', 'flowing_water', 'bedrock', 'spawner']);

// Mining approaches may tunnel, but only through plain rock and soil. Chests,
// beds, doors, crops, player builds and ores are never on this list.
const { DEFAULT_DIG_WHITELIST } = require('../navigation/movements');
const APPROACH_DIG = Object.freeze({ allowDig: true, digWhitelist: DEFAULT_DIG_WHITELIST.slice() });

const NEIGHBOUR_OFFSETS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]
];

/**
 * Cooperative exposed-block scan.
 *
 * `findExposed` used to be one synchronous nested loop. It checked a clock
 * between block reads, but it never returned to the event loop, and callers
 * could pass `budgetMs: 0` (the old `findOres` default) and turn one scan into
 * seconds of uninterrupted work. `ExposedScanSession` keeps the exact scan
 * order and candidate rules while splitting the work into bounded slices.
 * `runSync()` preserves the historical API for fast/unit callers; `run()`
 * yields through `setImmediate()` between slices.
 *
 * A candidate whose six exposed-face neighbours have not all been read is
 * kept as `pending` across a slice, so a neighbour check is never lost or
 * repeated just because the slice ended.
 */
const MINING_SCAN_SLICE_MS = 2;
const MINING_SCAN_BUDGET_MS = 250;
const MAX_SCAN_READS_PER_SLICE = 64;
const AIR_NEIGHBOURS = new Set(['air', 'cave_air', 'water']);

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

class ExposedScanSession {
  constructor({
    bot, names, radius = 16, minY = -59, limit = 8,
    budgetMs = ACTION_SCAN_BUDGET_MS, sliceMs = MINING_SCAN_SLICE_MS,
    inside = null, now = Date.now, shouldCancel = null, yieldFn = null,
    resume = null, maxReadsPerSlice = MAX_SCAN_READS_PER_SLICE
  } = {}) {
    this.bot = bot;
    this.names = new Set(Array.isArray(names) ? names : [names]);
    this.radius = Math.max(1, Math.min(radius, 20));
    this.minY = minY;
    this.limit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || 8)));
    this.budgetMs = Math.max(0, Number(budgetMs) || 0);
    this.sliceMs = Math.max(0.25, Number(sliceMs) || MINING_SCAN_SLICE_MS);
    this.inside = typeof inside === 'function' ? inside : null;
    this.now = typeof now === 'function' ? now : Date.now;
    this.shouldCancel = typeof shouldCancel === 'function' ? shouldCancel : null;
    this.yieldFn = typeof yieldFn === 'function' ? yieldFn : yieldToEventLoop;
    this.maxReadsPerSlice = Math.max(1, Math.min(MAX_SCAN_READS_PER_SLICE, Number(maxReadsPerSlice) || MAX_SCAN_READS_PER_SLICE));
    this.generation = bot && bot.connection && Number.isFinite(bot.connection.generation)
      ? bot.connection.generation
      : null;
    this.dimension = bot && bot.dimension ? String(bot.dimension) : null;
    this.origin = bot && bot.position
      ? { x: Math.floor(Number(bot.position.x)), y: Math.floor(Number(bot.position.y)), z: Math.floor(Number(bot.position.z)) }
      : null;
    this.state = 'pending';
    this.error = null;
    this.startedAt = this.now();
    // The total budget applies to one run (one resumed call), not to the life
    // of a resumable scan. Otherwise a long search could never make progress
    // after its first 250 ms.
    this.runStartedAt = this.startedAt;
    this.slices = 0;
    this.yields = 0;
    this.visited = 0;
    this._runBaseVisited = 0;
    this._runBaseSlices = 0;
    this._runBaseYields = 0;
    this.maxSliceMs = 0;
    this.found = [];
    this.pending = null;
    this.neighbourIndex = 0;
    this._currentSliceStarted = null;
    this.resumed = false;
    this.resumeDiscarded = null;
    this.axis = [];
    for (let d = 0; d <= this.radius; d++) {
      this.axis.push(d);
      if (d > 0) this.axis.push(-d);
    }
    this.levels = this.axis
      .map((dy) => this.origin ? this.origin.y + dy : null)
      .filter((y) => y !== null && y >= minY);
    this.levelIndex = 0;
    this.zIndex = 0;
    this.xIndex = 0;
    if (resume) this._applyResume(resume);
    const world = bot && bot.world;
    this.nameAt = world && typeof world.blockNameAt === 'function'
      ? (x, y, z) => world.blockNameAt(x, y, z)
      : (x, y, z) => {
        const block = bot && typeof bot.getBlock === 'function' ? bot.getBlock({ x, y, z }) : null;
        return block ? block.name : null;
      };
    const invalid = this._invalidReason();
    if (invalid) {
      this.state = 'invalid';
      this.error = invalid;
    }
  }

  /**
   * Restore a snapshot produced by `snapshot()`. Any mismatch is discarded and
   * the scan starts clean rather than mixing two worlds, sizes or targets.
   */
  _applyResume(resume) {
    const mismatch = !resume || resume.version !== 1
      ? 'invalid'
      : resume.radius !== this.radius || resume.minY !== this.minY || resume.limit !== this.limit
        ? 'shape'
        : !Array.isArray(resume.levels) || resume.levels.length !== this.levels.length
          || resume.levels.some((y, index) => y !== this.levels[index]) ? 'levels'
          : !resume.origin || !this.origin || resume.origin.x !== this.origin.x
            || resume.origin.y !== this.origin.y || resume.origin.z !== this.origin.z
            ? 'origin'
            : resume.generation !== this.generation || resume.dimension !== this.dimension ? 'world'
              : !Array.isArray(resume.names)
                || resume.names.slice().sort().join('\n') !== [...this.names].sort().join('\n') ? 'names'
                : null;
    if (mismatch) {
      this.resumeDiscarded = mismatch;
      return;
    }
    const inRange = (value, max) => Number.isInteger(value) && value >= 0 && value <= max;
    if (!inRange(resume.levelIndex, this.levels.length)
      || !inRange(resume.zIndex, this.axis.length)
      || !inRange(resume.xIndex, this.axis.length)
      || !inRange(resume.neighbourIndex, NEIGHBOUR_OFFSETS.length)) {
      this.resumeDiscarded = 'cursor';
      return;
    }
    this.levelIndex = resume.levelIndex;
    this.zIndex = resume.zIndex;
    this.xIndex = resume.xIndex;
    this.neighbourIndex = resume.neighbourIndex;
    this.pending = resume.pending && typeof resume.pending === 'object' ? { ...resume.pending } : null;
    this.found = Array.isArray(resume.found)
      ? resume.found.slice(0, this.limit).map((row) => ({ ...row }))
      : [];
    this.visited = Math.max(0, Number(resume.visited) || 0);
    this.slices = Math.max(0, Number(resume.slices) || 0);
    this.yields = Math.max(0, Number(resume.yields) || 0);
    this.maxSliceMs = Math.max(0, Number(resume.maxSliceMs) || 0);
    this.startedAt = Number.isFinite(Number(resume.startedAt)) ? Number(resume.startedAt) : this.startedAt;
    this.runStartedAt = this.now();
    this._runBaseVisited = this.visited;
    this._runBaseSlices = this.slices;
    this._runBaseYields = this.yields;
    this.resumed = true;
  }

  /** Bounded resumable state. Candidates are capped by `limit`; no history. */
  snapshot() {
    if (this.state !== 'pending' && this.state !== 'truncated') return null;
    return {
      version: 1,
      origin: this.origin ? { ...this.origin } : null,
      radius: this.radius,
      minY: this.minY,
      limit: this.limit,
      names: [...this.names].sort(),
      generation: this.generation,
      dimension: this.dimension,
      levels: this.levels.slice(),
      levelIndex: this.levelIndex,
      zIndex: this.zIndex,
      xIndex: this.xIndex,
      neighbourIndex: this.neighbourIndex,
      pending: this.pending ? { ...this.pending } : null,
      found: this.found.map((row) => ({ ...row })),
      visited: this.visited,
      slices: this.slices,
      yields: this.yields,
      maxSliceMs: this.maxSliceMs,
      startedAt: this.startedAt
    };
  }

  _invalidReason() {
    if (!this.bot) return 'no-bot';
    if (!this.origin || ![this.origin.x, this.origin.y, this.origin.z].every(Number.isFinite)) return 'invalid-origin';
    if (!this.names.size) return 'no-names';
    if (this.bot.ready === false || this.bot.connected === false) return 'not-ready';
    return null;
  }

  _staleReason() {
    const invalid = this._invalidReason();
    if (invalid) return invalid;
    if (this.generation !== null && this.bot.connection
      && this.bot.connection.generation !== undefined
      && this.bot.connection.generation !== this.generation) return 'generation-changed';
    if (this.dimension !== null && this.bot.dimension && String(this.bot.dimension) !== this.dimension) return 'dimension-changed';
    if (this.shouldCancel && this.shouldCancel()) return 'cancelled';
    return null;
  }

  _budgetExpired() {
    return this.budgetMs > 0 && this.now() - this.runStartedAt >= this.budgetMs;
  }

  _finish(state, error = null) {
    if (this._currentSliceStarted !== null && this._currentSliceStarted !== undefined) {
      this._recordSlice(this._currentSliceStarted);
      this._currentSliceStarted = null;
    }
    this.state = state;
    this.error = error || null;
    this.found.sort((a, b) => a.distance - b.distance);
    return this.summary();
  }

  _insert(candidate) {
    let index = this.found.length;
    for (let i = 0; i < this.found.length; i++) {
      if (candidate.distance < this.found[i].distance) { index = i; break; }
    }
    if (index >= this.limit) return;
    this.found.splice(index, 0, candidate);
    if (this.found.length > this.limit) this.found.length = this.limit;
  }

  _read(x, y, z) {
    this.visited += 1;
    return this.nameAt(x, y, z);
  }

  _nextPosition() {
    while (this.levelIndex < this.levels.length) {
      const y = this.levels[this.levelIndex];
      while (this.zIndex < this.axis.length) {
        const dz = this.axis[this.zIndex];
        while (this.xIndex < this.axis.length) {
          const dx = this.axis[this.xIndex++];
          return { x: this.origin.x + dx, y, z: this.origin.z + dz };
        }
        this.xIndex = 0;
        this.zIndex += 1;
      }
      this.zIndex = 0;
      this.levelIndex += 1;
    }
    return null;
  }

  step() {
    if (this.state !== 'pending') return this.summary();
    const started = this.now();
    this._currentSliceStarted = started;
    let reads = 0;
    try {
      while (this.state === 'pending') {
        const stale = this._staleReason();
        if (stale) return this._finish('cancelled', stale);
        if (this._budgetExpired()) return this._finish('truncated', 'budget');
        if (reads > 0 && this.now() - started >= this.sliceMs) break;
        if (reads >= this.maxReadsPerSlice) break;

        if (this.pending) {
          while (this.neighbourIndex < NEIGHBOUR_OFFSETS.length) {
            if (this._budgetExpired()) return this._finish('truncated', 'budget');
            if (reads > 0 && this.now() - started >= this.sliceMs) {
              this._recordSlice(started);
              this._currentSliceStarted = null;
              return this.summary();
            }
            if (reads >= this.maxReadsPerSlice) {
              this._recordSlice(started);
              this._currentSliceStarted = null;
              return this.summary();
            }
            const [ox, oy, oz] = NEIGHBOUR_OFFSETS[this.neighbourIndex++];
            const other = this._read(this.pending.x + ox, this.pending.y + oy, this.pending.z + oz);
            reads += 1;
            if (AIR_NEIGHBOURS.has(other)) {
              this.pending.exposed = true;
              break;
            }
          }
          if (this.pending) {
            if (this.pending.exposed) {
              this._insert({
                x: this.pending.x, y: this.pending.y, z: this.pending.z,
                name: this.pending.name, distance: this.pending.distance
              });
            }
            this.pending = null;
            this.neighbourIndex = 0;
          }
          continue;
        }

        const pos = this._nextPosition();
        if (!pos) return this._finish('completed');
        if (this.inside && !this.inside(pos)) continue;
        const name = this._read(pos.x, pos.y, pos.z);
        reads += 1;
        if (!name || !this.names.has(name)) continue;
        this.pending = {
          ...pos, name, exposed: false,
          distance: distance(this.origin, pos)
        };
        this.neighbourIndex = 0;
      }
    } catch (err) {
      return this._finish('failed', err && err.message ? err.message : String(err));
    }
    this._recordSlice(started);
    this._currentSliceStarted = null;
    return this.summary();
  }

  _recordSlice(started) {
    if (started === null || started === undefined) return;
    this.slices += 1;
    this.maxSliceMs = Math.max(this.maxSliceMs, this.now() - started);
  }

  summary() {
    return {
      ok: this.state === 'completed' || this.state === 'pending' || this.state === 'truncated',
      state: this.state,
      error: this.error,
      candidates: this.found.slice(),
      results: this.found.slice(),
      found: this.found.length,
      visited: this.visited,
      slices: this.slices,
      yields: this.yields,
      runVisited: this.visited - this._runBaseVisited,
      runSlices: this.slices - this._runBaseSlices,
      runYields: this.yields - this._runBaseYields,
      maxSliceMs: Math.round(this.maxSliceMs * 10) / 10,
      durationMs: Math.round((this.now() - this.startedAt) * 10) / 10,
      runDurationMs: Math.round((this.now() - this.runStartedAt) * 10) / 10,
      resumed: this.resumed,
      resumeDiscarded: this.resumeDiscarded,
      maxReadsPerSlice: this.maxReadsPerSlice,
      budgetMs: this.budgetMs,
      sliceMs: this.sliceMs,
      radius: this.radius,
      limit: this.limit,
      truncated: this.state === 'truncated',
      cancelled: this.state === 'cancelled',
      generation: this.generation,
      dimension: this.dimension
    };
  }

  runSync() {
    while (this.state === 'pending') this.step();
    return this.summary();
  }

  async run() {
    while (this.state === 'pending') {
      this.step();
      if (this.state === 'pending') {
        this.yields += 1;
        await this.yieldFn();
      }
    }
    const summary = this.summary();
    // A truncated scan keeps its cursor. The caller may resume it with a fresh
    // per-run budget instead of starting the same cube again from the origin.
    summary.resume = this.snapshot();
    return summary;
  }
}

/**
 * Synchronous compatibility wrapper. New asynchronous callers should use
 * `findExposedAsync()` so the event loop is actually released between slices.
 */
function findExposed(bot, names, { radius = 16, minY = -59, limit = 8, budgetMs = ACTION_SCAN_BUDGET_MS, inside = null } = {}) {
  // The synchronous wrapper is kept for compatibility, but it must not expose
  // the old `budgetMs: 0` footgun. Unbounded cooperative scans use
  // `findExposedAsync`, which yields between slices.
  const effectiveBudget = Number(budgetMs) > 0 ? budgetMs : ACTION_SCAN_BUDGET_MS;
  return new ExposedScanSession({ bot, names, radius, minY, limit, budgetMs: effectiveBudget, inside }).runSync().candidates;
}

function findExposedAsync(bot, names, {
  radius = 16, minY = -59, limit = 8,
  budgetMs = MINING_SCAN_BUDGET_MS, sliceMs = MINING_SCAN_SLICE_MS,
  inside = null, now = Date.now, shouldCancel = null, yieldFn = null,
  resume = null, maxReadsPerSlice = MAX_SCAN_READS_PER_SLICE
} = {}) {
  return new ExposedScanSession({
    bot, names, radius, minY, limit, budgetMs, sliceMs, inside, now, shouldCancel, yieldFn,
    resume, maxReadsPerSlice
  }).run();
}

/**
 * Ore mining with cave safety. Never digs into lava, never opens a liquid
 * ceiling, respects tool tiers, lights tunnels, and records discoveries in
 * shared memory with attribution.
 */
class MiningController {
  constructor({ bot, memory = null, ledger = null, logger = null, home = null, reservations = null } = {}) {
    if (!bot) throw new Error('MiningController requires a bot');
    this.bot = bot;
    this.memory = memory;
    this.ledger = ledger;
    this.logger = logger || new Logger({ level: 'warn' });
    this.home = home ? { ...home } : null;
    this.reservations = reservations || null;
    this.inventory = null;
    this.woodcutting = null;
    this.stats = {
      oresMined: 0, blocksDug: 0, hazardsAvoided: 0, torchesPlaced: 0, tunnels: 0, junkDropped: 0, inventoryFullStops: 0,
      toolBootstraps: 0, toolTier: 0,
      // Cooperative-scan telemetry. Bounded counters only; never a history.
      scanSlices: 0, scanYields: 0, scanBlockReads: 0, scanMaxSliceMs: 0,
      scanTruncated: 0, scanCancelled: 0, staleTargets: 0
    };
    this.lastScan = null;
    this.mined = {};
    this.stopRequested = false;
    this._bootstrapping = false;
    // At most one resumable scan per controller. It is a bounded cursor and a
    // capped candidate list, not a history of every block ever read.
    this._scanResume = null;
    this._scanResumeAt = 0;
  }

  updateHome(home) {
    this.home = home ? { ...home } : null;
    this._zoneCache = null;
    this._scanResume = null;
    this._scanResumeAt = 0;
  }

  attachHelpers({ inventory = null, woodcutting = null } = {}) {
    if (inventory) this.inventory = inventory;
    if (woodcutting) this.woodcutting = woodcutting;
  }

  zone() {
    return workZone(this.home, { margin: config.workZone ? config.workZone.margin : 0 });
  }

  _inZone(pos) {
    if (!this.home) return true;
    return inWorkZone(pos, this.home, { margin: 0 });
  }

  _zoneError(pos, action = 'mine') {
    const outside = outsideWorkZone(pos, this.home, { margin: 0 });
    const zone = outside ? outside.zone : this.zone();
    return {
      ok: false, code: 'OUTSIDE_WORK_ZONE', action,
      error: `${action} target at ${pos.x},${pos.y},${pos.z} is outside the ${zone.label} work zone`,
      position: { ...pos }, zone
    };
  }

  async _returnToZoneIfNeeded() {
    if (!this.home || this._inZone(this.bot.position)) return { ok: true };
    const target = clampToWorkZone(this.bot.position, this.home, { margin: config.workZone ? config.workZone.margin : 0 });
    const move = await this.bot.goTo(target, { range: 3, timeoutMs: 15000, priority: 'operator', owner: 'work-zone-return' });
    return {
      ok: !(move && move.ok === false), target, position: { ...this.bot.position },
      error: move && move.ok === false ? move.error : undefined,
      zone: this.zone()
    };
  }

  _pickTier() {
    const tool = this.bot.bestToolFor ? this.bot.bestToolFor('pickaxe') : null;
    return tool ? Number(tool.tier) || 0 : 0;
  }

  status() {
    const position = this.bot.position || { x: 0, y: 0, z: 0 };
    const now = Date.now();
    const moved = this._statusCache ? Math.hypot(position.x - this._statusCache.center.x, position.z - this._statusCache.center.z) : Infinity;
    // `findOres` is a synchronous 3-D world scan. Doing it for every bot on
    // every dashboard snapshot blocked the live event loop for 8-38 s, which
    // starved keepalives (EPIPE/ECONNRESET) and every bot's client tick.
    // Status scans are now cached with a roster-staggered TTL, only invalidated
    // by a long displacement, and hard-bounded by a small time budget. Five
    // blocks is enough for the panel.
    const ttl = statusTtl(this.bot.name, 0);
    if (!this._statusCache || moved > 16 || now - this._statusCache.at > ttl) {
      this._statusCache = {
        center: { x: position.x, z: position.z },
        at: now,
        ores: this.findOres({ radius: 5, limit: 5, budgetMs: STATUS_SCAN_BUDGET_MS })
      };
    }
    return {
      bot: this.bot.name,
      position: { ...position },
      pickaxe: this.bot.bestToolFor('pickaxe'),
      oresMined: { ...this.mined },
      stopped: Boolean(this.stopRequested),
      zone: this.zone(),
      reservations: this.reservations ? this.reservations.status() : null,
      stats: { ...this.stats },
      scan: {
        at: this._statusCache.at,
        radius: 5,
        ttlMs: ttl,
        capped: true,
        note: 'status sampling is cached and radius-limited; command scans use the full 24-block radius',
        last: this.lastScan
      },
      nearbyOres: this._statusCache.ores.map((o) => ({ name: o.name, position: { x: o.x, y: o.y, z: o.z }, distance: Math.round(distance(position, o)) }))
    };
  }

  stop() {
    this.stopRequested = true;
    this._scanResume = null;
    this._scanResumeAt = 0;
    return { ok: true, bot: this.bot.name, stopped: true };
  }

  _begin() {
    this.stopRequested = false;
    return true;
  }

  findOres({ radius = config.mining.maxSearchRadius, limit = 32, only = null, budgetMs = MINING_SCAN_BUDGET_MS } = {}) {
    // Exposed ore only: a flat findBlocks limit returns one deep buried layer,
    // which mineOre() can neither walk to nor reach with its pickaxe.
    // `budgetMs: 0` is still available to an explicit caller, but it is no
    // longer the default: an accidental unbounded 41^3 scan was one of the
    // remaining ways to block the shared event loop.
    const names = only ? oreVariants(only) : ORE_NAMES;
    const effectiveBudget = Number(budgetMs) > 0 ? budgetMs : MINING_SCAN_BUDGET_MS;
    return findExposed(this.bot, names, {
      radius: Math.min(radius, 20), minY: -59, limit, budgetMs: effectiveBudget,
      inside: this.home ? (pos) => this._inZone(pos) : null
    });
  }

  /** Cooperative version used by mining actions, with bounded slices and yields. */
  _scanKey({ names, radius, minY = -59, limit }) {
    const position = this.bot && this.bot.position
      ? `${Math.floor(this.bot.position.x)},${Math.floor(this.bot.position.y)},${Math.floor(this.bot.position.z)}`
      : 'no-position';
    const generation = this.bot && this.bot.connection && Number.isFinite(this.bot.connection.generation)
      ? this.bot.connection.generation
      : 'none';
    const dimension = this.bot && this.bot.dimension ? String(this.bot.dimension) : 'none';
    const home = this.home ? `${this.home.x},${this.home.y},${this.home.z}` : 'none';
    return [position, generation, dimension, radius, minY, limit, home, [...names].sort().join(',')].join('|');
  }

  _resumeFor(key) {
    if (!this._scanResume || this._scanResume.key !== key) {
      if (this._scanResume) this._scanResume = null;
      return null;
    }
    if (Date.now() - this._scanResumeAt > 60000) {
      this._scanResume = null;
      return null;
    }
    return this._scanResume.snapshot;
  }

  _rememberScan(key, scan) {
    if (scan && scan.resume) {
      this._scanResume = { key, snapshot: scan.resume };
      this._scanResumeAt = Date.now();
    } else if (this._scanResume && this._scanResume.key === key) {
      this._scanResume = null;
      this._scanResumeAt = 0;
    }
  }

  /**
   * One cooperative exposed-block scan with bounded slices, a hard per-slice
   * read cap and an optional resumable cursor. Every mining scan (ores and
   * generic blocks) goes through this seam so a new caller cannot reintroduce
   * an unbounded synchronous loop.
   */
  async _cooperativeScan({
    names, radius, minY = -59, limit = 32,
    budgetMs = MINING_SCAN_BUDGET_MS, sliceMs = MINING_SCAN_SLICE_MS,
    shouldCancel = null, honourStop = true, resumeScan = false, now = Date.now, yieldFn = null
  }) {
    const scanRadius = Math.min(radius, 20);
    const key = this._scanKey({ names, radius: scanRadius, minY, limit });
    const resume = resumeScan ? this._resumeFor(key) : null;
    let scan;
    try {
      scan = await findExposedAsync(this.bot, names, {
        radius: scanRadius, minY, limit, budgetMs, sliceMs,
        inside: this.home ? (pos) => this._inZone(pos) : null,
        shouldCancel: shouldCancel || (honourStop ? () => this.stopRequested : null),
        resume, now, yieldFn
      });
    } catch (err) {
      scan = {
        ok: false, state: 'failed', error: err.message || String(err), candidates: [],
        results: [], found: 0, visited: 0, slices: 0, yields: 0, maxSliceMs: 0,
        durationMs: 0, budgetMs, sliceMs, radius: scanRadius, limit,
        truncated: false, cancelled: false, generation: null, dimension: null,
        resumed: false, resume: null
      };
    }
    if (resumeScan) this._rememberScan(key, scan);
    this._recordScan(scan);
    return scan;
  }

  async findOresAsync({
    radius = config.mining.maxSearchRadius, limit = 32, only = null,
    budgetMs = MINING_SCAN_BUDGET_MS, sliceMs = MINING_SCAN_SLICE_MS,
    shouldCancel = null, honourStop = true, resumeScan = false,
    now = Date.now, yieldFn = null
  } = {}) {
    const names = only ? oreVariants(only) : ORE_NAMES;
    return this._cooperativeScan({
      names, radius, limit, budgetMs, sliceMs, resumeScan, now, yieldFn, honourStop,
      shouldCancel: shouldCancel || (honourStop ? () => this.stopRequested : null)
    });
  }

  _recordScan(scan) {
    if (!scan) return null;
    // A resumed summary carries cumulative counts from its cursor. Fleet
    // counters must add only the work done in this run, otherwise the first
    // slice is counted again on every resume.
    this.stats.scanSlices += Number(scan.runSlices === undefined ? scan.slices : scan.runSlices) || 0;
    this.stats.scanYields += Number(scan.runYields === undefined ? scan.yields : scan.runYields) || 0;
    this.stats.scanBlockReads += Number(scan.runVisited === undefined ? scan.visited : scan.runVisited) || 0;
    this.stats.scanMaxSliceMs = Math.max(this.stats.scanMaxSliceMs, Number(scan.maxSliceMs) || 0);
    if (scan.truncated) this.stats.scanTruncated += 1;
    if (scan.cancelled) this.stats.scanCancelled += 1;
    // Keep one bounded summary for the dashboard/operator. Do not retain the
    // candidate block objects after the caller has consumed them.
    this.lastScan = {
      at: Date.now(), state: scan.state || null, error: scan.error || null,
      found: scan.found || 0, visited: scan.visited || 0,
      slices: scan.slices || 0, yields: scan.yields || 0,
      runVisited: scan.runVisited === undefined ? (scan.visited || 0) : scan.runVisited,
      runSlices: scan.runSlices === undefined ? (scan.slices || 0) : scan.runSlices,
      runYields: scan.runYields === undefined ? (scan.yields || 0) : scan.runYields,
      maxSliceMs: scan.maxSliceMs || 0, durationMs: scan.durationMs || 0,
      runDurationMs: scan.runDurationMs || 0,
      maxReadsPerSlice: scan.maxReadsPerSlice || 0,
      resumable: Boolean(scan.resume),
      budgetMs: scan.budgetMs || 0, sliceMs: scan.sliceMs || 0,
      truncated: Boolean(scan.truncated), cancelled: Boolean(scan.cancelled),
      resumed: Boolean(scan.resumed), resumeDiscarded: scan.resumeDiscarded || null,
      generation: scan.generation === undefined ? null : scan.generation,
      dimension: scan.dimension === undefined ? null : scan.dimension
    };
    return this.lastScan;
  }

  _stillCurrent(generation = null, dimension = null, honourStop = true) {
    if (honourStop && this.stopRequested) return false;
    if (this.bot.ready === false || this.bot.connected === false) return false;
    if (generation !== null && this.bot.connection
      && this.bot.connection.generation !== undefined
      && this.bot.connection.generation !== generation) return false;
    if (dimension !== null && this.bot.dimension && String(this.bot.dimension) !== dimension) return false;
    return true;
  }

  _targetStillValid(target, generation = null, dimension = null) {
    if (!target) return false;
    if (!this._stillCurrent(generation, dimension)) return false;
    const block = this.bot.getBlock(target);
    if (!block || block.name !== target.name) return false;
    if (!this._inZone(target)) return false;
    if (this.reservations) {
      const holder = this.reservations.holder(oreKey(target));
      if (holder && holder.owner !== this.bot.name) return false;
    }
    return true;
  }

  /** Hazards are checked before every dig: adjacent lava/water and a liquid ceiling. */
  checkSafety(pos, { ignoreFloor = false } = {}) {
    const hazards = [];
    const neighbours = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
    for (const [dx, dy, dz] of neighbours) {
      const block = this.bot.getBlock({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz });
      const name = block ? block.name : 'air';
      if (HAZARDS.has(name)) hazards.push({ position: { x: pos.x + dx, y: pos.y + dy, z: pos.z + dz }, block: name, reason: 'adjacent hazard' });
    }
    // Liquids two blocks above mean the ceiling would be opened.
    for (let dy = 2; dy <= 3; dy++) {
      const above = this.bot.getBlock({ x: pos.x, y: pos.y + dy, z: pos.z });
      if (above && (above.name === 'water' || above.name === 'lava' || above.name === 'flowing_lava' || above.name === 'flowing_water')) {
        hazards.push({ position: { x: pos.x, y: pos.y + dy, z: pos.z }, block: above.name, reason: 'liquid ceiling' });
      }
    }
    const supported = this.bot.getBlock({ x: pos.x, y: pos.y - 1, z: pos.z });
    // A downward shaft deliberately removes the floor; that is not a fall
    // hazard, only an unsupported stance when working sideways.
    if (!ignoreFloor && (!supported || supported.name === 'air')) hazards.push({ block: 'air', reason: 'unsupported floor (fall risk)' });
    return { safe: hazards.length === 0, hazards };
  }

  /**
   * Digging is only successful when the world no longer reports the block.
   * `digBlock()` already verifies on the live adapter, but a mock/plugin can
   * resolve `{ok:true}` without changing the world. Counting that as mined
   * would corrupt the quota, inventory ledger and task completion.
   */
  async _digVerified(pos, expectedName, timeoutMs) {
    // Every dig path funnels through here, including branch mining and stair
    // shafts. A block whose drop cannot be held is left in the world: breaking
    // it would destroy the item while the run still counted the block.
    const space = await this._ensureInventorySpace();
    if (!space.ok) {
      return {
        ok: false, code: 'INVENTORY_FULL',
        error: 'inventory is full; deposit before mining',
        block: expectedName, position: { x: pos.x, y: pos.y, z: pos.z }, free: space.free
      };
    }
    const dig = await this.bot.digBlock(pos, { timeoutMs });
    if (!dig || !dig.ok) return { ok: false, error: (dig && dig.error) || 'dig failed', dig };
    const after = this.bot.getBlock(pos);
    if (!after || after.name === expectedName) {
      return {
        ok: false, code: 'DIG_UNVERIFIED',
        error: `${expectedName} is still present after the dig`,
        block: expectedName, position: { x: pos.x, y: pos.y, z: pos.z }
      };
    }
    return { ok: true, dig, block: expectedName, position: { x: pos.x, y: pos.y, z: pos.z } };
  }

  /**
   * Cooperative hazard evaluation. `checkSafety()` remains the exact
   * synchronous contract for read-only callers, but a mining action checks a
   * target on the shared event loop. A cold world can make one block read
   * expensive; reading nine neighbours in a row could otherwise become the
   * only uninterrupted work in an otherwise sliced operation.
   */
  async checkSafetyAsync(pos, {
    ignoreFloor = false, sliceMs = MINING_SCAN_SLICE_MS,
    now = Date.now, yieldFn = yieldToEventLoop
  } = {}) {
    const hazards = [];
    let started = now();
    let reads = 0;
    const read = async ({ x, y, z }) => {
      if (reads > 0 && now() - started >= sliceMs) {
        await yieldFn();
        started = now();
      }
      reads += 1;
      return this.bot.getBlock({ x, y, z });
    };
    const neighbours = [[0, -1, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
    for (const [dx, dy, dz] of neighbours) {
      const at = { x: pos.x + dx, y: pos.y + dy, z: pos.z + dz };
      const block = await read(at);
      const name = block ? block.name : 'air';
      if (HAZARDS.has(name)) hazards.push({ position: at, block: name, reason: 'adjacent hazard' });
    }
    for (let dy = 2; dy <= 3; dy++) {
      const at = { x: pos.x, y: pos.y + dy, z: pos.z };
      const above = await read(at);
      if (above && (above.name === 'water' || above.name === 'lava' || above.name === 'flowing_lava' || above.name === 'flowing_water')) {
        hazards.push({ position: at, block: above.name, reason: 'liquid ceiling' });
      }
    }
    const supported = await read({ x: pos.x, y: pos.y - 1, z: pos.z });
    if (!ignoreFloor && (!supported || supported.name === 'air')) hazards.push({ block: 'air', reason: 'unsupported floor (fall risk)' });
    return { safe: hazards.length === 0, hazards };
  }

  /**
   * Free slots, after throwing away junk the fleet never needs. Returns
   * `{ok:false}` when the bot is still full, so mining can ask for a deposit
   * instead of dropping ore on the ground to despawn.
   */
  async _ensureInventorySpace() {
    const free = () => {
      if (typeof this.bot.inventorySlots === 'function') {
        const usage = this.bot.inventorySlots();
        if (usage && Number.isFinite(Number(usage.free))) return Number(usage.free);
      }
      if (typeof this.bot.isInventoryFull === 'function') return this.bot.isInventoryFull() ? 0 : 36;
      return 36;
    };
    // One free slot is enough for one ore: its drop is a single stack. Only a
    // genuinely full inventory stops the dig.
    let available = free();
    if (available >= 1) return { ok: true, free: available };
    if (typeof this.bot.dropJunk === 'function') {
      try {
        const dropped = await this.bot.dropJunk();
        if (dropped && Array.isArray(dropped.dropped) && dropped.dropped.length) {
          this.stats.junkDropped = (this.stats.junkDropped || 0) + dropped.dropped.length;
        }
      } catch (_) { /* junk cleanup is best effort */ }
    }
    if (typeof this.bot.organise === 'function') {
      try { await this.bot.organise(); } catch (_) { /* best effort */ }
    }
    available = free();
    return { ok: available >= 1, free: available };
  }

  _toolOk(oreName) {
    const required = requiredPickaxeTier(oreName);
    const tool = this.bot.bestToolFor ? this.bot.bestToolFor('pickaxe') : null;
    return { ok: Boolean(tool) && Number(tool.tier) >= required, required, tier: tool ? Number(tool.tier) || 0 : 0, tool: tool ? tool.name : null };
  }

  /**
   * Every `mine <target>` starts here. The old controller only checked the
   * current pick at the block and returned "need pickaxe tier 3", which left a
   * bot with no iron pick standing next to a diamond vein forever. This is the
   * bootstrap the operator asked for: craft/gather the missing tool chain, and
   * for iron actually mine iron + coal, smelt three ingots and craft the pick.
   * It works for every target in the catalog, not just diamonds.
   */
  async ensurePickaxeFor(target, { context = 'mining' } = {}) {
    const required = requiredPickaxeTier(target);
    const before = this._pickTier();
    if (!required || before >= required) {
      return { ok: true, required, have: before, tool: this.bot.bestToolFor ? this.bot.bestToolFor('pickaxe') : null, steps: [] };
    }
    if (this._bootstrapping) {
      return {
        ok: false, code: 'TOOL_BOOTSTRAP_BUSY', required, have: before,
        error: 'another tool bootstrap is already running for this bot'
      };
    }
    this._bootstrapping = true;
    const startedAt = Date.now();
    const steps = [];
    try {
      for (let tier = 1; tier <= required; tier++) {
        if (this._pickTier() >= tier) continue;
        const step = await this._obtainPickaxe(tier);
        steps.push(step);
        if (!step.ok) {
          return {
            ok: false, code: 'TOOL_REQUIRED', required, have: this._pickTier(),
            target, context, steps, ms: Date.now() - startedAt,
            error: step.error || `could not obtain pickaxe tier ${tier}`
          };
        }
      }
      const have = this._pickTier();
      if (have < required) {
        return {
          ok: false, code: 'TOOL_REQUIRED', required, have, target, context, steps,
          error: `tool bootstrap finished at tier ${have}, need ${required}`
        };
      }
      this.stats.toolTier = have;
      this.stats.toolBootstraps++;
      this.logger.info(`[${this.bot.name}] tool chain ready for ${target}: tier ${have}/${required} (${steps.filter((step) => step.crafted).map((step) => step.tool).join(', ') || 'already held'})`);
      return { ok: true, required, have, tool: this.bot.bestToolFor('pickaxe'), steps, ms: Date.now() - startedAt };
    } finally {
      this._bootstrapping = false;
    }
  }

  async _craft(item, count = 1) {
    if (!this.bot || typeof this.bot.craft !== 'function') {
      return { ok: false, error: 'this adapter cannot craft' };
    }
    let result = await this.bot.craft(item, count).catch((err) => ({ ok: false, error: err.message }));
    if (!result.ok && this.inventory && /recipe|table|crafting/i.test(String(result.error || ''))) {
      const table = await this.inventory.ensureCraftingTable().catch((err) => ({ ok: false, error: err.message }));
      if (table.ok) result = await this.bot.craft(item, count).catch((err) => ({ ok: false, error: err.message }));
    }
    return result;
  }

  async _ensureSticks(needed = 2) {
    if ((this.bot.countItem ? this.bot.countItem('stick') : 0) >= needed) return { ok: true, have: this.bot.countItem('stick') };
    if (!this.inventory || typeof this.inventory.ensurePlanks !== 'function') {
      return { ok: false, error: 'no inventory helper to mill planks' };
    }
    // No logs/planks at all: a bootstrap is allowed to gather the wood it
    // needs, inside the same work zone and with the same tree reservations.
    const hasWood = Object.keys(this.bot.inventory || {}).some((name) => /_log$|_wood$|_planks$/.test(name));
    let woodRun = null;
    if (!hasWood && this.woodcutting) {
      woodRun = await this.woodcutting.tick({ maxTrees: 1, relocate: true, maxRelocations: 1 });
      if (!(woodRun.chopped > 0)) {
        return { ok: false, error: `no wood for a pickaxe: ${woodRun.error || woodRun.reason || 'no tree was chopped'}` };
      }
    }
    const planks = await this.inventory.ensurePlanks(2);
    if (woodRun) planks.woodRun = { chopped: woodRun.chopped, elapsedMs: woodRun.elapsedMs };
    if (!planks.ok) return { ok: false, error: `no planks for sticks: ${planks.error}` };
    const crafted = await this._craft('stick', 1);
    if (!crafted.ok) return { ok: false, error: `cannot craft sticks: ${crafted.error}` };
    const have = this.bot.countItem('stick');
    return have >= needed ? { ok: true, have, crafted: true } : { ok: false, error: `only ${have} sticks after crafting` };
  }

  async _mineFor(ore, count, { minY = -59, attempts = 2 } = {}) {
    let gathered = 0;
    const runs = [];
    for (let i = 0; i < Math.max(1, attempts) && gathered < count && !this.stopRequested; i++) {
      const result = await this.mineOresDeep({
        radius: 48, limit: Math.max(1, count - gathered), minY, only: ore
      });
      runs.push({ mined: result.mined || 0, error: result.error, code: result.code });
      gathered += Number(result.mined) || 0;
      if (result.code === 'TOOL_REQUIRED' || result.code === 'OUTSIDE_WORK_ZONE') break;
    }
    return { ok: gathered >= count, ore, needed: count, gathered, runs };
  }

  async _ensureCobblestone(needed) {
    let have = this.bot.countItem('cobblestone');
    if (have >= needed) return { ok: true, have };
    const mined = await this.mineBlocks({ block: 'stone', radius: 16, limit: Math.max(1, needed - have), minY: -59 });
    have = this.bot.countItem('cobblestone');
    return have >= needed
      ? { ok: true, have, mined: mined.mined || 0 }
      : { ok: false, error: `need ${needed} cobblestone, hold ${have}${mined.error ? ` (${mined.error})` : ''}` };
  }

  async _ensureFurnace() {
    if (this.inventory && typeof this.inventory.ensureFurnace === 'function') {
      return this.inventory.ensureFurnace();
    }
    return { ok: true, external: true, note: 'adapter handles smelting without a placed furnace' };
  }

  async _ensureIronIngots(needed = 3) {
    let ingots = this.bot.countItem('iron_ingot');
    if (ingots >= needed) return { ok: true, have: ingots, smelted: 0 };
    let raw = this.bot.countItem('raw_iron');
    const missingRaw = Math.max(0, needed - ingots - raw);
    let mining = null;
    if (missingRaw > 0) {
      mining = await this._mineFor('iron_ore', missingRaw);
      raw = this.bot.countItem('raw_iron');
    }
    if (ingots + raw < needed) {
      return {
        ok: false, have: ingots, raw, needed, mining,
        error: `need ${needed} iron ingots, have ${ingots} ingot(s) and ${raw} raw iron${mining ? ` after mining ${mining.gathered}` : ''}`
      };
    }
    // Fuel is a real prerequisite for a live furnace. Mine coal when the bot
    // has none (the operator asked for iron + coal); planks/charcoal remain an
    // honest fallback if coal is not reachable in the work zone.
    const fuel = () => (this.bot.countItem('coal') || this.bot.countItem('charcoal') || this.bot.countItem('oak_planks') || 0);
    let coalMining = null;
    if (!this.bot.countItem('coal') && !this.bot.countItem('charcoal')) {
      coalMining = await this._mineFor('coal_ore', 1, { attempts: 1 });
    }
    if (!fuel()) {
      return { ok: false, have: ingots, raw, needed, mining, coalMining, error: 'no furnace fuel (coal, charcoal or planks)' };
    }
    let furnace = await this._ensureFurnace();
    if (!furnace.ok && this.bot.countItem('cobblestone') < 8) {
      // A live furnace needs 8 cobblestone. Do not make the iron chain depend
      // on the operator having pre-mined that stack.
      const cobble = await this._ensureCobblestone(8);
      if (cobble.ok) furnace = await this._ensureFurnace();
      else furnace = { ...furnace, cobble };
    }
    if (!furnace.ok) return { ok: false, have: ingots, raw, needed, mining, furnace, error: `no usable furnace: ${furnace.error}` };
    const before = this.bot.countItem('iron_ingot');
    const smelt = await this.bot.smelt('raw_iron', Math.min(raw, needed - ingots)).catch((err) => ({ ok: false, error: err.message }));
    const gained = this.bot.countItem('iron_ingot') - before;
    if (!smelt.ok || gained < Math.min(raw, needed - ingots)) {
      return {
        ok: false, have: this.bot.countItem('iron_ingot'), raw, needed, mining, coalMining, furnace, smelt,
        error: `smelted ${gained} iron ingot(s), needed ${Math.min(raw, needed - ingots)}${smelt.error ? `: ${smelt.error}` : ''}`
      };
    }
    this.logger.info(`[${this.bot.name}] smelted ${gained} iron ingot(s) for a tool (fuel ${this.bot.countItem('coal') ? 'coal' : 'fallback'})`);
    return { ok: true, have: this.bot.countItem('iron_ingot'), smelted: gained, mining, coalMining, furnace };
  }

  async _ensureDiamonds(needed = 3) {
    let have = this.bot.countItem('diamond');
    if (have >= needed) return { ok: true, have };
    const mined = await this._mineFor('diamond_ore', needed - have);
    have = this.bot.countItem('diamond');
    return have >= needed
      ? { ok: true, have, mined: mined.gathered }
      : { ok: false, error: `need ${needed} diamonds, have ${have}${mined.runs.some((r) => r.error) ? ` (${mined.runs.map((r) => r.error).filter(Boolean).join('; ')})` : ''}` };
  }

  async _obtainPickaxe(tier) {
    const tool = PICKAXE_FOR_TIER[tier];
    if (!tool) return { ok: false, tier, error: `no pickaxe recipe for tier ${tier}` };
    if (this._pickTier() >= tier) return { ok: true, tier, tool: this.bot.bestToolFor('pickaxe'), already: true };
    const recipe = PICKAXE_RECIPES[tool];
    const sticks = await this._ensureSticks(recipe.stick || 2);
    if (!sticks.ok) return { ok: false, tier, tool, error: sticks.error };
    if (tier === 1) {
      if (!this.inventory) return { ok: false, tier, tool, error: 'no inventory helper to craft a wooden pickaxe' };
      const planks = await this.inventory.ensurePlanks(recipe.planks).catch((err) => ({ ok: false, error: err.message }));
      if (!planks.ok) return { ok: false, tier, tool, error: planks.error || 'no planks for a wooden pickaxe' };
    } else if (tier === 2) {
      const cobble = await this._ensureCobblestone(recipe.cobblestone);
      if (!cobble.ok) return { ok: false, tier, tool, error: cobble.error };
    } else if (tier === 3) {
      const iron = await this._ensureIronIngots(recipe.iron_ingot);
      if (!iron.ok) return { ok: false, tier, tool, error: iron.error, iron };
    } else if (tier === 4) {
      const diamond = await this._ensureDiamonds(recipe.diamond);
      if (!diamond.ok) return { ok: false, tier, tool, error: diamond.error };
    }
    const crafted = await this._craft(tool, 1);
    if (!crafted.ok) return { ok: false, tier, tool, error: `cannot craft ${tool}: ${crafted.error}` };
    const after = this._pickTier();
    if (after < tier) return { ok: false, tier, tool, error: `${tool} was not visible after crafting (have tier ${after})` };
    this.stats.toolTier = after;
    return { ok: true, tier, tool, crafted: true, have: after };
  }

  async mineOre(pos, {
    collect = true, claim = true, deadlineAt = 0,
    generation: expectedGeneration = undefined, dimension: expectedDimension = undefined
  } = {}) {
    if (this.stopRequested) return { ok: false, code: 'CANCELLED', error: 'mining was cancelled before this ore' };
    if (this.bot.ready === false || this.bot.connected === false) {
      return { ok: false, code: 'NOT_READY', error: 'bot disconnected before this ore' };
    }
    const block = this.bot.getBlock(pos);
    if (!block || block.name === 'air') return { ok: false, error: 'block is air' };
    if (!isOreName(block.name)) return { ok: false, error: `not an ore: ${block.name}` };
    // A caller that discovered this ore in an earlier slice passes its scan
    // generation/dimension, so a reconnect between the scan check and this
    // call cannot turn the old coordinates into a dig in the new world.
    const generation = expectedGeneration !== undefined
      ? expectedGeneration
      : (this.bot.connection && Number.isFinite(this.bot.connection.generation) ? this.bot.connection.generation : null);
    const dimension = expectedDimension !== undefined
      ? expectedDimension
      : (this.bot.dimension ? String(this.bot.dimension) : null);
    if (!this._inZone(pos)) return this._zoneError(pos, 'mine');
    const safety = await this.checkSafetyAsync(pos);
    if (!safety.safe) {
      this.stats.hazardsAvoided++;
      return { ok: false, error: 'unsafe to mine', hazards: safety.hazards, ore: block.name };
    }
    // checkSafetyAsync yields between cold neighbour reads. Cancellation, a
    // reconnect or a changed block must not be ignored just because the hazard
    // result was computed before the yield.
    if (!this._stillCurrent(generation, dimension)) {
      return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed while checking hazards' };
    }
    const current = this.bot.getBlock(pos);
    if (!current || current.name !== block.name) {
      return { ok: false, code: 'STALE_TARGET', error: 'block changed while checking hazards' };
    }
    // A full inventory is why ore drops end up on the ground and despawn. Check
    // it before every ore, free what may be freed, and refuse the dig rather
    // than counting items the fleet does not have.
    const space = await this._ensureInventorySpace();
    if (!space.ok) {
      return {
        ok: false, code: 'INVENTORY_FULL', error: 'inventory is full; deposit before mining',
        ore: block.name, position: { ...pos }, free: space.free
      };
    }
    const tool = this._toolOk(block.name);
    if (!tool.ok) {
      return {
        ok: false, code: 'TOOL_REQUIRED', error: `need pickaxe tier ${tool.required}`,
        required: tool.required, have: tool.tier, ore: block.name
      };
    }
    const key = oreKey(pos);
    let lease = null;
    if (claim && this.reservations) {
      lease = this.reservations.claim(key, this.bot.name, { ttlMs: 90000 });
      if (!lease.ok) {
        return {
          ok: false, code: 'ORE_RESERVED', error: `ore is already claimed by ${lease.owner}`,
          ore: block.name, position: { ...pos }, holder: lease.owner
        };
      }
    }
    try {
      // Pathfinding is the expensive part of an ore run. An ore already inside
      // mining reach needs no walk at all.
      const remaining = (fallback) => deadlineAt ? Math.max(600, Math.min(fallback, deadlineAt - Date.now())) : fallback;
      if (deadlineAt && Date.now() >= deadlineAt) return { ok: false, code: 'TIME_BUDGET', error: 'mining time budget exhausted before this ore', ore: block.name, position: { ...pos } };
      if (!this._stillCurrent(generation, dimension)) {
        return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed before this ore', ore: block.name, position: { ...pos } };
      }
      if (distance(this.bot.position, pos) > 4.4) {
        const move = await this.bot.goTo(pos, { range: 3, timeoutMs: remaining(12000), ...APPROACH_DIG });
        if (move && move.ok === false) return { ok: false, error: move.error, ore: block.name };
        // goTo() can outlive a reconnect or a dimension change. Never dig a
        // block from the new world using coordinates discovered in the old one.
        if (!this._stillCurrent(generation, dimension)) {
          return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed while moving to this ore', ore: block.name, position: { ...pos } };
        }
      }
      await this.bot.equipBestTool('pickaxe');
      if (!this._stillCurrent(generation, dimension)) {
        return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed before the dig', ore: block.name, position: { ...pos } };
      }
      const current = this.bot.getBlock(pos);
      if (!current || current.name !== block.name) {
        return { ok: false, code: 'STALE_TARGET', error: 'ore changed before it could be mined', ore: block.name, position: { ...pos } };
      }
      const beforeInventory = { ...(this.bot.inventory || {}) };
      const dig = await this._digVerified(pos, block.name, remaining(20000));
      if (!dig.ok) return { ...dig, ore: block.name };
      this.stats.blocksDug++;
      this.stats.oresMined++;
      const drop = ORE_DROPS[block.name];
      // A fleet run collects once at the end; a single dig still collects now.
      if (collect && typeof this.bot.collectDrops === 'function') await this.bot.collectDrops(6, { target: pos });
      // Truthful yield: lapis gives 4-9, redstone 4-5, copper 2-5, fortune
      // multiplies and silk touch gives the block. Count what the inventory
      // actually gained, never "one per ore".
      const gained = collect
        ? inventoryGain(beforeInventory, this.bot.inventory || {})
        : { ...(dig.drops || {}) };
      const counted = Object.entries(gained).filter(([, count]) => Number(count) > 0);
      for (const [name, count] of counted) this.mined[name] = (this.mined[name] || 0) + Number(count);
      const gainedTotal = counted.reduce((sum, [, count]) => sum + Number(count), 0);
      if (this.memory) {
        this.memory.observe({
          type: 'ORE_DEPOSIT', resource: block.name, position: { ...pos }, reportedBy: this.bot.name,
          confidence: 0.95, status: 'MINED', data: { drop, at: Date.now(), miner: this.bot.name }
        });
      }
      if (this.ledger) {
        this.ledger.updateBotInventory(this.bot.name, this.bot.inventory);
        const reserves = counted.length ? counted : [[drop, 1]];
        for (const [name, count] of reserves) {
          const reserve = this.ledger.reserve(name, Number(count), { purpose: 'mining', owner: this.bot.name });
          if (reserve.ok) this.ledger.commit(reserve.reservation.id, Number(count));
        }
      }
      return {
        ok: true, ore: block.name, drop,
        // `collect:false` (a fleet sweep collects once at the end) has no
        // inventory delta yet; one ore is still at least one drop.
        count: gainedTotal || counted.length || (drop ? 1 : 0),
        gained: counted.length ? Object.fromEntries(counted) : (drop ? { [drop]: 1 } : {}),
        position: { ...pos }
      };
    } finally {
      if (lease && lease.ok) this.reservations.release(key, this.bot.name);
    }
  }

  /**
   * Work until the controller would be cancelled anyway. The old loops used
   * the 12 s move and 20 s dig defaults per block, so a stubborn target could
   * consume the whole 60 s action watchdog and be killed without returning the
   * blocks it had already mined.
   */
  _workDeadline(startedAt) {
    const limit = Math.max(8000, Number(config.autonomy.actionTimeoutMs) || 60000);
    return startedAt + Math.max(5000, limit - 8000);
  }

  /** Mine a specific block type (stone, cobblestone, deepslate) with the same safety rules. */
  async mineBlocks({ block: blockName = 'stone', radius = 24, limit = 16, minY = -59 } = {}) {
    this._begin();
    const startedAt = Date.now();
    const deadline = this._workDeadline(startedAt);
    const zoneReturn = await this._returnToZoneIfNeeded();
    if (!zoneReturn.ok) {
      return {
        ok: false, mined: 0, skipped: 0, results: [], block: blockName,
        code: 'OUTSIDE_WORK_ZONE', zoneReturn, error: `outside the work zone and could not return: ${zoneReturn.error || 'path unavailable'}`
      };
    }
    const toolCheck = await this.ensurePickaxeFor(blockName, { context: 'mineBlocks' });
    if (!toolCheck.ok) {
      return {
        ok: false, mined: 0, skipped: 0, results: [], block: blockName,
        code: toolCheck.code || 'TOOL_REQUIRED', tool: toolCheck, error: toolCheck.error
      };
    }
    const names = [blockName, blockName === 'stone' ? 'deepslate' : null].filter(Boolean);
    const scan = await this._cooperativeScan({
      names, radius: 16, minY, limit,
      budgetMs: MINING_SCAN_BUDGET_MS, sliceMs: MINING_SCAN_SLICE_MS,
      resumeScan: true
    });
    const scanSummary = this.lastScan;
    const targets = scan.candidates
      // Only exposed blocks are mineable without a tunnel: aiming at buried
      // stone made goTo() fall back to the surface and every dig fail as
      // "too far to dig", freezing the quota.
      .map((b) => ({ ...b, distance: distance(this.bot.position, b) }))
      .sort((a, b) => a.distance - b.distance);
    const results = [];
    for (const target of targets) {
      if (Date.now() >= deadline) {
        results.push({ ok: false, code: 'TIME_BUDGET', error: 'mining time budget exhausted before the next block' });
        break;
      }
      if (!this._stillCurrent(scan.generation, scan.dimension)) {
        this.stats.staleTargets += 1;
        results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed before the next block' });
        break;
      }
      if (!this._targetStillValid(target, scan.generation, scan.dimension)) {
        this.stats.staleTargets += 1;
        continue;
      }
      // Mock and very fast live adapters resolve their awaits as microtasks;
      // without a macrotask yield a whole quota runs in one event-loop turn.
      await new Promise((resolve) => setImmediate(resolve));
      if (!this._targetStillValid(target, scan.generation, scan.dimension)) {
        this.stats.staleTargets += 1;
        continue;
      }
      const block = this.bot.getBlock(target);
      if (!block || block.name === 'air') continue;
      const safety = await this.checkSafetyAsync(target);
      if (!safety.safe) {
        this.stats.hazardsAvoided++;
        results.push({ ok: false, error: 'unsafe to mine', hazards: safety.hazards, block: block.name });
        continue;
      }
      if (!this._targetStillValid(target, scan.generation, scan.dimension)) {
        this.stats.staleTargets += 1;
        results.push({ ok: false, code: 'STALE_TARGET', error: 'block changed while checking hazards', position: { x: target.x, y: target.y, z: target.z } });
        continue;
      }
      const required = requiredPickaxeTier(block.name);
      const tool = required > 0 ? this.bot.bestToolFor('pickaxe') : (this.bot.bestToolFor('shovel') || this.bot.bestToolFor('pickaxe'));
      if (required > 0 && (!tool || Number(tool.tier) < required)) {
        results.push({ ok: false, code: 'TOOL_REQUIRED', error: `need pickaxe tier ${required} for ${block.name}`, required, have: tool ? tool.tier : 0 });
        break;
      }
      const stance = NEIGHBOUR_OFFSETS
        .map(([ox, oy, oz]) => ({ x: target.x + ox, y: target.y + oy, z: target.z + oz }))
        .find((n) => {
          const block = this.bot.getBlock(n);
          return block && (block.name === 'air' || block.name === 'cave_air' || block.name === 'water');
        });
      if (distance(this.bot.position, target) > 4.4) {
        const moveTimeout = Math.max(800, Math.min(12000, deadline - Date.now()));
        const move = await this.bot.goTo(stance || target, { range: 1, timeoutMs: moveTimeout, ...APPROACH_DIG });
        if (move && move.ok === false) {
          results.push({ ok: false, error: move.error });
          continue;
        }
        if (!this._targetStillValid(target, scan.generation, scan.dimension)) {
          this.stats.staleTargets += 1;
          results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed while moving to this block' });
          continue;
        }
      }
      await this.bot.equipBestTool(required > 0 ? 'pickaxe' : 'shovel').catch(() => null);
      if (!this._stillCurrent(scan.generation, scan.dimension)) {
        this.stats.staleTargets += 1;
        results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed before the dig' });
        continue;
      }
      const current = this.bot.getBlock(target);
      if (!current || current.name !== block.name) {
        this.stats.staleTargets += 1;
        results.push({ ok: false, code: 'STALE_TARGET', error: 'block changed before the dig' });
        continue;
      }
      // The ore path refuses a dig it cannot keep. Block mining had no such
      // guard, so a full inventory kept digging and the drops were lost on the
      // ground while the command still counted them as mined.
      const space = await this._ensureInventorySpace();
      if (!space.ok) {
        results.push({ ok: false, code: 'INVENTORY_FULL', error: 'inventory is full; deposit before mining' });
        break;
      }
      const dig = await this._digVerified(target, block.name, Math.max(1000, Math.min(20000, deadline - Date.now())));
      if (!dig.ok) {
        results.push({ ok: false, ...dig });
        continue;
      }
      this.stats.blocksDug++;
      if (typeof this.bot.collectDrops === 'function') await this.bot.collectDrops(4);
      results.push({ ok: true, block: block.name, position: { x: target.x, y: target.y, z: target.z } });
      if (this.bot.health <= config.mining.retreatHealth || this.stopRequested) break;
    }
    let mined = results.filter((r) => r.ok).length;
    if (!mined) {
      // No reachable exposed block: drive a climbable staircase access shaft and
      // take the requested block from its landings.
      const shaftOrigin = { ...this.bot.position };
      const shaftDir = this._shaftDirection();
      for (let depth = 0; depth < 8 && mined < limit && !this.stopRequested && Date.now() < deadline; depth++) {
        const below = this._stairTarget(shaftOrigin, depth, shaftDir);
        if (below.y < minY) {
          results.push({ ok: false, error: `minimum mining depth ${minY} reached`, depthReached: below.y });
          break;
        }
        if (!this._inZone(below)) {
          results.push({ ok: false, code: 'OUTSIDE_WORK_ZONE', error: `shaft would leave the work zone at ${below.x},${below.z}`, zone: this.zone() });
          break;
        }
        const block = this.bot.getBlock(below);
        const head = this.bot.getBlock({ x: below.x, y: below.y + 1, z: below.z });
        if ((!block || block.name === 'air') && (!head || head.name === 'air')) {
          const move = await this.bot.goTo(below, { range: 0, timeoutMs: Math.max(800, Math.min(12000, deadline - Date.now())), ...APPROACH_DIG });
          if (!move || move.ok === false) break;
          if (!this._stillCurrent(scan.generation, scan.dimension)) {
            results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed while entering the shaft' });
            break;
          }
          continue;
        }
        const shaftSpace = await this._ensureInventorySpace();
        if (!shaftSpace.ok) {
          results.push({ ok: false, code: 'INVENTORY_FULL', error: 'inventory is full; deposit before mining' });
          break;
        }
        const stair = await this._digStairStep({
          origin: shaftOrigin, direction: shaftDir, step: depth, deadline,
          generation: scan.generation, dimension: scan.dimension
        });
        if (!stair.ok) {
          results.push(stair);
          break;
        }
        const isWanted = stair.block === blockName || (blockName === 'stone' && stair.block === 'deepslate');
        if (isWanted) mined++;
        results.push({ ok: true, block: stair.block, position: below, shaft: true, climbable: true });
        const move = await this.bot.goTo(below, { range: 0, timeoutMs: Math.max(800, Math.min(12000, deadline - Date.now())), ...APPROACH_DIG });
        if (!move || move.ok === false) break;
        if (!this._stillCurrent(scan.generation, scan.dimension)) {
          results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed while descending the shaft' });
          break;
        }
        if (typeof this.bot.collectDrops === 'function') await this.bot.collectDrops(4);
      }
    }
    if (!mined && !this.stopRequested) {
      // The local pocket and the vertical shaft are exhausted (or the depth
      // floor blocked it). Drive a short horizontal branch instead of idling
      // at the bottom of the band forever. `branchMine()` begins a fresh
      // operation and clears the stop latch, so a cancellation observed in the
      // shaft must never fall through into it.
      this._branchAxis = this._branchAxis === 'z' ? 'x' : 'z';
      this._branchDir = -(this._branchDir || 1);
      const branch = await this.branchMine({ length: 12, axis: this._branchAxis, direction: this._branchDir, torchEvery: 6, deadlineAt: deadline });
      mined += branch.mined;
      const branchCode = branch.stopped && branch.stopped.code ? branch.stopped.code : null;
      results.push({
        ok: branch.mined > 0, branch: true, mined: branch.mined, stopped: branch.stopped,
        axis: this._branchAxis, ...(branchCode ? { code: branchCode } : {})
      });
    }
    const elapsedMs = Date.now() - startedAt;
    if (mined > 0) this.logger.info(`[${this.bot.name}] mine ${blockName}: ${mined} block(s) in ${elapsedMs}ms (${this._pickTier()} tier pick)`);
    const depositNeeded = results.some((r) => r.code === 'INVENTORY_FULL');
    if (depositNeeded) this.stats.inventoryFullStops = (this.stats.inventoryFullStops || 0) + 1;
    return {
      ok: mined > 0, mined, skipped: results.filter((r) => !r.ok).length, results,
      block: blockName, elapsedMs, zone: this.zone(), tool: toolCheck,
      ...(depositNeeded ? { code: 'INVENTORY_FULL', error: 'inventory is full; deposit before mining' } : {}),
      scan: scanSummary, scanTruncated: Boolean(scan.truncated),
      // A full inventory is the actionable cause even when the scan also ran
      // out of budget; reporting SCAN_TRUNCATED there hides the deposit fix.
      ...(mined === 0 && scan.truncated && !depositNeeded
        ? { code: 'SCAN_TRUNCATED', error: 'block scan budget expired before a target could be mined' }
        : {})
    };
  }

  /**
   * A climbable access shaft. A straight 1x1 hole is a one-way trip for the
   * pathfinder: live miners reached y=33 and then reported `no path ... to
   * -1,64,4` because no jump/ladder route exists out of a vertical shaft. This
   * staircase takes one block sideways and one down per step, keeping the
   * block under every landing and two blocks of headroom, so the same route
   * walks back up.
   */
  _shaftDirection() {
    const dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
    return dirs[(Number(this.index) || 0) % dirs.length];
  }

  _stairTarget(origin, step, direction) {
    return {
      x: Math.floor(origin.x) + direction[0] * (step + 1),
      y: Math.floor(origin.y) - (step + 1),
      z: Math.floor(origin.z) + direction[1] * (step + 1)
    };
  }

  async _digStairStep({ origin, direction, step, deadline, generation = null, dimension = null }) {
    const feet = this._stairTarget(origin, step, direction);
    const head = { ...feet, y: feet.y + 1 };
    if (!this._inZone(feet) || !this._inZone(head)) {
      return { ok: false, code: 'OUTSIDE_WORK_ZONE', error: `stair would leave the work zone at ${feet.x},${feet.z}`, zone: this.zone(), position: feet };
    }
    let feetName = null;
    for (const pos of [feet, head]) {
      if (!this._stillCurrent(generation, dimension)) {
        return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed during the stair dig', position: feet };
      }
      const block = this.bot.getBlock(pos);
      if (!block || block.name === 'air' || block.name === 'cave_air') continue;
      if (HAZARDS.has(block.name)) return { ok: false, error: `hazard ${block.name}`, position: pos };
      const safety = await this.checkSafetyAsync(pos, { ignoreFloor: true });
      if (!safety.safe) {
        this.stats.hazardsAvoided++;
        return { ok: false, error: 'unsafe stair block', hazards: safety.hazards, position: pos };
      }
      if (!this._stillCurrent(generation, dimension)) {
        return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed while checking stair hazards', position: pos };
      }
      const timeoutMs = Math.max(1000, Math.min(20000, deadline - Date.now()));
      const dig = await this._digVerified(pos, block.name, timeoutMs);
      if (!dig.ok) return { ...dig, position: pos };
      this.stats.blocksDug++;
      if (pos === feet) feetName = block.name;
      if (!this._stillCurrent(generation, dimension)) {
        return { ok: false, code: 'STALE_TARGET', error: 'world or connection changed during the stair dig', position: feet, partial: true };
      }
    }
    return { ok: true, position: feet, block: feetName };
  }

  /** Mine every safe ore in range, best-first by distance. */
  async mineNearby({ radius = 24, limit = 16, only = null, deadlineAt = 0 } = {}) {
    this._begin();
    const startedAt = Date.now();
    const deadline = deadlineAt || this._workDeadline(startedAt);
    const zoneReturn = await this._returnToZoneIfNeeded();
    if (!zoneReturn.ok) {
      return {
        ok: false, mined: 0, skipped: 0, results: [], code: 'OUTSIDE_WORK_ZONE',
        zoneReturn, error: `outside the work zone and could not return: ${zoneReturn.error || 'path unavailable'}`
      };
    }
    let toolCheck = only
      ? await this.ensurePickaxeFor(only, { context: 'mineNearby' })
      : { ok: true, required: 0, skipped: true };
    if (!toolCheck.ok) {
      return {
        ok: false, mined: 0, skipped: 0, results: [], code: toolCheck.code || 'TOOL_REQUIRED',
        tool: toolCheck, error: toolCheck.error, elapsedMs: Date.now() - startedAt
      };
    }
    const scanBudget = Math.min(MINING_SCAN_BUDGET_MS, Math.max(1, deadline - Date.now()));
    let scan = await this.findOresAsync({ radius, limit: Math.max(limit * 3, limit), only, budgetMs: scanBudget, resumeScan: true });
    let found = scan.candidates;
    // A budget-truncated scan proves nothing: it stopped before reaching part of
    // the cube. The cursor is resumable, so continue (bounded) before concluding
    // there is no ore. Falling straight through to a blind shaft made the fleet
    // mine nothing under load even though ore was right next to the bot.
    for (let more = 0; more < 3 && !found.length && scan.truncated && !scan.cancelled && !this.stopRequested; more++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      scan = await this.findOresAsync({
        radius, limit: Math.max(limit * 3, limit), only,
        budgetMs: Math.min(MINING_SCAN_BUDGET_MS, Math.max(1, remaining)), resumeScan: true
      });
      found = scan.candidates;
      if (!scan.truncated || scan.cancelled) break;
    }
    if (!only && found.length) {
      // `mine` with no target still honours the pickaxe requirement of the
      // hardest ore it can see, instead of touching each ore only to fail.
      const hardest = found.reduce((best, ore) => (requiredPickaxeTier(ore.name) > requiredPickaxeTier(best.name) ? ore : best), found[0]);
      toolCheck = await this.ensurePickaxeFor(hardest.name, { context: 'mineNearby' });
      if (!toolCheck.ok) {
        return {
          ok: false, mined: 0, skipped: 0, results: [], code: toolCheck.code || 'TOOL_REQUIRED',
          tool: toolCheck, error: toolCheck.error, elapsedMs: Date.now() - startedAt
        };
      }
      // The tool bootstrap can take seconds (smelting/crafting). Revalidate
      // the world rather than acting on a scan captured before it.
      scan = await this.findOresAsync({ radius, limit: Math.max(limit * 3, limit), only, budgetMs: Math.min(MINING_SCAN_BUDGET_MS, Math.max(1, deadline - Date.now())), resumeScan: true });
      found = scan.candidates;
    }
    // A target another bot already owns is not a target for this bot. This is
    // the fleet rule that stops four bots from mining one vein.
    const ores = found.filter((ore) => {
      if (!this.reservations) return true;
      const holder = this.reservations.holder(oreKey(ore));
      return !holder || holder.owner === this.bot.name;
    });
    const reserved = found.length - ores.length;
    const results = [];
    for (const ore of ores) {
      await new Promise((resolve) => setImmediate(resolve));
      if (this.stopRequested || Date.now() >= deadline) break;
      if (!this._targetStillValid(ore, scan.generation, scan.dimension)) {
        this.stats.staleTargets += 1;
        continue;
      }
      const result = await this.mineOre({ x: ore.x, y: ore.y, z: ore.z }, {
        collect: false, deadlineAt: deadline,
        generation: scan.generation, dimension: scan.dimension
      });
      results.push(result);
      if (result.code === 'ORE_RESERVED' || result.code === 'OUTSIDE_WORK_ZONE') continue;
      // A full inventory stops the sweep. Continuing would drop ore on the
      // ground and count resources the fleet does not have.
      if (result.code === 'INVENTORY_FULL') { this.stats.inventoryFullStops += 1; break; }
      if (result.code === 'CANCELLED' || result.code === 'NOT_READY') break;
      if (this.bot.health <= config.mining.retreatHealth) break;
    }
    const mined = results.filter((r) => r.ok).length;
    const depositNeeded = results.some((r) => r.code === 'INVENTORY_FULL');
    // One pickup sweep for the run instead of a pathfind/scan per ore.
    if (mined > 0 && typeof this.bot.collectDrops === 'function') {
      await this.bot.collectDrops(8).catch(() => null);
    }
    const elapsedMs = Date.now() - startedAt;
    // Real counts, not one per ore: lapis 4-9, redstone 4-5, copper 2-5, and
    // Fortune multiplies. Mineflayer's inventory delta is the authority.
    const breakdown = results.filter((row) => row.ok).reduce((out, row) => {
      const gained = row.gained && Object.keys(row.gained).length ? row.gained : { [row.drop]: 1 };
      for (const [name, count] of Object.entries(gained)) out[name] = (out[name] || 0) + Number(count);
      return out;
    }, {});
    if (mined > 0) {
      this.logger.info(`[${this.bot.name}] ore sweep: ${mined}/${ores.length} mined in ${elapsedMs}ms${Object.keys(breakdown).length ? ` (${Object.entries(breakdown).map(([drop, count]) => `${count}x ${drop}`).join(', ')})` : ''}${reserved ? `, ${reserved} reserved by teammates` : ''}`);
    }
    // A sweep that mined nothing must name its reason: an `ok: false` with no
    // error left the dashboard showing a bare failure.
    const missed = mined > 0 ? null
      : depositNeeded ? { code: 'INVENTORY_FULL', error: 'inventory is full; deposit before mining' }
        : scan.truncated ? { code: 'SCAN_TRUNCATED', error: 'ore scan budget expired before a target was found' }
          : { code: 'NO_ORES', error: `no ore was found within ${radius} blocks` };
    return {
      ok: mined > 0,
      mined,
      breakdown,
      skipped: results.filter((r) => !r.ok).length,
      reserved,
      code: missed ? missed.code : undefined,
      needsDeposit: depositNeeded,
      results,
      elapsedMs,
      zone: this.zone(),
      tool: toolCheck,
      scan: this.lastScan,
      scanTruncated: Boolean(scan.truncated),
      ...(missed ? { error: missed.error } : {})
    };
  }

  /** Ore search that can sink a safe shaft when no ore is reachable from the surface. */
  async mineOresDeep({ radius = 48, limit = 6, maxDepth = 8, minY = -59, only = null } = {}) {
    this._begin();
    const startedAt = Date.now();
    const deadline = this._workDeadline(startedAt);
    const generation = this.bot.connection && Number.isFinite(this.bot.connection.generation)
      ? this.bot.connection.generation
      : null;
    const dimension = this.bot.dimension ? String(this.bot.dimension) : null;
    if (this.home && !this._inZone(this.bot.position)) {
      const target = clampToWorkZone(this.bot.position, this.home, { margin: config.workZone ? config.workZone.margin : 0 });
      const move = await this.bot.goTo(target, { range: 3, timeoutMs: 15000, priority: 'operator', owner: 'work-zone-return' });
      if (move && move.ok === false) {
        return { ok: false, mined: 0, skipped: 0, results: [], code: 'OUTSIDE_WORK_ZONE', zone: this.zone(), error: `outside the work zone and could not return: ${move.error}` };
      }
    }
    const shallow = await this.mineNearby({ radius, limit, only, deadlineAt: deadline });
    if (shallow.mined > 0 || this.stopRequested) return { ...shallow, elapsedMs: Date.now() - startedAt };
    const results = [];
    let mined = 0;
    const shaftOrigin = { ...this.bot.position };
    const shaftDir = this._shaftDirection();
    for (let depth = 0; depth < maxDepth && mined < limit && !this.stopRequested && Date.now() < deadline; depth++) {
      if (!this._stillCurrent(generation, dimension)) {
        results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed during the deep run' });
        break;
      }
      const below = this._stairTarget(shaftOrigin, depth, shaftDir);
      // Never dig past the task's depth band or the world floor: an unbounded
      // shaft used to walk bots thousands of blocks down and stall the quota.
      if (below.y < minY) {
        results.push({ ok: false, error: `minimum mining depth ${minY} reached`, depthReached: below.y });
        break;
      }
      if (!this._inZone(below)) {
        results.push({ ok: false, code: 'OUTSIDE_WORK_ZONE', error: `shaft would leave the work zone at ${below.x},${below.z}`, zone: this.zone() });
        break;
      }
      const block = this.bot.getBlock(below);
      const head = this.bot.getBlock({ x: below.x, y: below.y + 1, z: below.z });
        if ((!block || block.name === 'air') && (!head || head.name === 'air')) {
          const move = await this.bot.goTo(below, { range: 0, timeoutMs: Math.max(800, Math.min(12000, deadline - Date.now())), ...APPROACH_DIG });
          if (!move || move.ok === false) break;
          if (!this._stillCurrent(generation, dimension)) {
            results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed while entering the shaft' });
            break;
          }
          continue;
        }
        const wanted = block && (!only || block.name === only || block.name === `deepslate_${only}`
          || (only.startsWith('deepslate_') && block.name === only.slice('deepslate_'.length)));
        const stair = await this._digStairStep({ origin: shaftOrigin, direction: shaftDir, step: depth, deadline, generation, dimension });
      if (!stair.ok) {
        results.push(stair);
        break;
      }
      if (ORE_TIERS[stair.block] && wanted) {
        results.push({ ok: true, block: stair.block, ore: stair.block, position: below, stair: true, climbable: true });
        this.mined[stair.block] = (this.mined[stair.block] || 0) + 1;
        mined++;
      } else {
        results.push({ ok: true, block: stair.block, shaft: true, climbable: true });
      }
      const move = await this.bot.goTo(below, { range: 0, timeoutMs: Math.max(800, Math.min(12000, deadline - Date.now())), ...APPROACH_DIG });
      if (!move || move.ok === false) break;
      if (!this._stillCurrent(generation, dimension)) {
        results.push({ ok: false, code: 'STALE_TARGET', error: 'world or connection changed while descending the shaft' });
        break;
      }
    }
    // A vertical shaft only samples one column. When that column is exhausted
    // (the common 12/32 stall), expose fresh faces with a short horizontal
    // branch before the next tick rescans.
    if (mined === 0 && !this.stopRequested) {
      const axis = (this.stats.tunnels % 2 === 0) ? 'x' : 'z';
      const branch = await this.branchMine({ length: 6, axis, direction: 1, only, deadlineAt: deadline });
      results.push(branch);
      mined += branch.ores || 0;
    }
    const elapsedMs = Date.now() - startedAt;
    if (mined > 0) this.logger.info(`[${this.bot.name}] deep ore run: ${mined} ore(s) in ${elapsedMs}ms`);
    return {
      ok: mined > 0, mined, skipped: results.filter((r) => !r.ok).length, results,
      elapsedMs, zone: this.zone()
    };
  }

  /** A 1x2 branch tunnel with torches, stopping at hazards. */
  async branchMine({ length = 16, axis = 'x', direction = 1, torchEvery = config.mining.torchInterval, only = null, deadlineAt = 0 } = {}) {
    this._begin();
    const start = { ...this.bot.position };
    const generation = this.bot.connection && Number.isFinite(this.bot.connection.generation)
      ? this.bot.connection.generation
      : null;
    const dimension = this.bot.dimension ? String(this.bot.dimension) : null;
    let mined = 0;
    let ores = 0;
    let placed = 0;
    let stopped = null;
    const remaining = (fallback) => deadlineAt ? Math.max(600, Math.min(fallback, deadlineAt - Date.now())) : fallback;
    for (let step = 1; step <= length && !this.stopRequested; step++) {
      if (deadlineAt && Date.now() >= deadlineAt) {
        stopped = { code: 'TIME_BUDGET', reason: 'branch mining time budget exhausted', position: { ...start } };
        break;
      }
      if (!this._stillCurrent(generation, dimension)) {
        stopped = { code: 'STALE_TARGET', reason: 'world or connection changed during the branch', position: { ...start } };
        break;
      }
      const feet = { x: Math.floor(start.x) + (axis === 'x' ? step * direction : 0), y: Math.floor(start.y), z: Math.floor(start.z) + (axis === 'z' ? step * direction : 0) };
      const head = { ...feet, y: feet.y + 1 };
      if (!this._inZone(feet)) {
        stopped = { code: 'OUTSIDE_WORK_ZONE', reason: 'branch would leave the work zone', position: feet, zone: this.zone() };
        break;
      }
      for (const pos of [feet, head]) {
        const block = this.bot.getBlock(pos);
        if (!block || block.name === 'air') continue;
        if (HAZARDS.has(block.name)) { stopped = { reason: `hazard ${block.name}`, position: pos }; break; }
        const safety = await this.checkSafetyAsync(pos, { ignoreFloor: true });
        if (!safety.safe) { stopped = { reason: 'unsafe', position: pos, hazards: safety.hazards }; break; }
        if (!this._stillCurrent(generation, dimension)) {
          stopped = { code: 'STALE_TARGET', reason: 'world or connection changed while checking branch hazards', position: pos };
          break;
        }
        const wanted = !only || block.name === only || block.name === `deepslate_${only}`
          || (only.startsWith('deepslate_') && block.name === only.slice('deepslate_'.length));
        if (ORE_TIERS[block.name] && wanted) {
          const oreResult = await this.mineOre(pos, { deadlineAt, generation, dimension });
          if (oreResult.ok) { mined++; ores++; }
          continue;
        }
        // Reach is 4.4 blocks. A branch cell under a one-block surface overhang
        // has no standable approach at its own level, so walking to a resolved
        // stance there fails before the head block is removed. If the bot can
        // already reach the cell from the tunnel, dig it from here; only travel
        // when it is genuinely far away.
        if (distance(this.bot.position, pos) > 4.4) {
          const move = await this.bot.goTo(pos, { range: 2, timeoutMs: remaining(12000), ...APPROACH_DIG });
          if (move && move.ok === false) { stopped = { reason: move.error, position: pos }; break; }
          if (!this._stillCurrent(generation, dimension)) {
            stopped = { code: 'STALE_TARGET', reason: 'world or connection changed while moving in the branch', position: pos };
            break;
          }
        }
        const current = this.bot.getBlock(pos);
        if (!current || current.name !== block.name) {
          stopped = { code: 'STALE_TARGET', reason: 'branch block changed before the dig', position: pos };
          break;
        }
        const dig = await this._digVerified(pos, block.name, remaining(20000));
        if (dig.ok) { mined++; this.stats.blocksDug++; }
        else { stopped = { reason: dig.error, code: dig.code, position: pos }; break; }
      }
      if (stopped) break;
      if (step % torchEvery === 0 && this.bot.countItem('torch')) {
        const torchPos = { x: feet.x, y: feet.y + 1, z: feet.z };
        const torchBlock = this.bot.getBlock(torchPos);
        if (torchBlock && torchBlock.name === 'air') {
          const placedTorch = await this.bot.placeBlock(torchPos, 'torch');
          if (placedTorch.ok) { placed++; this.stats.torchesPlaced++; }
        }
      }
    }
    this.stats.tunnels++;
    return { ok: mined > 0, mined, ores, torches: placed, stopped, start, length, axis, direction };
  }

  caveScan({ radius = 24 } = {}) {
    const caves = [];
    const y0 = Math.max(-60, Math.floor(this.bot.position.y) - 20);
    for (let y = y0; y < y0 + 40; y += 4) {
      for (let z = -radius; z <= radius; z += 4) {
        for (let x = -radius; x <= radius; x += 4) {
          const pos = { x: Math.floor(this.bot.position.x) + x, y, z: Math.floor(this.bot.position.z) + z };
          if (pos.y > this.bot.surfaceAt(pos.x, pos.z) - 4) continue;
          const block = this.bot.getBlock(pos);
          if (!block || block.name !== 'air') continue;
          const above = this.bot.getBlock({ x: pos.x, y: pos.y + 1, z: pos.z });
          if (!above || above.name === 'air') {
            caves.push({ ...pos, depth: Math.round(this.bot.surfaceAt(pos.x, pos.z) - pos.y), hazard: this._caveHazard(pos) });
          }
        }
      }
    }
    this._recordCaves(caves);
    return caves.slice(0, 100);
  }

  /**
   * Command-facing cave scan. The synchronous loop above remains for callers
   * that already own the tick; the command handler uses this version so a cold
   * 24-block cave scan cannot freeze five clients while it samples ~1,800
   * positions. Scan order and the returned array are unchanged.
   */
  async caveScanAsync({ radius = 24, budgetMs = MINING_SCAN_BUDGET_MS, sliceMs = MINING_SCAN_SLICE_MS, honourStop = true } = {}) {
    const caves = [];
    if (!this.bot || !this.bot.position) return caves;
    const radiusLimit = Math.max(1, Math.min(48, Number(radius) || 24));
    const y0 = Math.max(-60, Math.floor(this.bot.position.y) - 20);
    const startedAt = Date.now();
    const generation = this.bot.connection && Number.isFinite(this.bot.connection.generation)
      ? this.bot.connection.generation
      : null;
    const dimension = this.bot.dimension ? String(this.bot.dimension) : null;
    let sliceStarted = Date.now();
    let slices = 0;
    let yields = 0;
    let visited = 0;
    let maxSliceMs = 0;
    const finish = (reason = null) => this._finishCaveScan(caves, {
      slices, yields, visited,
      maxSliceMs: Math.max(maxSliceMs, Date.now() - sliceStarted),
      startedAt, budgetMs, sliceMs,
      truncated: reason !== null, reason, generation, dimension
    });
    const pause = async () => {
      slices += 1;
      maxSliceMs = Math.max(maxSliceMs, Date.now() - sliceStarted);
      yields += 1;
      await yieldToEventLoop();
      sliceStarted = Date.now();
    };
    for (let y = y0; y < y0 + 40; y += 4) {
      for (let z = -radiusLimit; z <= radiusLimit; z += 4) {
        for (let x = -radiusLimit; x <= radiusLimit; x += 4) {
          if (honourStop && this.stopRequested) return finish('cancelled');
          if (!this._stillCurrent(generation, dimension, honourStop)) return finish('world-changed');
          if (budgetMs > 0 && Date.now() - startedAt >= budgetMs) return finish('budget');
          if (Date.now() - sliceStarted >= sliceMs) await pause();
          const pos = { x: Math.floor(this.bot.position.x) + x, y, z: Math.floor(this.bot.position.z) + z };
          visited += 1;
          if (pos.y > this.bot.surfaceAt(pos.x, pos.z) - 4) continue;
          const block = this.bot.getBlock(pos);
          visited += 1;
          if (!block || block.name !== 'air') continue;
          const above = this.bot.getBlock({ x: pos.x, y: pos.y + 1, z: pos.z });
          visited += 1;
          if (!above || above.name === 'air') {
            caves.push({ ...pos, depth: Math.round(this.bot.surfaceAt(pos.x, pos.z) - pos.y), hazard: this._caveHazard(pos) });
          }
        }
      }
    }
    return finish();
  }

  _finishCaveScan(caves, {
    slices = 0, yields = 0, visited = 0, maxSliceMs = 0, startedAt = Date.now(),
    budgetMs = MINING_SCAN_BUDGET_MS, sliceMs = MINING_SCAN_SLICE_MS,
    truncated = false, reason = null, generation = null, dimension = null
  } = {}) {
    const cancelled = Boolean(reason && reason !== 'budget');
    this.lastScan = {
      at: Date.now(), state: truncated ? (cancelled ? 'cancelled' : 'truncated') : 'completed',
      error: reason, found: caves.length, visited,
      slices, yields, maxSliceMs, durationMs: Date.now() - startedAt,
      budgetMs, sliceMs,
      truncated, cancelled, generation, dimension, kind: 'caves'
    };
    // A scan that crossed a reconnect/dimension change cannot attribute its
    // partial caves to the current world. A budget/stop truncation can.
    if (reason !== 'world-changed') this._recordCaves(caves);
    return caves.slice(0, 100);
  }

  _recordCaves(caves) {
    if (this.memory && caves.length) {
      for (const cave of caves.slice(0, 10)) {
        this.memory.observe({ type: 'CAVE', position: { x: cave.x, y: cave.y, z: cave.z }, reportedBy: this.bot.name, confidence: 0.6, data: { depth: cave.depth, hazard: cave.hazard } });
      }
    }
  }

  _caveHazard(pos) {
    const hazards = [];
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]]) {
      const block = this.bot.getBlock({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz });
      if (block && (block.name === 'lava' || block.name === 'flowing_lava')) hazards.push('lava');
      if (block && (block.name === 'water' || block.name === 'flowing_water')) hazards.push('water');
    }
    return hazards.length ? [...new Set(hazards)] : ['none'];
  }
}

module.exports = {
  MiningController, ORE_NAMES, ORE_TIERS, ORE_DROPS,
  ExposedScanSession, findExposed, findExposedAsync,
  MINING_SCAN_SLICE_MS, MINING_SCAN_BUDGET_MS, MAX_SCAN_READS_PER_SLICE
};
