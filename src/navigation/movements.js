'use strict';

const { config } = require('../config');

const HAZARD_IDS = [
  'lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'sweet_berry_bush',
  'powder_snow', 'campfire', 'soul_campfire', 'wither_rose', 'pointed_dripstone'
];

// Steps that must never be taken, not merely discouraged. mineflayer-pathfinder
// adds exclusion weights as a cost, so 1000 is a detour budget, not a ban: on
// a long route every other option costs more than that and the bot walks into
// the lava. Infinity makes the move illegal.
const FORBIDDEN_STEP_NAMES = new Set([
  'lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'powder_snow',
  'campfire', 'soul_campfire'
]);
const WATER_NAMES = new Set(['water', 'flowing_water']);

/** Blocks mining may tunnel through when `allowDig` is requested per call. */
const DEFAULT_DIG_WHITELIST = Object.freeze([
  'stone', 'deepslate', 'dirt', 'gravel', 'andesite', 'diorite', 'granite', 'tuff', 'netherrack'
]);

/**
 * Resolve the effective navigation policy for one call. Both the configurator
 * and the dashboard snapshot use this, so `path status` cannot report values
 * that the pathfinder is not actually using.
 */
function resolvePolicy(settings = null, options = {}) {
  const nav = settings || config.navigation || {};
  const allowDig = options.allowDig === undefined ? nav.allowDig === true : options.allowDig === true;
  const allowScaffold = options.allowScaffold === undefined ? nav.allowScaffold === true : options.allowScaffold === true;
  const allowWater = options.allowWater === undefined ? nav.allowWater !== false : options.allowWater === true;
  const maxDrop = options.maxDrop === undefined ? nav.maxDrop : options.maxDrop;
  const maxDropDown = maxDrop === undefined ? 3 : Math.max(0, Number(maxDrop) || 0);
  return {
    allowDig,
    allowScaffold,
    allowWater,
    allowParkour: options.allowParkour === undefined ? nav.allowParkour !== false : options.allowParkour === true,
    allowSprint: options.sprint === undefined ? nav.sprint !== false : options.sprint === true,
    openDoors: options.openDoors === undefined ? nav.openDoors === true : options.openDoors === true,
    // Water is cheap only when it is allowed at all. Asking for `allowWater:
    // false` sets an effectively forbidden cost, so a drop into water is not
    // silently accepted.
    liquidCost: allowWater ? (Number(options.liquidCost) || 6) : 1e6,
    maxDrop, // kept for compatibility with callers reading the raw config value
    maxDropDown,
    // Walking over farmland turns it to dirt. Bots route around a field unless
    // a caller explicitly needs to stand on it.
    avoidFarmland: options.avoidFarmland === undefined ? true : options.avoidFarmland !== false,
    digWhitelist: allowDig
      ? (Array.isArray(options.digWhitelist) && options.digWhitelist.length ? options.digWhitelist.slice() : DEFAULT_DIG_WHITELIST.slice())
      : [],
    mode: options.mode || null
  };
}

/**
 * Apply Chickenbots' navigation policy to a mineflayer-pathfinder Movements
 * instance. Kept separate from RealBot so the policy is unit-testable without
 * a socket.
 *
 * Defaults are deliberately conservative: no digging, no scaffold towers, no
 * parkour leaps, bounded drops, liquids that cost what they should and hard
 * bans on lava/fire/powder snow. Mining and woodcutting opt into digging with
 * a whitelist; routine travel must not carve through a base or a farm.
 */
function configureMovements(movements, {
  bot = null,
  options = {},
  settings = null,
  registry = null
} = {}) {
  if (!movements) return null;
  const reg = registry || (bot && bot.registry) || null;
  const policy = resolvePolicy(settings, options);

  movements.canDig = policy.allowDig;
  movements.digCost = 4;
  movements.placeCost = 3;
  movements.liquidCost = policy.liquidCost;
  movements.entityCost = 2;
  movements.maxDropDown = policy.maxDropDown;
  movements.allowParkour = policy.allowParkour;
  movements.allowSprinting = policy.allowSprint;
  movements.allow1by1towers = policy.allowScaffold;
  movements.allowFreeMotion = false;
  movements.canOpenDoors = policy.openDoors;
  movements.dontCreateFlow = true;
  movements.dontMineUnderFallingBlock = true;
  // A liquid drop is only considered when water is allowed at all.
  movements.infiniteLiquidDropdownDistance = false;
  if (typeof movements.clearCollisionIndex === 'function') movements.clearCollisionIndex();
  if (typeof movements.updateCollisionIndex === 'function') {
    try { movements.updateCollisionIndex(); } catch (_) { /* fake/partial movement objects */ }
  }

  if (reg && reg.blocksByName) {
    const id = (name) => (reg.blocksByName[name] ? reg.blocksByName[name].id : null);
    const avoid = new Set();
    for (const name of HAZARD_IDS) {
      const blockId = id(name);
      if (blockId !== null) avoid.add(blockId);
    }
    if (policy.avoidFarmland) {
      const farmland = id('farmland');
      if (farmland !== null) avoid.add(farmland);
    }
    if (movements.blocksToAvoid && typeof movements.blocksToAvoid.add === 'function') {
      for (const blockId of avoid) movements.blocksToAvoid.add(blockId);
    }
    if (policy.allowScaffold && reg.itemsByName) {
      const scaffold = [];
      for (const name of ['dirt', 'cobblestone']) {
        if (reg.itemsByName[name]) scaffold.push(reg.itemsByName[name].id);
      }
      if (scaffold.length) movements.scafoldingBlocks = scaffold;
    } else {
      // Mineflayer defaults to dirt+cobblestone. Clear it unless the caller
      // explicitly opted into towers; otherwise a "walk home" can build a
      // one-block pillar through a roof.
      movements.scafoldingBlocks = [];
    }
    // Mining approaches may tunnel, but only through the blocks on the
    // whitelist: chests, beds, doors, crops and player builds stay intact.
    if (policy.allowDig && policy.digWhitelist.length && Array.isArray(reg.blocksArray) && movements.blocksCantBreak && typeof movements.blocksCantBreak.add === 'function') {
      const allowed = new Set(policy.digWhitelist.map((name) => id(name)).filter((value) => value !== null));
      for (const block of reg.blocksArray) {
        if (!block.diggable) continue; // already unbendable
        if (!allowed.has(block.id)) movements.blocksCantBreak.add(block.id);
      }
    }
    const forbidden = new Set();
    for (const name of FORBIDDEN_STEP_NAMES) {
      const blockId = id(name);
      if (blockId !== null) forbidden.add(blockId);
    }
    for (const name of WATER_NAMES) {
      if (policy.allowWater) continue;
      const blockId = id(name);
      if (blockId !== null) forbidden.add(blockId);
    }
    const avoidSet = avoid;
    const hazardWeight = (block) => {
      if (!block) return 0;
      // Flowing lava has its own id; match on the name so every variant is
      // covered even when the registry names differ by version.
      if (block.liquid && /lava/.test(String(block.name || ''))) return Infinity;
      if (forbidden.has(block.type)) return Infinity;
      if (!policy.allowWater && WATER_NAMES.has(String(block.name || ''))) return Infinity;
      if (avoidSet.has(block.type)) return 250;
      return 0;
    };
    movements.exclusionAreasStep = [hazardWeight];
    movements.exclusionAreasBreak = [hazardWeight];
    movements.exclusionAreasPlace = [hazardWeight];
  }
  return movements;
}

/** Serializable policy snapshot for `path status` and the dashboard. */
function movementPolicy(settings = null, options = {}) {
  const policy = resolvePolicy(settings, options);
  return {
    canDig: policy.allowDig,
    canScaffold: policy.allowScaffold,
    allowParkour: policy.allowParkour,
    allowSprint: policy.allowSprint,
    allowWater: policy.allowWater,
    maxDrop: policy.maxDropDown,
    maxDropDown: policy.maxDropDown,
    openDoors: policy.openDoors,
    liquidCost: policy.liquidCost,
    avoidFarmland: policy.avoidFarmland,
    digWhitelist: policy.digWhitelist,
    mode: policy.mode,
    avoids: HAZARD_IDS.slice(),
    forbiddenSteps: [...FORBIDDEN_STEP_NAMES]
  };
}

module.exports = {
  configureMovements, movementPolicy, resolvePolicy, HAZARD_IDS,
  FORBIDDEN_STEP_NAMES, DEFAULT_DIG_WHITELIST
};
