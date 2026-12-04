'use strict';

/**
 * Bounded, real-data world snapshot for the Live World viewer.
 *
 * The backend is the source of truth. It never invents a surface for an
 * unloaded chunk, never falls back from a requested offline bot to another
 * bot, and separates terrain caching from fresh entity/fleet telemetry.
 *
 * Two observations are available:
 *   surface - one exposed block per X/Z column (cheap, default);
 *   voxel   - exposed faces in a bounded 3D window (caves, overhangs, tunnels).
 *
 * Both modes scan only through adapter reads. Every loop yields to the Node.js
 * event loop so Mineflayer packets and movement keep running.
 */

const { normalizeBlockName, colorFor, isKnownColor } = require('./blockPalette');

const CACHE_MS = 1200;
const CACHE_ENTRIES = 24;
const MIN_RADIUS = 4;
const MAX_RADIUS = 32;
const DEFAULT_RADIUS = 20;
const MAX_HEIGHT = 64;
const DEFAULT_HEIGHT = 32;
const VOXEL_MAX_RADIUS = 20;
const VOXEL_MAX_HEIGHT = 32;
const MAX_ENTITIES = 120;
const MAX_BLOCKS = 18000;
// The largest legal surface window is (2*32+1)^2 * 64 = 270,400 block
// reads. 300,000 therefore covers every accepted request, while still
// stopping a pathological adapter that never returns a block. This replaces
// the old arbitrary 65,536 cap without opening an unbounded scan.
const MAX_BLOCK_LOOKUPS = 300000;
const MAX_CONCURRENT_SCANS = 3;
const YIELD_EVERY_COLUMNS = 128;
const YIELD_EVERY_CELLS = 2048;

const cache = new WeakMap();
const inFlight = new WeakMap();
const activeScans = new WeakMap();
function scanCountFor(services) { return activeScans.get(services) || 0; }

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const HOSTILE_TYPES = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'creeper', 'spider', 'cave_spider',
  'witch', 'slime', 'magma_cube', 'phantom', 'pillager', 'vindicator', 'evoker', 'vex', 'ravager',
  'silverfish', 'endermite', 'guardian', 'elder_guardian', 'breeze', 'warden', 'zombie_villager',
  'blaze', 'ghast', 'piglin', 'piglin_brute', 'hoglin', 'zoglin', 'wither_skeleton', 'wither',
  'enderman', 'shulker', 'creaking'
]);
const PASSIVE_TYPES = new Set([
  'cow', 'mooshroom', 'pig', 'sheep', 'chicken', 'rabbit', 'horse', 'donkey', 'mule', 'llama',
  'wolf', 'cat', 'ocelot', 'parrot', 'fox', 'bee', 'turtle', 'axolotl', 'frog', 'goat', 'panda',
  'polar_bear', 'villager', 'wandering_trader', 'iron_golem', 'snow_golem', 'allay', 'bat',
  'cod', 'salmon', 'tropical_fish', 'pufferfish', 'squid', 'glow_squid', 'dolphin', 'strider',
  'camel', 'sniffer', 'armadillo', 'tadpole'
]);
const DIMENSION_BOUNDS = Object.freeze({
  overworld: { minY: -64, maxY: 319 },
  nether: { minY: 0, maxY: 127 },
  end: { minY: 0, maxY: 255 }
});

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isAirName(name) {
  return Boolean(name) && AIR_NAMES.has(String(name).toLowerCase());
}

function isFluidName(name) {
  return /water|lava/.test(String(name || ''));
}

function paletteKey(palette, name) {
  if (!palette.has(name)) {
    palette.set(name, { name, color: colorFor(name), known: isKnownColor(name), index: palette.size });
  }
  return palette.get(name).index;
}

function botColor(name) {
  let hash = 0;
  for (let i = 0; i < String(name).length; i++) hash = (Math.imul(hash, 31) + String(name).charCodeAt(i)) | 0;
  const palette = [0x4fc3f7, 0xffb74d, 0x81c784, 0xe57373, 0xba68c8, 0x4dd0e1, 0xffd54f, 0xaed581];
  return palette[Math.abs(hash) % palette.length];
}

function fnv(parts) {
  let hash = 2166136261;
  for (const part of parts) {
    const value = String(part === undefined || part === null ? '' : part);
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    hash = Math.imul(hash ^ 31, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function botList(services) {
  return services && services.bots instanceof Map ? [...services.bots.values()] : [];
}

function normalizeDimension(value) {
  const raw = String(value || 'overworld').replace(/^minecraft:/, '').toLowerCase();
  if (raw === 'the_nether') return 'nether';
  if (raw === 'the_end') return 'end';
  if (raw === 'nether' || raw === 'end' || raw === 'overworld') return raw;
  return raw || 'overworld';
}

function dimensionInfo(bot) {
  const dimension = normalizeDimension(bot && bot.dimension);
  const game = (bot && (bot.game || (bot.bot && bot.bot.game))) || null;
  const fallback = DIMENSION_BOUNDS[dimension] || DIMENSION_BOUNDS.overworld;
  let minY = finiteNumber(game && game.minY);
  let maxY = finiteNumber(game && game.maxY);
  if (minY === null || maxY === null) {
    const height = finiteNumber(game && game.height);
    if (minY !== null && height !== null) maxY = minY + height - 1;
  }
  return {
    dimension,
    minY: minY === null ? fallback.minY : Math.floor(minY),
    maxY: maxY === null ? fallback.maxY : Math.floor(maxY),
    source: (finiteNumber(game && game.minY) !== null) ? 'mineflayer-game' : 'dimension-default'
  };
}

function botAvailabilityError(bot) {
  if (!bot) return { code: 'BOT_NOT_FOUND', error: 'the selected bot does not exist' };
  if (bot.connected === false || bot.spawned === false) {
    return { code: 'BOT_OFFLINE', error: 'the selected bot is not connected and spawned' };
  }
  if (bot.ready === false) {
    return { code: 'BOT_NOT_READY', error: 'the selected bot is connected but not ready for world inspection' };
  }
  const pos = bot.position;
  if (!pos || ![pos.x, pos.y, pos.z].every((value) => finiteNumber(value) !== null)) {
    return { code: 'NO_POSITION', error: 'the selected bot has no known position yet' };
  }
  return null;
}

function resolveCenter(query, bot) {
  const x = finiteNumber(query.x);
  const y = finiteNumber(query.y);
  const z = finiteNumber(query.z);
  if (x !== null && y !== null && z !== null
    && Math.abs(x) <= 32_000_000 && Math.abs(z) <= 32_000_000 && y >= -2048 && y <= 4096) {
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), source: 'explicit' };
  }
  return {
    x: Math.floor(Number(bot.position.x)),
    y: Math.floor(Number(bot.position.y)),
    z: Math.floor(Number(bot.position.z)),
    source: bot.name
  };
}

function chunkKey(x, z) {
  return `${Math.floor(Number(x) / 16)},${Math.floor(Number(z) / 16)}`;
}

function readChunkState(bot, x, z, cacheMap) {
  const key = chunkKey(x, z);
  if (cacheMap.has(key)) return cacheMap.get(key);
  let state = null;
  try {
    if (typeof bot.chunkStateAt === 'function') state = bot.chunkStateAt(x, z);
    else if (bot.world && typeof bot.world.chunkStateAt === 'function') state = bot.world.chunkStateAt(x, z);
    else if (bot.world && typeof bot.world.getColumn === 'function') {
      const column = bot.world.getColumn(Math.floor(x / 16), Math.floor(z / 16));
      state = { x: Math.floor(x / 16), z: Math.floor(z / 16), loaded: Boolean(column), source: column ? 'column' : 'unobserved' };
    }
  } catch (_) { state = null; }
  if (!state || typeof state !== 'object') state = { loaded: true, source: 'assumed' };
  const normalized = {
    x: finiteNumber(state.x) === null ? Math.floor(x / 16) : Math.floor(state.x),
    z: finiteNumber(state.z) === null ? Math.floor(z / 16) : Math.floor(state.z),
    loaded: state.loaded === true,
    source: String(state.source || 'adapter'),
    dimension: normalizeDimension(state.dimension || bot.dimension),
    observedAt: finiteNumber(state.observedAt)
  };
  cacheMap.set(key, normalized);
  return normalized;
}

function readBlockName(bot, x, y, z) {
  try {
    if (bot.world && typeof bot.world.blockNameAt === 'function') {
      return normalizeBlockName(bot.world.blockNameAt(x, y, z));
    }
    if (bot.world && typeof bot.world.getBlock === 'function') {
      const block = bot.world.getBlock({ x, y, z });
      return normalizeBlockName(block && block.name);
    }
    if (typeof bot.getBlock === 'function') {
      const block = bot.getBlock({ x, y, z });
      return normalizeBlockName(block && block.name);
    }
  } catch (_) { return null; }
  return null;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

function cancelled(signal) {
  return Boolean(signal && signal.aborted);
}

function abortError() {
  return Object.assign(new Error('world request cancelled'), { code: 'ABORTED' });
}

/**
 * Wait for one shared scan on behalf of one HTTP request. A scan is shared by
 * coalesced requests, so an individual request abort must only detach that
 * request. The scan itself is aborted once the last interested request has
 * gone away. The scan's own controller is deliberately not the caller's
 * AbortSignal: otherwise the first tab closing would cancel the snapshot for
 * every other operator waiting on the same key.
 */
async function awaitSharedScan(scan, signal) {
  if (signal && signal.aborted) {
    if (scan.waiters === 0 && !scan.settled) scan.controller.abort();
    throw abortError();
  }
  scan.waiters += 1;
  let onAbort = null;
  const aborted = new Promise((_, reject) => {
    if (!signal) return;
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([scan.promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    scan.waiters = Math.max(0, scan.waiters - 1);
    if (scan.waiters === 0 && !scan.settled) scan.controller.abort();
  }
}

function makeChunkMeta(map, state, dimension) {
  const key = `${state.x},${state.z}`;
  if (!map.has(key)) {
    map.set(key, {
      x: state.x, z: state.z, loaded: state.loaded, source: state.source, dimension,
      columns: 0, surface: 0, air: 0, unknown: 0, unloaded: 0
    });
  }
  return map.get(key);
}

function surfaceColumn(bot, x, z, topY, bottomY, budget) {
  let unknown = false;
  let lookups = 0;
  for (let y = topY; y >= bottomY; y--) {
    if (budget.remaining <= 0) return { surface: null, unknown, lookups, exhausted: true };
    budget.remaining -= 1;
    lookups += 1;
    const name = readBlockName(bot, x, y, z);
    if (name === null) { unknown = true; continue; }
    if (isAirName(name)) continue;
    // A null above the first solid block is simply the unobserved top of the
    // scan window; only a column with no readable solid block is unknown.
    return { surface: { y, name, fluid: isFluidName(name) }, unknown: false, lookups, exhausted: false };
  }
  return { surface: null, unknown, lookups, exhausted: false };
}

async function scanSurface({ bot, center, radius, topY, bottomY, dimension, signal, startedAt }) {
  const columns = [];
  const palette = new Map();
  const chunkMap = new Map();
  const chunkCache = new Map();
  const budget = { remaining: MAX_BLOCK_LOOKUPS };
  let minHeight = Infinity;
  let blockLookups = 0;
  let columnsVisited = 0;
  let unloadedColumns = 0;
  let unknownColumns = 0;
  let airColumns = 0;
  let truncated = false;
  let yields = 0;
  const totalColumns = (radius * 2 + 1) ** 2;

  for (let x = center.x - radius; x <= center.x + radius; x++) {
    for (let z = center.z - radius; z <= center.z + radius; z++) {
      if (cancelled(signal)) throw Object.assign(new Error('world request cancelled'), { code: 'ABORTED' });
      const chunk = readChunkState(bot, x, z, chunkCache);
      const meta = makeChunkMeta(chunkMap, chunk, dimension);
      meta.columns += 1;
      if (!chunk.loaded) {
        meta.unloaded += 1;
        unloadedColumns += 1;
        columnsVisited += 1;
        continue;
      }
      const sampled = surfaceColumn(bot, x, z, topY, bottomY, budget);
      blockLookups += sampled.lookups;
      columnsVisited += 1;
      if (sampled.exhausted) { truncated = true; break; }
      if (sampled.unknown) { meta.unknown += 1; unknownColumns += 1; }
      if (sampled.surface) {
        const paletteIndex = paletteKey(palette, sampled.surface.name);
        columns.push([x - center.x, z - center.z, sampled.surface.y, colorFor(sampled.surface.name), paletteIndex]);
        meta.surface += 1;
        if (sampled.surface.y < minHeight) minHeight = sampled.surface.y;
      } else if (!sampled.unknown) {
        meta.air += 1;
        airColumns += 1;
      }
      if (columnsVisited % YIELD_EVERY_COLUMNS === 0) {
        await yieldToEventLoop();
        yields += 1;
      }
    }
    if (truncated) break;
  }
  if (truncated) {
    for (let x = center.x - radius; x <= center.x + radius; x++) {
      for (let z = center.z - radius; z <= center.z + radius; z++) {
        const chunk = readChunkState(bot, x, z, chunkCache);
        const meta = makeChunkMeta(chunkMap, chunk, dimension);
        if (meta.columns === 0) {
          meta.columns = 1;
          if (!chunk.loaded) meta.unloaded += 1;
          else meta.unknown += 1;
        }
      }
    }
  }

  const baseY = Number.isFinite(minHeight)
    ? Math.max(bottomY, Math.round(minHeight) - 4)
    : Math.max(bottomY, center.y - 8);
  const chunks = [...chunkMap.values()].map((chunk) => ({ ...chunk }));
  const loadedChunks = chunks.filter((chunk) => chunk.loaded).length;
  return {
    mode: 'surface', center, radius, height: topY - bottomY + 1,
    bounds: { minY: baseY, maxY: topY, minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius },
    scanBounds: { minY: bottomY, maxY: topY },
    baseY, columns, blocks: [], palette: [...palette.values()], chunks,
    coverage: {
      totalColumns, columnsVisited, surfaceColumns: columns.length, airColumns,
      unknownColumns, unloadedColumns, truncated, loadedChunks, totalChunks: chunks.length
    },
    scan: {
      mode: 'surface', blockLookups, maxBlockLookups: MAX_BLOCK_LOOKUPS,
      columnsVisited, totalColumns, yields, truncated,
      durationMs: Date.now() - startedAt, exhausted: truncated
    }
  };
}

async function scanVoxel({ bot, center, radius, topY, bottomY, dimension, signal, startedAt }) {
  const side = radius * 2 + 1;
  const height = topY - bottomY + 1;
  const minX = center.x - radius;
  const minZ = center.z - radius;
  const names = new Array(side * height * side).fill(undefined);
  const chunkMap = new Map();
  const chunkCache = new Map();
  let blockLookups = 0;
  let cellsVisited = 0;
  let yields = 0;
  let truncated = false;
  let unloadedColumns = 0;
  let chunkColumnsVisited = 0;
  const budget = { remaining: MAX_BLOCK_LOOKUPS };

  const indexOf = (xi, yi, zi) => (xi * height + yi) * side + zi;
  for (let xi = 0; xi < side; xi++) {
    const x = minX + xi;
    for (let zi = 0; zi < side; zi++) {
      const z = minZ + zi;
      if (cancelled(signal)) throw Object.assign(new Error('world request cancelled'), { code: 'ABORTED' });
      const chunk = readChunkState(bot, x, z, chunkCache);
      const meta = makeChunkMeta(chunkMap, chunk, dimension);
      meta.columns += 1;
      chunkColumnsVisited += 1;
      if (!chunk.loaded) { meta.unloaded += 1; unloadedColumns += 1; continue; }
      for (let yi = 0; yi < height; yi++) {
        if (budget.remaining <= 0) { truncated = true; break; }
        budget.remaining -= 1;
        blockLookups += 1;
        cellsVisited += 1;
        names[indexOf(xi, yi, zi)] = readBlockName(bot, x, topY - yi, z);
        if (cellsVisited % YIELD_EVERY_CELLS === 0) {
          await yieldToEventLoop();
          yields += 1;
        }
      }
      if (truncated) break;
    }
    if (truncated) break;
  }

  const palette = new Map();
  const blocks = [];
  const columns = [];
  let minHeight = Infinity;
  let blocksTruncated = false;
  let faces = 0;
  let blocksVisited = 0;
  const faceOffsets = [
    [1, 0, 0, 1], [-1, 0, 0, 2], [0, 1, 0, 4], [0, -1, 0, 8], [0, 0, 1, 16], [0, 0, -1, 32]
  ];
  let processedColumns = 0;
  for (let xi = 0; xi < side; xi++) {
    for (let zi = 0; zi < side; zi++) {
      processedColumns += 1;
      if (processedColumns % 256 === 0) {
        await yieldToEventLoop();
        yields += 1;
      }
      let top = null;
      for (let yi = 0; yi < height; yi++) {
        const name = names[indexOf(xi, yi, zi)];
        if (!name || isAirName(name)) continue;
        const y = topY - yi;
        if (top === null || y > top.y) top = { y, name };
        let mask = 0;
        for (const [dx, dy, dz, bit] of faceOffsets) {
          const nxi = xi + dx;
          const nyi = yi - dy;
          const nzi = zi + dz;
          if (nxi < 0 || nxi >= side || nzi < 0 || nzi >= side || nyi < 0 || nyi >= height) continue;
          const neighbour = names[indexOf(nxi, nyi, nzi)];
          if (neighbour !== undefined && isAirName(neighbour)) mask |= bit;
        }
        if (!mask) continue;
        for (let bit = 0; bit < 6; bit++) if (mask & (1 << bit)) faces += 1;
        blocksVisited += 1;
        if (blocks.length >= MAX_BLOCKS) { blocksTruncated = true; continue; }
        blocks.push([minX + xi - center.x, y, minZ + zi - center.z, paletteKey(palette, name), mask]);
      }
      if (top) {
        const paletteIndex = paletteKey(palette, top.name);
        columns.push([minX + xi - center.x, minZ + zi - center.z, top.y, colorFor(top.name), paletteIndex]);
        if (top.y < minHeight) minHeight = top.y;
      }
    }
  }
  const baseY = Number.isFinite(minHeight)
    ? Math.max(bottomY, minHeight - 4)
    : Math.max(bottomY, center.y - 8);
  const chunks = [...chunkMap.values()].map((chunk) => ({ ...chunk }));
  const loadedChunks = chunks.filter((chunk) => chunk.loaded).length;
  return {
    mode: 'voxel', center, radius, height,
    bounds: { minY: baseY, maxY: topY, minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius },
    scanBounds: { minY: bottomY, maxY: topY },
    baseY, columns, blocks, palette: [...palette.values()], chunks,
    coverage: {
      totalColumns: side * side, columnsVisited: chunkColumnsVisited,
      surfaceColumns: columns.length, airColumns: 0, unknownColumns: 0,
      unloadedColumns, truncated, loadedChunks, totalChunks: chunks.length
    },
    scan: {
      mode: 'voxel', blockLookups, maxBlockLookups: MAX_BLOCK_LOOKUPS,
      columnsVisited: chunkColumnsVisited, totalColumns: side * side, cells: cellsVisited,
      yields, truncated, blocksTruncated, blocksVisited, faces,
      durationMs: Date.now() - startedAt
    }
  };
}

function buildFleet(services, selected, center, radius, dimension) {
  const bots = botList(services);
  const dimensions = new Map();
  const fleet = [];
  for (const bot of bots) {
    if (!bot || !bot.name) continue;
    const info = dimensionInfo(bot);
    dimensions.set(info.dimension, (dimensions.get(info.dimension) || 0) + 1);
    const problem = botAvailabilityError(bot);
    const presence = bot.connected !== false && bot.spawned !== false;
    const health = finiteNumber(bot.health);
    const dead = !problem && health !== null && health <= 0;
    const sameDimension = info.dimension === dimension;
    let position = null;
    let distance = null;
    if (!problem && sameDimension) {
      const x = finiteNumber(bot.position.x);
      const y = finiteNumber(bot.position.y);
      const z = finiteNumber(bot.position.z);
      if (x !== null && y !== null && z !== null) {
        const dx = x - center.x;
        const dz = z - center.z;
        if (Math.abs(dx) <= radius + 24 && Math.abs(dz) <= radius + 24) {
          position = [Number(dx.toFixed(2)), Number(y.toFixed(2)), Number(dz.toFixed(2))];
          distance = Number(Math.hypot(dx, y - center.y, dz).toFixed(1));
        }
      }
    }
    const assignment = services.coordinator && typeof services.coordinator.getAssignment === 'function'
      ? services.coordinator.getAssignment(bot.name) : null;
    const velocity = bot.velocity && typeof bot.velocity === 'object'
      ? [finiteNumber(bot.velocity.x) || 0, finiteNumber(bot.velocity.y) || 0, finiteNumber(bot.velocity.z) || 0]
      : null;
    const speed = velocity ? Math.hypot(velocity[0], velocity[1], velocity[2]) : 0;
    const activity = String(bot.activity || '').toLowerCase();
    const movement = activity.includes('path') || activity.includes('walk') || activity.includes('travel') || activity.includes('navigat')
      ? 'navigating'
      : speed > 0.05 ? 'moving' : 'idle';
    fleet.push({
      name: bot.name,
      dimension: info.dimension,
      inView: Boolean(position),
      position,
      distance,
      online: presence,
      gameplayReady: Boolean(!problem && !dead),
      dead,
      status: !presence ? 'OFFLINE' : problem && problem.code === 'BOT_NOT_READY' ? 'JOINING' : dead ? 'DEAD' : 'LIVE',
      health,
      food: finiteNumber(bot.food),
      color: botColor(bot.name),
      selected: bot.name === selected.name,
      task: assignment ? { id: assignment.taskId, type: assignment.type, label: assignment.label } : null,
      activity: bot.activity || null,
      movement,
      velocity,
      lastTelemetryAt: finiteNumber(bot.lastEventAt) || finiteNumber(bot.lastSpawn && bot.lastSpawn.at) || null
    });
  }
  fleet.sort((a, b) => (b.selected ? 1 : 0) - (a.selected ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
  return {
    bots: fleet,
    dimensions: [...dimensions.entries()].map(([name, count]) => ({ name, count }))
  };
}

function classifyEntity(entity) {
  const type = normalizeBlockName(entity && entity.type) || '';
  const name = normalizeBlockName(entity && entity.name) || '';
  if ((entity && entity.username) || type === 'player' || name === 'player') return { category: 'PLAYER', hostile: false };
  if ((entity && entity.hostile === true) || HOSTILE_TYPES.has(type) || HOSTILE_TYPES.has(name)) return { category: 'HOSTILE', hostile: true };
  if (PASSIVE_TYPES.has(type) || PASSIVE_TYPES.has(name)) return { category: 'PASSIVE', hostile: false };
  return { category: 'OTHER', hostile: false };
}

function entityColor(category) {
  if (category === 'HOSTILE') return 0xd9534f;
  if (category === 'PLAYER') return 0x9ecbff;
  if (category === 'PASSIVE') return 0x8bc34a;
  return 0xb0b0b0;
}

function buildEntities(services, bot, center, radius, dimension) {
  if (typeof bot.entitiesNear !== 'function') return [];
  const teammateNames = new Set();
  for (const other of botList(services)) {
    if (!other || !other.name) continue;
    teammateNames.add(other.name);
    teammateNames.add(String(other.name).toLowerCase());
  }
  const list = [];
  let nearby = [];
  try { nearby = bot.entitiesNear(radius + 10); } catch (_) { nearby = []; }
  for (const [index, entity] of (Array.isArray(nearby) ? nearby : []).entries()) {
    if (!entity || !entity.position) continue;
    if (teammateNames.has(entity.name) || teammateNames.has(entity.username)) continue;
    const x = finiteNumber(entity.position.x);
    const y = finiteNumber(entity.position.y);
    const z = finiteNumber(entity.position.z);
    if (x === null || y === null || z === null) continue;
    const dx = x - center.x;
    const dz = z - center.z;
    if (Math.abs(dx) > radius + 10 || Math.abs(dz) > radius + 10) continue;
    const classification = classifyEntity(entity);
    list.push({
      id: entity.id !== undefined && entity.id !== null ? entity.id : `${entity.name || entity.type || 'entity'}-${index}`,
      name: entity.name || entity.username || entity.type || 'entity',
      username: entity.username || null,
      type: entity.type || null,
      category: classification.category,
      hostile: classification.hostile,
      health: finiteNumber(entity.health),
      dimension,
      position: [Number(dx.toFixed(2)), Number(y.toFixed(2)), Number(dz.toFixed(2))],
      distance: Number(Math.hypot(dx, y - center.y, dz).toFixed(1)),
      color: entityColor(classification.category)
    });
    if (list.length >= MAX_ENTITIES) break;
  }
  list.sort((a, b) => a.distance - b.distance);
  return list;
}


function rawFleetParts(bots) {
  return [...bots]
    .filter((bot) => bot && bot.name)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .flatMap((bot) => {
      const pos = bot.position || {};
      return [
        bot.name,
        normalizeDimension(bot.dimension),
        Number.isFinite(Number(pos.x)) ? Number(pos.x).toFixed(2) : 'x',
        Number.isFinite(Number(pos.y)) ? Number(pos.y).toFixed(2) : 'y',
        Number.isFinite(Number(pos.z)) ? Number(pos.z).toFixed(2) : 'z',
        finiteNumber(bot.health), finiteNumber(bot.food),
        bot.connected !== false && bot.spawned !== false ? 'on' : 'off',
        bot.ready === false ? 'joining' : 'ready',
        Number(bot.worldRevision) || 0
      ];
    });
}

/**
 * Cheap event revision for the SSE `world` delta. It performs no terrain scan:
 * it hashes the fleet's identity, dimension, position, health, readiness and
 * world revision so an idle fleet produces no traffic.
 */
function worldPulse(services) {
  const bots = botList(services);
  const revision = fnv(rawFleetParts(bots));
  return {
    revision,
    at: new Date().toISOString(),
    source: (services && (services.mode || (services.runtime && services.runtime.simulate ? 'simulation' : 'live'))) || 'live',
    bots: bots.filter((bot) => bot && bot.name).map((bot) => {
      const pos = bot.position || {};
      return {
        name: bot.name,
        dimension: normalizeDimension(bot.dimension),
        position: [finiteNumber(pos.x), finiteNumber(pos.y), finiteNumber(pos.z)],
        health: finiteNumber(bot.health),
        food: finiteNumber(bot.food),
        worldRevision: Number(bot.worldRevision) || 0,
        status: bot.connected === false || bot.spawned === false ? 'OFFLINE' : bot.ready === false ? 'JOINING' : (finiteNumber(bot.health) !== null && Number(bot.health) <= 0 ? 'DEAD' : 'LIVE')
      };
    })
  };
}

async function scanTerrain({ bot, center, radius, height, mode, dimension, info, signal, startedAt }) {
  const verticalCenter = Math.round(center.y / 4) * 4;
  const topY = Math.min(info.maxY, verticalCenter + Math.ceil(height / 2));
  const bottomY = Math.max(info.minY, topY - height + 1);
  if (mode === 'voxel') {
    return scanVoxel({ bot, center, radius: Math.min(radius, VOXEL_MAX_RADIUS), topY, bottomY, dimension, signal, startedAt });
  }
  return scanSurface({ bot, center, radius, topY, bottomY, dimension, signal, startedAt });
}

function cacheFor(services) {
  let entry = cache.get(services);
  if (!entry) { entry = new Map(); cache.set(services, entry); }
  return entry;
}

function trimCache(entry) {
  while (entry.size > CACHE_ENTRIES) entry.delete(entry.keys().next().value);
}

function errorResult(source, code, message, extra = {}) {
  const at = new Date().toISOString();
  return {
    ok: false, code, error: message, source, generatedAt: at,
    freshness: { state: 'UNKNOWN', label: 'unknown', generatedAt: at, servedAt: at, ageMs: 0 },
    ...extra
  };
}

/**
 * Build a snapshot. `query` is untrusted HTTP input. A requested bot is never
 * silently replaced by another bot, and a dead-but-present bot is not called
 * offline.
 */
async function worldSnapshot(services, query = {}) {
  const started = Date.now();
  const source = (services && (services.mode || (services.runtime && services.runtime.simulate ? 'simulation' : 'live'))) || 'live';
  const requested = query.bot === undefined || query.bot === null ? '' : String(query.bot).trim();
  const bots = botList(services);
  if (!bots.length) return errorResult(source, 'NO_BOT', 'no bot is available for the world view');
  let bot = null;
  if (requested) {
    bot = bots.find((entry) => entry && entry.name === requested) || null;
    if (!bot) return errorResult(source, 'BOT_NOT_FOUND', `bot "${requested}" is not in the configured roster`, { bot: requested });
    const problem = botAvailabilityError(bot);
    if (problem) return errorResult(source, problem.code, problem.error, { bot: bot.name });
  } else {
    bot = bots.find((entry) => entry && !botAvailabilityError(entry)) || null;
    if (!bot) return errorResult(source, 'NO_BOT', 'no connected, spawned bot has a current position');
  }
  const center = resolveCenter(query, bot);
  if (!center) return errorResult(source, 'NO_POSITION', `${bot.name} has no known position yet`, { bot: bot.name });

  const modeValue = query.mode === undefined || query.mode === null || query.mode === '' ? 'surface' : String(query.mode).toLowerCase();
  if (!['surface', 'voxel'].includes(modeValue)) return errorResult(source, 'BAD_MODE', 'mode must be surface or voxel', { bot: bot.name });
  const mode = modeValue;
  const info = dimensionInfo(bot);
  const requestedRadius = clampInt(query.radius, MIN_RADIUS, MAX_RADIUS, DEFAULT_RADIUS);
  const radius = mode === 'voxel' ? Math.min(requestedRadius, VOXEL_MAX_RADIUS) : requestedRadius;
  const requestedHeight = clampInt(query.height, 8, MAX_HEIGHT, DEFAULT_HEIGHT);
  const height = mode === 'voxel' ? Math.min(requestedHeight, VOXEL_MAX_HEIGHT) : requestedHeight;
  const dimension = info.dimension;

  const worldRevision = Number(bot.worldRevision) || 0;
  const verticalCenter = Math.round(center.y / 4) * 4;
  const key = [bot.name, dimension, center.x, center.z, verticalCenter, radius, height, mode, worldRevision].join('|');
  const entry = cacheFor(services);
  const cached = entry.get(key);
  let terrain = null;
  let cachedHit = false;
  let coalesced = false;
  if (cached && Date.now() - cached.at < CACHE_MS) {
    terrain = cached.terrain;
    cachedHit = true;
  } else {
    let pending = inFlight.get(services);
    if (!pending) { pending = new Map(); inFlight.set(services, pending); }
    const shared = pending.get(key);
    if (shared) {
      try {
        terrain = await awaitSharedScan(shared, query.signal);
        coalesced = true;
      } finally {
        if (pending.get(key) === shared && shared.waiters === 0) pending.delete(key);
      }
    } else {
      if (scanCountFor(services) >= MAX_CONCURRENT_SCANS) {
        return errorResult(source, 'WORLD_BUSY', 'the world scanner is busy; retry shortly', { bot: bot.name, retryAfterMs: 500 });
      }
      activeScans.set(services, scanCountFor(services) + 1);
      const controller = new AbortController();
      const job = { controller, waiters: 0, settled: false, promise: null };
      job.promise = (async () => {
        try {
          const scanned = await scanTerrain({ bot, center, radius, height, mode, dimension, info, signal: controller.signal, startedAt: started });
          const currentRevision = Number(bot.worldRevision) || 0;
          scanned.worldRevision = currentRevision;
          scanned.revisionChangedDuringScan = currentRevision !== worldRevision;
          scanned.terrainRevision = fnv([
            bot.name, dimension, center.x, center.z, verticalCenter, radius, height, mode,
            scanned.worldRevision, scanned.baseY, scanned.scanBounds.maxY, scanned.scanBounds.minY,
            scanned.chunks.map((chunk) => `${chunk.x},${chunk.z},${chunk.loaded}`).join(';')
          ]);
          if (!scanned.revisionChangedDuringScan) {
            entry.set(key, { at: Date.now(), terrain: scanned });
            trimCache(entry);
          }
          return scanned;
        } finally {
          job.settled = true;
          activeScans.set(services, Math.max(0, scanCountFor(services) - 1));
        }
      })();
      // A scan whose last waiter detached rejects with ABORTED. Consume that
      // rejection here as well as at the real await, otherwise Node reports an
      // unhandled rejection when the only caller has already gone.
      job.promise.catch(() => {});
      pending.set(key, job);
      try {
        terrain = await awaitSharedScan(job, query.signal);
      } finally {
        if (pending.get(key) === job && job.waiters === 0) pending.delete(key);
      }
    }
  }

  // A scan yields many times; the selected bot can disconnect, respawn or
  // lose its position while the terrain job is in flight. Do not return that
  // terrain as a LIVE frame for a bot that is no longer inspectable.
  const afterScan = botAvailabilityError(bot);
  if (afterScan) return errorResult(source, afterScan.code, afterScan.error, { bot: bot.name });

  const fleet = buildFleet(services, bot, center, radius, dimension);
  const entities = buildEntities(services, bot, center, radius, dimension);
  const fleetRevision = fnv(rawFleetParts(bots));
  const offDimension = fleet.bots.filter((other) => other.dimension !== dimension);
  const warnings = [];
  if (terrain.coverage.unloadedColumns > 0) warnings.push(`${terrain.coverage.unloadedColumns} visible columns belong to unloaded chunks and were not drawn.`);
  if (terrain.coverage.unknownColumns > 0) warnings.push(`${terrain.coverage.unknownColumns} columns had no readable loaded block data.`);
  if (terrain.scan.truncated) warnings.push('The scan reached its safe block-read budget; the view is incomplete.');
  if (terrain.scan.blocksTruncated) warnings.push(`The voxel view stopped at ${MAX_BLOCKS} exposed blocks.`);
  if (offDimension.length) warnings.push(`${offDimension.length} teammate(s) are in another dimension and are not placed on this map.`);
  if (terrain.revisionChangedDuringScan) warnings.push('Terrain changed while the snapshot was being scanned; this frame was not cached.');

  const fleetPositions = fleet.bots.map((other) => [other.name, other.dimension, other.position && other.position.join(','), other.status]);
  const entityPositions = entities.map((entity) => [entity.id, entity.position.join(','), entity.category]);
  const revision = fnv([terrain.terrainRevision, fleetRevision, fleetPositions, entityPositions]);
  const ageMs = cachedHit ? Math.max(0, Date.now() - cached.at) : 0;
  const generatedAt = new Date().toISOString();
  const stateLabel = source === 'simulation' ? 'SIMULATION' : (terrain.revisionChangedDuringScan ? 'STALE' : 'LIVE');
  const response = {
    ok: true,
    source,
    bot: bot.name,
    dimension,
    dimensionBounds: { minY: info.minY, maxY: info.maxY, source: info.source },
    center,
    radius,
    requestedRadius,
    height: terrain.height,
    requestedHeight,
    mode: terrain.mode,
    bounds: terrain.bounds,
    baseY: terrain.baseY,
    columns: terrain.columns,
    blocks: terrain.blocks,
    palette: terrain.palette,
    chunks: terrain.chunks,
    coverage: terrain.coverage,
    scan: { ...terrain.scan, cached: cachedHit, coalesced },
    bots: fleet.bots,
    dimensions: fleet.dimensions,
    entities,
    time: bot.time && typeof bot.time === 'object' ? bot.time : { timeOfDay: 0, day: 1 },
    revision,
    fleetRevision,
    terrainRevision: terrain.terrainRevision,
    worldRevision: terrain.worldRevision,
    generatedAt,
    servedAt: new Date().toISOString(),
    freshness: {
      state: stateLabel,
      label: stateLabel === 'SIMULATION' ? 'simulation' : stateLabel === 'STALE' ? 'stale scan' : 'live',
      generatedAt: generatedAt,
      servedAt: new Date().toISOString(),
      ageMs,
      cached: cachedHit,
      cacheAgeMs: ageMs,
      revision,
      worldRevision: terrain.worldRevision
    },
    warnings,
    counts: {
      columns: terrain.columns.length,
      blocks: terrain.blocks.length,
      chunks: terrain.chunks.length,
      loadedChunks: terrain.coverage.loadedChunks,
      unloadedChunks: terrain.chunks.filter((chunk) => !chunk.loaded).length,
      bots: fleet.bots.length,
      botsInView: fleet.bots.filter((other) => other.inView).length,
      entities: entities.length,
      exposedFaces: terrain.mode === 'voxel' ? (terrain.scan.faces || 0) : null,
      hostiles: entities.filter((entity) => entity.hostile).length,
      players: entities.filter((entity) => entity.category === 'PLAYER').length,
      // A surface column contributes its top quad; sides are per-neighbour and
      // are not counted here, so this is a floor, not a renderer measurement.
      estimatedTriangles: terrain.mode === 'voxel' ? (terrain.scan.faces || 0) * 2 : terrain.columns.length * 2
    }
  };
  response.ms = Date.now() - started;
  return response;
}

module.exports = {
  worldSnapshot,
  worldPulse,
  colorFor,
  classifyEntity,
  dimensionInfo,
  normalizeDimension,
  dashboardConstants: {
    MIN_RADIUS, MAX_RADIUS, DEFAULT_RADIUS, MAX_HEIGHT, DEFAULT_HEIGHT,
    VOXEL_MAX_RADIUS, VOXEL_MAX_HEIGHT, MAX_BLOCKS, MAX_BLOCK_LOOKUPS,
    MAX_ENTITIES, MAX_CONCURRENT_SCANS, CACHE_MS
  }
};