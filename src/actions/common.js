'use strict';

const { config } = require('../config');
const { distance } = require('../util/vec');
const { BED_NAMES, FOODS, bestFood } = require('../world/items');

const NIGHT_START = config.survival.sleepStart;
const NIGHT_END = config.survival.sleepEnd;

function isNight(timeOfDay) { return timeOfDay >= NIGHT_START && timeOfDay <= NIGHT_END; }

function timeOfDay(bot) {
  if (!bot) return 0;
  if (bot.time && Number.isFinite(bot.time.timeOfDay)) return bot.time.timeOfDay;
  if (bot.world && Number.isFinite(bot.world.time)) return bot.world.time;
  return 0;
}

const SURFACE_BLOCKS = /(_log|_leaves|_sapling|_propagule|wheat|carrots|potatoes|beetroots|melon|pumpkin|torchflower|pitcher|farmland|chest|barrel|_bed|oak_door|torch)$/;

/**
 * A dashboard status panel must never own the event loop. The live log showed
 * single snapshots blocking for 8-38 s because every bot rescanned the
 * world for beds, crops, water and ores inside the same synchronous snapshot.
 * Status scans now share one small time budget per controller, so a broken or
 * enormous world can only delay a tick by a few milliseconds.
 */
const STATUS_SCAN_BUDGET_MS = 2;
// A task scan may look at a larger volume than a status scan, but it still must
// yield the event loop. Near-first ordering plus this budget keeps a mine/chop
// tick from blocking keep-alive while preserving the nearest useful targets.
const ACTION_SCAN_BUDGET_MS = 6;
const STATUS_TTL_BASE_MS = 15000;
const STATUS_TTL_STEP_MS = 1100;
const STATUS_TTL_SLOTS = 11;

/**
 * Deterministic per-bot offset for status caches. The previous jitter used the
 * first character of the bot name; every roster name starts with `0` or `1`,
 * so every cache expired in the same snapshot. Hash the whole name instead.
 */
function statusJitter(name, offset = 0) {
  const text = String(name || '');
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return ((hash + offset) % STATUS_TTL_SLOTS) * STATUS_TTL_STEP_MS;
}

/** TTL for a status cache, staggered across the roster and controller. */
function statusTtl(name, offset = 0, base = STATUS_TTL_BASE_MS) {
  return base + statusJitter(name, offset);
}

// Bounded scans visit the eight neighbours of the bot before any farther cell,
// then retain the original axis walk (x nearest-first at z=0, then z=±1, ...).
// A pure radial sort looked ideal but spent the whole small budget filling the
// 2-D disc before reaching a sparse tree 49 blocks down the x axis, so
// woodcutting could no longer find the tree it used to see. The near ring is
// both the guarantee and the only ordering change.
const offsetCache = new Map();
function scanOffsets(radius) {
  if (offsetCache.has(radius)) return offsetCache.get(radius);
  // Status-scale scans can afford the full 3x3 ring. A large task scan keeps
  // only the closest row: forcing a fresh z column in a cold simulator chunk
  // cost more than the whole 6 ms task budget and hid the tree it used to find.
  const nearCells = radius <= 24
    ? [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
    : [[0, 0], [1, 0], [-1, 0]];
  const near = nearCells.filter(([dx, dz]) => Math.abs(dx) <= radius && Math.abs(dz) <= radius);
  const axis = [];
  for (let d = 0; d <= radius; d++) {
    axis.push(d);
    if (d > 0) axis.push(-d);
  }
  const seen = new Set(near.map(([dx, dz]) => `${dx},${dz}`));
  const rest = [];
  for (const dz of axis) {
    for (const dx of axis) {
      if (seen.has(`${dx},${dz}`)) continue;
      rest.push([dx, dz]);
    }
  }
  const offsets = [...near, ...rest];
  offsetCache.set(radius, offsets);
  if (offsetCache.size > 8) offsetCache.delete(offsetCache.keys().next().value);
  return offsets;
}

/** Find blocks by name through the world when supported, else bounded scan. */
function findBlocks(bot, names, { near = null, radius = 24, limit = 50, yFrom = null, yTo = null, budgetMs = 0, diagnostics = null } = {}) {
  const scanStartedAt = Date.now();
  const note = (key, value) => { if (diagnostics && typeof diagnostics === 'object') diagnostics[key] = value; };
  // Before the first spawn the live adapter has no world object yet; scanning
  // would call bot.blockAt() and crash the status snapshot.
  if (!bot || bot.ready === false || !bot.position) { note('reason', 'not-ready'); note('found', 0); return []; }
  // A missing/non-finite centre or an unbounded radius used to turn this scan
  // into a multi-billion-iteration synchronous loop.
  const origin = near || bot.position;
  if (!origin || ![origin.x, origin.y, origin.z].every((value) => Number.isFinite(Number(value)))) {
    note('reason', 'invalid-centre'); note('found', 0); return [];
  }
  near = { x: Number(origin.x), y: Number(origin.y), z: Number(origin.z) };
  radius = Math.max(0, Math.min(128, Math.floor(Number(radius) || 24)));
  limit = Math.max(1, Math.min(2000, Math.floor(Number(limit) || 50)));
  const wanted = new Set(Array.isArray(names) ? names : [names]);
  // An empty wanted list would make every block match the surface test below
  // and scan the whole cube for nothing.
  if (!wanted.size) { note('reason', 'no-names'); note('found', 0); return []; }
  note('reason', null);
  note('radius', radius);
  if (budgetMs > 0 && radius > 24) note('indexedSkipped', 'large-budgeted-query');
  note('limit', limit);
  note('budgetMs', budgetMs);
  const out = [];
  const world = bot.world;
  // Surface decoration never lives far from the surface; constraining the
  // vertical window keeps repeated scans of large volumes affordable.
  if (yFrom === null && yTo === null && [...wanted].every((name) => SURFACE_BLOCKS.test(name))) {
    yFrom = Math.max(-64, Math.floor(near.y) - 12);
    yTo = Math.min(200, Math.floor(near.y) + 12);
  }
  const minY = yFrom !== null ? yFrom : Math.max(-64, Math.floor(near.y) - radius);
  const maxY = yTo !== null ? yTo : Math.min(200, Math.floor(near.y) + radius);
  const withinY = (y) => y >= minY && y <= maxY;

  // Mineflayer's indexed search lives on the world view. It skips sections
  // whose palette cannot contain a target and is much cheaper than constructing
  // one block object per position. However, the index call itself is one
  // synchronous function: a clock check in this caller cannot interrupt it
  // halfway. Small indexed queries (status-scale) keep the palette skip; large
  // budgeted queries use the interruptible fallback and report
  // `indexedSkipped` in diagnostics instead of pretending the index is bounded.
  // An adapter that cannot answer through its index returns null and falls
  // through.
  const indexed = world && typeof world.findBlocks === 'function'
    && (!budgetMs || radius <= 24);
  if (indexed) {
    let found = null;
    try {
      found = world.findBlocks([...wanted], near, radius, Math.max(limit, 1), yFrom, yTo);
    } catch (_) {
      found = null;
    }
    if (Array.isArray(found)) {
      const result = found
        .filter((block) => block && wanted.has(block.name) && withinY(block.y))
        .slice(0, limit);
      note('method', 'indexed');
      note('found', result.length);
      note('truncated', false);
      note('durationMs', Date.now() - scanStartedAt);
      return result;
    }
    note('indexedError', true);
  }

  const nameAt = world && typeof world.blockNameAt === 'function'
    ? (x, y, z) => world.blockNameAt(x, y, z)
    : null;
  // Walk y outward from the bot instead of bottom-up. A time-bounded status
  // scan must spend its budget on the blocks the panel actually describes;
  // bottom-up filled the limit with buried layers far below the player.
  const yStart = Math.max(minY, Math.min(maxY, Math.floor(near.y)));
  const ys = [];
  for (let d = 0; yStart - d >= minY || yStart + d <= maxY; d++) {
    if (yStart - d >= minY) ys.push(yStart - d);
    if (d > 0 && yStart + d <= maxY) ys.push(yStart + d);
  }
  const offsets = scanOffsets(radius);
  // Start the budget after building the (cached) scan order. Building 16k
  // offsets inside the timing window made a cold 6 ms tree scan expire before
  // its fourth lookup.
  const startedAt = budgetMs > 0 ? Date.now() : 0;
  const expired = budgetMs > 0 ? () => Date.now() - startedAt >= budgetMs : () => false;
  // The nearest cells of the bot's own Y plane are always visited before the
  // clock is allowed to cut the scan. Otherwise a 2 ms status budget could
  // expire during the very first world read and return nothing even though an
  // oak log stands one block away. This adds at most eight extra reads to a
  // status scan; the budget still applies to the rest of the volume.
  const guaranteedNearLookups = Math.min(radius <= 24 ? 9 : 3, offsets.length);
  let visited = 0;
  for (const y of ys) {
    for (const [dx, dz] of offsets) {
      const x = Math.floor(near.x) + dx;
      const z = Math.floor(near.z) + dz;
      // Check before every position after the guaranteed near ring. A single
      // world lookup can be expensive on a lazy/cold world (the simulator
      // generates a column on first touch), so batching 8/32 lookups between
      // checks overshot the budget by hundreds of milliseconds.
      if (budgetMs > 0 && visited >= guaranteedNearLookups && expired()) {
        note('method', 'fallback'); note('visited', visited); note('found', out.length);
        note('truncated', true); note('reason', 'budget'); note('durationMs', Date.now() - scanStartedAt);
        return out;
      }
      visited += 1;
      const name = nameAt ? nameAt(x, y, z) : null;
      if (name !== null) {
        if (name && wanted.has(name)) {
          out.push({ x, y, z, name });
          if (out.length >= limit) {
            note('method', 'fallback'); note('visited', visited); note('found', out.length);
            note('truncated', true); note('reason', 'limit'); note('durationMs', Date.now() - scanStartedAt);
            return out;
          }
        }
        continue;
      }
      const block = bot.getBlock({ x, y, z });
      if (block && wanted.has(block.name)) {
        out.push({ x, y, z, name: block.name });
        if (out.length >= limit) {
          note('method', 'fallback'); note('visited', visited); note('found', out.length);
          note('truncated', true); note('reason', 'limit'); note('durationMs', Date.now() - scanStartedAt);
          return out;
        }
      }
    }
  }
  note('method', 'fallback'); note('visited', visited); note('found', out.length);
  note('truncated', false); note('durationMs', Date.now() - scanStartedAt);
  return out;
}

function nearestBlock(bot, names, options = {}) {
  const found = findBlocks(bot, names, { ...options, limit: 200 });
  let best = null;
  let bestDistance = Infinity;
  for (const block of found) {
    const d = distance(bot.position, block);
    if (d < bestDistance) { best = block; bestDistance = d; }
  }
  return best;
}

function foodItems(bot) {
  const items = [];
  for (const [name, count] of Object.entries(bot.inventory || {})) {
    if (count > 0 && FOODS[name]) items.push({ name, count, ...FOODS[name] });
  }
  return items.sort((a, b) => (b.saturation + b.hunger) - (a.saturation + a.hunger));
}

function needsFood(bot, thresholds = config.survival) {
  if (bot.food <= thresholds.lowFood) return 'critical';
  if (bot.food <= thresholds.eatAtFood) return 'hungry';
  // Natural regeneration needs food >= 18, not 20. Requiring 20 made a bot at
  // 19 trigger 'healing' on every safety pass and eat one bite after another.
  if (bot.health <= thresholds.eatAtHealth && bot.food < 18) return 'healing';
  return null;
}

function hasFood(bot) { return foodItems(bot).length > 0; }

function teamNames(team) {
  return new Set((team && team.names) || config.team.names);
}

/**
 * Is this entity one of ours?
 *
 * `username` is checked first: for a player entity `type` is the literal
 * string 'player', so a type-first comparison can only ever match a bot that
 * is *called* "player". Name/type stay as fallbacks for mock adapters and for
 * mob-shaped entities.
 */
function isTeammate(entity, team) {
  if (!entity) return false;
  const names = teamNames(team);
  if (entity.username && names.has(entity.username)) return true;
  if (entity.name && names.has(entity.name)) return true;
  if (entity.type && entity.type !== 'player' && names.has(entity.type)) return true;
  return false;
}

function isHostile(entity) {
  if (!entity) return false;
  if (entity.hostile === true) return true;
  if (entity.kind && /hostile/i.test(entity.kind)) return true;
  return false;
}

function describeFood(bot) {
  const items = foodItems(bot);
  return { items: items.slice(0, 8), best: bestFood(bot.inventory) };
}

/** Step away from a point along the dominant axis; deterministic and safe. */
async function moveAway(bot, from, blocks = 8, { vertical = false, priority = 'recovery', owner = 'retreat', timeoutMs = 8000 } = {}) {
  const dx = bot.position.x - from.x;
  const dz = bot.position.z - from.z;
  const length = Math.hypot(dx, dz) || 1;
  const target = {
    x: Math.round(bot.position.x + (dx / length) * blocks),
    y: Math.round(bot.position.y + (vertical ? blocks : 0)),
    z: Math.round(bot.position.z + (dz / length) * blocks)
  };
  return bot.goTo(target, { range: 2, priority, owner, timeoutMs });
}

function isBed(name) { return BED_NAMES.has(name); }

module.exports = {
  NIGHT_START, NIGHT_END, isNight, timeOfDay, findBlocks, nearestBlock,
  foodItems, needsFood, hasFood, teamNames, isTeammate, isHostile, describeFood,
  moveAway, isBed, statusJitter, statusTtl, STATUS_SCAN_BUDGET_MS, ACTION_SCAN_BUDGET_MS
};
