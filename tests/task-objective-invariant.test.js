'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { TaskBoard } = require('../src/team/taskBoard');

/** Deterministic small PRNG so a failure is reproducible from the scenario id. */
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'CANCELLED']);
const OUTCOMES = ['complete', 'fail', 'cancel'];

test('no objective remains ACTIVE once every one of its tasks is terminal', () => {
  for (let scenario = 1; scenario <= 200; scenario++) {
    const random = rng(scenario);
    const board = new TaskBoard({ now: () => 1000 });
    const objective = board.createObjective({ id: `obj-${scenario}`, title: `SCENARIO ${scenario}` });
    const count = 1 + Math.floor(random() * 4);
    const tasks = [];
    for (let i = 0; i < count; i++) {
      tasks.push(board.addTask({
        objectiveId: objective.id,
        type: i % 2 === 0 ? 'FARM_CROP' : 'FIND_SITE',
        optional: random() < 0.5,
        maxAttempts: 1,
        units: { target: 1 }
      }).task);
    }
    // Shuffle the task order and apply a random terminal transition to each
    // task. A task that an earlier completion already cancelled is skipped.
    for (let i = tasks.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [tasks[i], tasks[j]] = [tasks[j], tasks[i]];
    }
    for (const task of tasks) {
      const current = board.getTask(task.id);
      if (TERMINAL.has(current.status)) continue;
      const claimed = board.claim(task.id, '10101000');
      assert.equal(claimed.ok, true, `scenario ${scenario}: ${JSON.stringify(claimed)}`);
      const outcome = OUTCOMES[Math.floor(random() * OUTCOMES.length)];
      if (outcome === 'complete') {
        assert.equal(board.complete(task.id, { by: '10101000', verified: true }).ok, true);
      } else if (outcome === 'fail') {
        assert.equal(board.fail(task.id, 'scenario failure', { by: '10101000', retry: false }).ok, true);
      } else {
        assert.equal(board.cancel(task.id, 'scenario cancellation').ok, true);
      }
    }
    const row = board.getObjective(objective.id);
    const rows = row.tasks.map((id) => board.getTask(id));
    const statuses = rows.map((task) => task.status);
    const everyTaskTerminal = rows.length > 0 && statuses.every((status) => TERMINAL.has(status));
    assert.equal(everyTaskTerminal, true, `scenario ${scenario}: expected every task terminal`);
    assert.notEqual(row.status, 'ACTIVE', `scenario ${scenario}: objective stuck ACTIVE with every task terminal`);
    const required = rows.filter((task) => !task.optional);
    const requiredDone = required.length > 0 && required.every((task) => task.status === 'COMPLETED');
    const expected = statuses.every((status) => status === 'COMPLETED') || requiredDone
      ? 'COMPLETED'
      : statuses.includes('FAILED') ? 'FAILED' : 'CANCELLED';
    assert.equal(row.status, expected, `scenario ${scenario}: expected ${expected} for ${statuses.join(',')}`);
    assert.ok(row.completedAt !== null && row.completedAt !== undefined, `scenario ${scenario}: no completedAt`);
    assert.equal(
      board.events.filter((event) => event.type === 'objective.completed').length <= 1,
      true,
      `scenario ${scenario}: duplicate objective.completed event`
    );
  }
});
