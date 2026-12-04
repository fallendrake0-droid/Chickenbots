'use strict';

/**
 * Shared Minecraft block palette.
 *
 * The palette maps a block name already read from a loaded chunk to a display
 * colour. It is not a world model: unknown blocks get a neutral colour and are
 * marked known:false in the snapshot.
 */

const SENTINELS = new Set(['unloaded', 'unknown', 'not_loaded', 'void']);

const COLORS = {
  air: 0x9ecbff,
  cave_air: 0x9ecbff,
  water: 0x2f6fd0,
  flowing_water: 0x2f6fd0,
  lava: 0xd9480f,
  flowing_lava: 0xd9480f,
  grass_block: 0x5f9e3f,
  grass: 0x5f9e3f,
  dirt: 0x7a5638,
  coarse_dirt: 0x715033,
  podzol: 0x6b4b2b,
  mycelium: 0x826b7e,
  farmland: 0x5c4028,
  sand: 0xdccf9b,
  red_sand: 0xc46b35,
  sandstone: 0xd6c58f,
  gravel: 0x8a8582,
  clay: 0x9ba6b8,
  stone: 0x7d7d7d,
  cobblestone: 0x6b6b6b,
  mossy_cobblestone: 0x5e7355,
  deepslate: 0x4c4c50,
  cobbled_deepslate: 0x54545a,
  andesite: 0x8b8b8b,
  diorite: 0xb5b5b0,
  granite: 0x9a6b57,
  tuff: 0x6c6d63,
  calcite: 0xd8d8cf,
  bedrock: 0x333333,
  obsidian: 0x241a33,
  snow: 0xf2f7fb,
  snow_block: 0xf2f7fb,
  ice: 0xa9d7f5,
  packed_ice: 0x9cc9ec,
  blue_ice: 0x8bb8ee,
  oak_log: 0x6b4d2b,
  birch_log: 0xd7d2c3,
  spruce_log: 0x4b3521,
  jungle_log: 0x5b452b,
  acacia_log: 0x6b4a2c,
  dark_oak_log: 0x3f2d1c,
  cherry_log: 0x8a5a63,
  mangrove_log: 0x5b3a2b,
  pale_oak_log: 0x8f8b7d,
  oak_leaves: 0x3f7a31,
  birch_leaves: 0x5c8c42,
  spruce_leaves: 0x2f5c35,
  jungle_leaves: 0x2f7a28,
  acacia_leaves: 0x4f7d2c,
  dark_oak_leaves: 0x2c5425,
  cherry_leaves: 0xe8a7c0,
  mangrove_leaves: 0x3b6a33,
  azalea_leaves: 0x4b7a3a,
  flowering_azalea_leaves: 0x7a6a8f,
  short_grass: 0x5d9e3f,
  tall_grass: 0x5d9e3f,
  fern: 0x4c8a3b,
  dandelion: 0xd8c51f,
  poppy: 0xc43636,
  coal_ore: 0x4d4d4d,
  iron_ore: 0x9b8067,
  copper_ore: 0x9a6b4d,
  gold_ore: 0xb59a3e,
  redstone_ore: 0x8a3030,
  lapis_ore: 0x2f4f9a,
  diamond_ore: 0x3fb5b0,
  emerald_ore: 0x2f9a5a,
  nether_gold_ore: 0x9a5a35,
  ancient_debris: 0x5a4238,
  coal_block: 0x2b2b2b,
  iron_block: 0xb9b9b9,
  gold_block: 0xe0c341,
  diamond_block: 0x4fd8d0,
  emerald_block: 0x38c46e,
  lapis_block: 0x2a48a0,
  redstone_block: 0xa32a2a,
  quartz_block: 0xe8e4da,
  netherrack: 0x6e2b2b,
  soul_sand: 0x4f3c31,
  soul_soil: 0x4a3730,
  basalt: 0x4a4a50,
  blackstone: 0x2f2a2f,
  end_stone: 0xd9d8a8,
  purpur_block: 0xa77aa7,
  prismarine: 0x4f9a8f,
  sea_lantern: 0xb8e3dc,
  glowstone: 0xd9b85e,
  torch: 0xf0c34a,
  wall_torch: 0xf0c34a,
  lantern: 0xe0b45a,
  chest: 0xa5762f,
  crafting_table: 0x9a6e3a,
  furnace: 0x6a6a6a,
  white_wool: 0xe9e9e9,
  black_wool: 0x2a2a2a,
  red_wool: 0xa32a2a,
  blue_wool: 0x2a3aa3,
  oak_planks: 0xb08a54,
  birch_planks: 0xd2c08d,
  spruce_planks: 0x7a5a35,
  stone_bricks: 0x787878,
  bricks: 0x9a5245,
  glass: 0xbfe0ea,
  white_bed: 0xd8d8d8
};


function normalizeBlockName(name) {
  if (name === null || name === undefined) return null;
  const key = String(name).replace(/^minecraft:/, '').toLowerCase();
  if (!key || SENTINELS.has(key)) return null;
  return key;
}

function colorFor(name) {
  const key = normalizeBlockName(name) || '';
  if (COLORS[key] !== undefined) return COLORS[key];
  // Semantic fallbacks keep a newer block type from becoming a random neon
  // colour; unknown materials are neutral grey and marked known:false.
  if (/_leaves$/.test(key)) return 0x3f7a31;
  if (/(_log|_wood|_stem|_hyphae)$/.test(key)) return 0x6b4d2b;
  if (/_planks$/.test(key)) return 0xb08a54;
  if (/(_ore|_debris)$/.test(key)) return 0x7d7d7d;
  if (/(water|ice)$/.test(key)) return 0x2f6fd0;
  if (/lava|magma/.test(key)) return 0xd9480f;
  if (/(wool|concrete|terracotta|glass)$/.test(key)) return 0xa8a8a8;
  if (/(grass|fern|moss|azalea|vine)/.test(key)) return 0x5d9e3f;
  if (/(sand|sandstone)$/.test(key)) return 0xdccf9b;
  if (/(snow|powder_snow)/.test(key)) return 0xf2f7fb;
  return 0x858585;
}

function isKnownColor(name) {
  return COLORS[normalizeBlockName(name) || ''] !== undefined;
}

module.exports = { COLORS, normalizeBlockName, colorFor, isKnownColor, SENTINELS };
