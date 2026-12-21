'use strict';

/**
 * Regression tests for the documented canopy case: a goal coordinate with no
 * standable cell (a trunk inside its own foliage).
 *
 * Before the fix the planner expanded the whole loaded envelope until the
 * shared 700 ms plan budget ran out and the caller saw a planning timeout (or
 * a generic no-path) for what is really a bad coordinate, and woodcutting gave
 * up on a tree it could perfectly well chop from the grass ring around it.
 *
 * The budget is deliberately NOT raised by these tests.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { planRoute } = require('../src/navigation/planner');
const { NavigationManager } = require('../src/navigation/manager');
const { WoodcuttingController } = require('../src/actions/woodcutting');
const { config } = require('../src/config');

const PLAN_BUDGET_MS = Math.max(50, Number(config.navigation.planBudgetMs) || 700);

/**
 * A trunk at (5, 64..66, 5) wrapped in a solid 7x7x4 canopy. Every cell within
 * three blocks of the trunk is leaves, so the four "stand beside the log"
 * stances do not exist; the first legal stance is on the grass ring at
 * distance four.
 */
function canopyWorld() {
  const world = new MockWorld({ flat: true, seed: 4242 });
  for (let x = -4; x <= 14; x++) {
    for (let z = -4; z <= 14; z++) world.setBlock({ x, y: 63, z }, 'grass_block');
  }
  for (let y = 64; y <= 67; y++) world.setBlock({ x: 5, y, z: 5 }, 'oak_log');
  for (let x = 2; x <= 8; x++) {
    for (let z = 2; z <= 8; z++) {
      for (let y = 63; y <= 67; y++) {
        if (x === 5 && z === 5) continue;
        if (y < 64) continue;
        world.setBlock({ x, y, z }, 'oak_leaves');
      }
    }
  }
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: { iron_axe: 1 }, position: { x: 0, y: 64, z: 0 } });
  return { world, bot, trunk: { x: 5, y: 64, z: 5 } };
}

test('the planner rejects a goal with no standable cell immediately and by name', () => {
  const { bot, trunk } = canopyWorld();
  const startedAt = Date.now();
  const result = planRoute({
    reader: bot,
    from: { x: 0, y: 64, z: 0 },
    to: trunk,
    range: 0,
    maxNodes: 20000,
    deadline: Date.now() + PLAN_BUDGET_MS,
    mode: 'balanced'
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'goal-not-standable', `expected the distinct planner reason, got ${result.reason}`);
  assert.equal(result.code, 'NO_STANDABLE_GOAL');
  assert.equal(result.expanded, 0, 'a goal with no stance must not expand a single node');
  assert.ok(elapsed < 60, `no-stance detection must not spend the plan budget (took ${elapsed}ms of ${PLAN_BUDGET_MS}ms)`);
});

test('a reachable goal in the same world still plans normally', () => {
  const { bot } = canopyWorld();
  const result = planRoute({
    reader: bot,
    from: { x: 0, y: 64, z: 0 },
    to: { x: 0, y: 64, z: 6 },
    range: 0,
    maxNodes: 20000,
    deadline: Date.now() + PLAN_BUDGET_MS,
    mode: 'balanced'
  });
  assert.equal(result.ok, true, JSON.stringify({ reason: result.reason, code: result.code }));
  assert.ok(result.path.length > 0);
});

test('the navigation manager names an unstandable destination and does not retry it', async () => {
  const { bot, trunk } = canopyWorld();
  const manager = new NavigationManager({ bot, reader: bot, now: () => Date.now(), fleet: null });
  let calls = 0;
  const result = await manager.navigate({ ...trunk }, { range: 0, timeoutMs: 4000 }, async () => {
    calls++;
    return { ok: false, noPath: true, code: 'NO_STANDABLE_GOAL', error: 'no standable stance near 5,64,5' };
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NO_STANDABLE_GOAL');
  assert.equal(calls, 1, 'a coordinate with no stance is deterministic; it must not burn the retry ladder');
  assert.match(String(result.error || ''), /standable stance/i);
  assert.match(String(result.error || ''), /terrain|foliage/i);
});

test('woodcutting chops a trunk wrapped in foliage from the nearest reachable stance', async () => {
  const { bot, world, trunk } = canopyWorld();
  const controller = new WoodcuttingController({ bot });
  const result = await controller.chopTree({ ...trunk });
  assert.equal(result.ok, true, JSON.stringify({ error: result.error, chopped: result.chopped }));
  assert.ok(result.chopped >= 1, `expected the trunk to be chopped, got ${JSON.stringify(result.chopped)}`);
  assert.equal(world.getBlock({ x: 5, y: 64, z: 5 }).name === 'oak_log', false, 'the lowest log must really be gone');
});
