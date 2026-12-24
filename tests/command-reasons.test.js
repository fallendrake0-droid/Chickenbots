'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { createRuntime } = require('../src/runtime');

// A command that reports `ok: false` without a reason leaves the dashboard (and
// any JSON consumer) with a bare red failure. Every refusal must name itself.
const SAFE_FAILURES = [
  'mine',
  'fish',
  'sleep all',
  'team sleep',
  'players follow Steve',
  'players escort Steve',
  'players guard Steve',
  'players observe Steve',
  'players come Steve',
  'players give Steve cobblestone 4',
  'players drop Steve loot 2',
  'players message Steve hello',
  'players greet Steve',
  'totem refill',
  'trade run',
  'farm all',
  'chop all',
  'defend all',
  'explore 4',
  'woodcutting plant',
  'woodcutting store',
  'woodcutting chop',
  'storage organise confirm',
  'materials gather confirm',
  'gear optimise',
  'eat'
];

test('every refusing command names its reason instead of a bare ok:false', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const problems = [];
    for (const line of SAFE_FAILURES) {
      const entry = await runtime.commands.execute(line, { source: 'internal', operator: 'test' });
      const result = entry.result || {};
      assert.notEqual(result.code, 'EXECUTION_ERROR', `${line} crashed: ${result.error}`);
      if (result.ok === false) {
        const reason = result.error || result.reason || result.note;
        if (typeof reason !== 'string' || !reason.trim()) {
          problems.push(`${line} -> ${JSON.stringify(result).slice(0, 160)}`);
        }
      }
    }
    assert.deepEqual(problems, [], `a refusal without a reason: ${problems.join(' | ')}`);
  } finally {
    await runtime.shutdown('test');
  }
});

test('an idle fleet action explains itself at the top level', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const entry = await runtime.commands.execute('farm all', { source: 'internal' });
    const result = entry.result;
    if (result.ok === false) {
      assert.equal(typeof result.error, 'string');
      assert.ok(result.error.trim().length > 0);
      assert.equal(typeof result.code, 'string', 'an aggregate refusal carries a code');
      assert.ok(result.code !== 'FLEET_NO_REASON', `the row reason is available: ${result.code}`);
    }
  } finally {
    await runtime.shutdown('test');
  }
});

test('a refused async job records the reason on the job itself', async () => {
  const { createJobStore } = require('../src/commands/jobs');
  const store = createJobStore({ limit: 5 });
  const job = store.start({ name: 'excavate', args: ['start'], scope: 'fleet', run: async () => ({ result: { ok: false, code: 'CONFIRMATION_REQUIRED', error: 'excavation is destructive' } }) });
  let snapshot = store.get(job.id);
  for (let attempt = 0; attempt < 50 && !snapshot.terminal; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    snapshot = store.get(job.id);
  }
  assert.equal(snapshot.state, 'failed');
  assert.equal(snapshot.code, 'CONFIRMATION_REQUIRED');
  assert.equal(snapshot.error, 'excavation is destructive', 'the job record must answer "why"');
});

test('a players action with a missing argument is a usage error, not an invalid name', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const cases = [
      ['players info', /usage: players/],
      ['players give Steve', /usage: players give/]
    ];
    for (const [line, pattern] of cases) {
      const entry = await runtime.commands.execute(line, { source: 'internal' });
      assert.equal(entry.result.ok, false, line);
      assert.equal(entry.result.code, 'COMMAND_ERROR');
      assert.match(String(entry.result.error), pattern, `${line}: ${entry.result.error}`);
      assert.doesNotMatch(String(entry.result.error), /'undefined'/);
    }
  } finally {
    await runtime.shutdown('test');
  }
});

test('an unknown filter value is an error, not an empty list', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const cases = [
      ['task list bogus', /unknown task status 'bogus'.*pending\|claimed\|active/],
      ['team tasks bogus', /unknown task status 'bogus'/],
      ['team memory bogus', /unknown observation type 'bogus'.*ore_deposit\|tree/]
    ];
    for (const [line, pattern] of cases) {
      const entry = await runtime.commands.execute(line, { source: 'internal' });
      assert.equal(entry.result.ok, false, `${line}: ${JSON.stringify(entry.result).slice(0, 160)}`);
      assert.equal(entry.result.code, 'COMMAND_ERROR', line);
      assert.match(String(entry.result.error), pattern, `${line}: ${entry.result.error}`);
    }
    for (const line of ['task list', 'task list failed', 'team tasks', 'team memory', 'team memory bed']) {
      const entry = await runtime.commands.execute(line, { source: 'internal' });
      assert.equal(entry.result.ok, true, `${line}: ${JSON.stringify(entry.result).slice(0, 160)}`);
    }
  } finally {
    await runtime.shutdown('test');
  }
});
