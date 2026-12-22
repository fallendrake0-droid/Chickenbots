'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createRuntime } = require('./support/fleet');

async function runtime(options = {}) {
  return createRuntime({ simulate: true, dashboard: false, ...options });
}

test('a fresh runtime starts idle with an empty task board', async () => {
  const rt = await runtime();
  rt.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal(rt.board.listObjectives().length, 0, 'no objective is manufactured at launch');
    assert.equal(rt.board.listTasks().length, 0, 'no task is manufactured at launch');
    assert.equal(rt.coordinator.getState().team.planning.autoPlan, false);
    const state = rt.coordinator.getState();
    assert.ok(state.bots.every((bot) => !bot.currentTaskId), 'no bot claims work');
    // Background idle work is also off: chopping here would change the world
    // while the task board claimed the team was idle.
    const idleActions = rt.actions.bots.get('Bobthechicken');
    const logsBefore = idleActions.bot.countItem('oak_log');
    const idle = await rt._idleWork(idleActions);
    // Survival bookkeeping is allowed with the planner off: the bot may claim
    // a nearby bed as its spawn. Fresh work (chopping/farming a new plot) is
    // not, which the log count below proves.
    assert.ok(idle.spawn !== undefined, 'the idle branch runs the sleep/spawn maintenance tick');
    assert.equal(idleActions.bot.countItem('oak_log'), logsBefore, 'no hidden woodcutting at launch');
    const started = await rt.commands.execute('team plan on');
    assert.equal(started.ok, true);
    assert.equal(started.result.autoPlan, true);
    const objectives = rt.board.listObjectives('ACTIVE');
    assert.equal(objectives.length, 1, 'team plan on creates the first objective');
    assert.ok(rt.board.listTasks({ objectiveId: objectives[0].id }).length > 0, 'the objective schedules tasks');
  } finally {
    await rt.shutdown('test');
  }
});

/** Poll instead of sleeping a fixed time: under full-suite load the simulator
 * needs longer than 16 s wall clock to finish its first task, and the old fixed
 * sleep turned that into a spurious failure. */
async function waitFor(predicate, { timeoutMs = 45000, stepMs = 250 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

test('the base plan stays active instead of failing on reachable work', async () => {
  const rt = await runtime({ autoPlan: true });
  rt.start();
  try {
    const settled = await waitFor(() => rt.board.listTasks().some((task) => task.status === 'COMPLETED'));
    assert.ok(settled, `no task completed; board: ${JSON.stringify(rt.board.listTasks().map((t) => `${t.type}:${t.status}`))}`);
    // Let the coordinator record the completion before asserting the plan state.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const objectives = rt.board.listObjectives();
    assert.equal(objectives.length, 1);
    assert.equal(objectives[0].status, 'ACTIVE');
    const failed = rt.board.listTasks().filter((task) => task.status === 'FAILED');
    assert.deepEqual(failed.map((task) => `${task.type}: ${task.lastError}`), []);
    const completed = rt.board.listTasks().filter((task) => task.status === 'COMPLETED');
    assert.ok(completed.length >= 1);
    assert.ok(rt.board.listTasks().every((task) => !/no handler/.test(task.lastError || '')));
  } finally {
    await rt.shutdown('test');
  }
});

test('stone mining sinks a safe shaft when no surface block is reachable', async () => {
  const rt = await runtime();
  try {
    const actions = rt.actions.bots.get('Bobthechicken');
    const before = actions.bot.countItem('cobblestone');
    const result = await actions.mining.mineBlocks({ block: 'stone', limit: 6 });
    assert.equal(result.ok, true, JSON.stringify(result.results.filter((r) => !r.ok).slice(0, 3)));
    assert.ok(result.mined >= 1);
    assert.ok(actions.bot.countItem('cobblestone') >= before, 'stone drops must be collected');
    assert.ok(actions.mining.stats.blocksDug >= 1);
  } finally {
    await rt.shutdown('test');
  }
});

test('all four survival-base phases place and verify real blocks on a shared anchor', async () => {
  const rt = await runtime();
  try {
    const first = rt.actions.bots.get('01010100');
    const second = rt.actions.bots.get('11001100');
    for (const phase of ['FOUNDATION', 'WALLS', 'ROOF', 'PERIMETER']) {
      const actor = phase === 'WALLS' ? second : first;
      const result = await actor.buildBasePhase(phase);
      assert.equal(result.ok, true, `${phase}: ${JSON.stringify(result.missing.slice(0, 3))}`);
      assert.ok(result.placed >= 1);
      assert.equal(result.missing.length, 0);
    }
    const anchor = rt.memory.getFact('base_anchor');
    assert.ok(anchor && Number.isFinite(anchor.x));
    const floor = rt.world.getBlock({ x: anchor.x, y: anchor.y, z: anchor.z });
    assert.equal(floor.name, 'cobblestone');
    const wall = rt.world.getBlock({ x: anchor.x + 1, y: anchor.y + 1, z: anchor.z });
    assert.equal(wall.name, 'oak_planks');
    const roof = rt.world.getBlock({ x: anchor.x, y: anchor.y + 3, z: anchor.z });
    assert.equal(roof.name, 'oak_planks');
  } finally {
    await rt.shutdown('test');
  }
});

test('a stale or cluttered base anchor is replaced instead of failing every retry', async () => {
  const rt = await runtime();
  try {
    const actions = rt.actions.bots.get('01010100');
    const home = actions.home;
    const offsets = [[6, 6], [-6, 6], [6, -6], [-6, -6], [10, 0], [0, 10], [-10, 0], [0, -10], [12, 12]];
    for (const [dx, dz] of offsets) {
      for (let x = home.x + dx - 1; x <= home.x + dx + 1; x++) {
        for (let z = home.z + dz - 1; z <= home.z + dz + 1; z++) {
          for (let y = home.y; y <= home.y + 3; y++) rt.world.setBlock({ x, y, z }, 'chest');
        }
      }
    }
    const stale = { x: home.x + 6, y: home.y, z: home.z + 6 };
    rt.memory.setFact('base_anchor', stale);
    actions.bot.addItem('cobblestone', 32);
    const result = await actions.buildBasePhase('FOUNDATION');
    assert.equal(result.ok, true, JSON.stringify(result.missing.slice(0, 3)));
    assert.equal(result.missing.length, 0);
    const anchor = rt.memory.getFact('base_anchor');
    assert.equal(anchor.x === stale.x && anchor.z === stale.z, false, 'the occupied remembered anchor must be replaced');
    assert.ok(Math.max(Math.abs(anchor.x - home.x), Math.abs(anchor.z - home.z)) >= 8, 'the fallback site is outside the blocked offsets');
  } finally {
    await rt.shutdown('test');
  }
});

test('storage discovery finds the real chest and deposits are verified', async () => {
  const rt = await runtime();
  try {
    const actions = rt.actions.bots.get('10101000');
    const storage = await actions.inventory.findStorage();
    assert.ok(storage, 'the world hut chest must be discovered');
    assert.equal(storage.position.x, 9);
    assert.equal(storage.position.y, 65);
    assert.equal(storage.position.z, 9);
    actions.bot.addItem('dirt', 12);
    const deposit = await actions.inventory.deposit('dirt', 4, storage.position);
    assert.equal(deposit.ok, true, deposit.error);
    assert.equal(deposit.count, 4);
    assert.equal(actions.bot.countItem('dirt'), 8);
    assert.ok(rt.ledger.storages.size >= 1);
  } finally {
    await rt.shutdown('test');
  }
});
