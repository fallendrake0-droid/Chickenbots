'use strict';

const test = require('node:test');
const assert = require('node:assert');

const catalog = require('../src/actions/miningCatalog');
const { normalizeCrop } = require('../src/world/crops');
const { normalizeLogTypes, LOG_TYPES } = require('../src/actions/woodcutting');
const { sumCategory, matchesCategory } = require('../src/world/items');
const { createRuntime } = require('../src/runtime');

test('prototype keys never resolve through the ore, crop, wood or item tables', () => {
  for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
    assert.equal(catalog.isMineableTarget(key), false, `mine target ${key}`);
    assert.equal(catalog.isOreName(key), false, `ore name ${key}`);
    assert.equal(typeof catalog.requiredPickaxeTier(key), 'number', `pickaxe tier for ${key}`);
    assert.equal(catalog.requiredPickaxeTier(key), 0, `pickaxe tier for ${key}`);
    assert.equal(normalizeCrop(key), null, `crop ${key}`);
    assert.equal(matchesCategory('stone', key), false, `item category ${key}`);
    assert.equal(sumCategory({ stone: 3, oak_log: 2 }, key), 0, `category total for ${key}`);
  }
  // The real entries still resolve.
  assert.equal(catalog.normalizeMineTarget('diamond'), 'diamond_ore');
  assert.equal(catalog.normalizeMineTarget('cobble'), 'cobblestone');
  assert.equal(normalizeCrop('wheat'), 'wheat');
});

test('an unknown wood type falls back to every species instead of a prototype entry', () => {
  assert.deepEqual(normalizeLogTypes('__proto__'), LOG_TYPES);
  assert.deepEqual(normalizeLogTypes('constructor'), LOG_TYPES);
  assert.deepEqual(normalizeLogTypes('birch'), ['birch_log']);
});

test('the target command refuses names that are not player names', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    for (const bad of ['-1', '{}', '__proto__', 'constructor', 'a'.repeat(40), 'two words']) {
      const entry = await runtime.commands.execute(`target ${bad}`, { source: 'internal' });
      assert.equal(entry.result.ok, false, `target ${bad} must be refused`);
      assert.equal(entry.result.code, 'COMMAND_ERROR');
      assert.match(String(entry.result.error), /player name/);
    }
    const list = await runtime.commands.execute('target list', { source: 'internal' });
    assert.deepEqual(list.result.targets, [], 'no junk target may be stored');

    const good = await runtime.commands.execute('target EnemyOne', { source: 'internal' });
    assert.equal(good.result.ok, true, JSON.stringify(good.result).slice(0, 200));
    assert.deepEqual(good.result.targets, ['enemyone']);
  } finally {
    await runtime.shutdown('test');
  }
});
