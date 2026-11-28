'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRuntime } = require('../src/runtime');
const { config } = require('../src/config');
const { RealBot } = require('../src/bot/realBot');

function near(actual, expected, tolerance = 3) {
  return Math.abs(actual - expected) <= tolerance;
}

test('top-level goto moves the leader to x/y/z', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const result = await runtime.commands.execute('goto 20 66 20', { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 400));
    assert.ok(near(result.result.position.x, 20), `x was ${result.result.position.x}`);
    assert.ok(near(result.result.position.z, 20), `z was ${result.result.position.z}`);
    assert.ok(result.result.position.y >= 60, 'the bot must end up in the loaded world, not above it');
  } finally {
    await runtime.shutdown('test');
  }
});

test('top-level goto accepts a leading or trailing bot name', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const name = config.team.names[1];
    for (const line of [`goto ${name} 12 66 12`, `goto 12 66 12 ${name}`]) {
      const result = await runtime.commands.execute(line, { source: 'internal' });
      assert.equal(result.result.ok, true, `${line}: ${JSON.stringify(result.result).slice(0, 400)}`);
      const bot = runtime.bots.get(name);
      assert.ok(near(bot.position.x, 12), `${line}: bot x was ${bot.position.x}`);
      assert.ok(near(bot.position.z, 12), `${line}: bot z was ${bot.position.z}`);
    }
  } finally {
    await runtime.shutdown('test');
  }
});

test('goto all fans out and reports every bot', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const result = await runtime.commands.execute('goto all 0 65 0', { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 400));
    assert.equal(result.result.bots, config.team.names.length);
    assert.equal(result.result.completed, config.team.names.length);
    assert.equal(result.result.failed, 0);
  } finally {
    await runtime.shutdown('test');
  }
});

test('goto rejects missing or extra coordinates with a usable message', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    for (const line of ['goto', 'goto 1 2', 'goto 1 2 3 4']) {
      const result = await runtime.commands.execute(line, { source: 'internal' });
      assert.equal(result.result.ok, false, line);
      assert.match(String(result.result.error), /usage: goto/);
    }
  } finally {
    await runtime.shutdown('test');
  }
});

test('operator goto lifts a block Y into a standable feet position', () => {
  const real = new RealBot({ name: config.team.names[0], createBot: () => ({}) });
  real.getBlock = (pos) => ({ name: pos.y === 64 ? 'grass_block' : 'air' });
  assert.equal(real._standableY({ x: 0, y: 64, z: 0 }), 65);
  assert.equal(real._standableY({ x: 0, y: 65, z: 0 }), 65);
  real.getBlock = () => ({ name: 'unloaded' });
  assert.equal(real._standableY({ x: 0, y: 64, z: 0 }), 64, 'unloaded chunks must not move the target');
});

test('operator goto lands on the resolved stance instead of accepting a loose radius', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const result = await runtime.commands.execute('goto 20 66 20', { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 400));
    const goal = result.result.goal;
    const pos = result.result.position;
    assert.ok(goal && pos, 'the result must report the resolved goal and the final position');
    // Exactly the stance the planner resolved, not "within a couple of blocks".
    assert.ok(Math.abs(pos.x - goal.x) <= 0.75, `x was ${pos.x}, goal ${goal.x}`);
    assert.ok(Math.abs(pos.z - goal.z) <= 0.75, `z was ${pos.z}, goal ${goal.z}`);
    assert.ok(result.result.arrivalTolerance <= 1, `tolerance was ${result.result.arrivalTolerance}`);
    assert.equal(result.result.progressed, true, 'the bot must actually leave its starting stance');
  } finally {
    await runtime.shutdown('test');
  }
});

test('goto all assigns every bot its own stance instead of stacking the fleet', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const result = await runtime.commands.execute('goto all 20 65 20', { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 400));
    assert.equal(result.result.completed, config.team.names.length);
    const stances = new Set(result.result.results.map((row) => `${row.position.x},${row.position.y},${row.position.z}`));
    assert.equal(stances.size, config.team.names.length, `stacked stances: ${[...stances].join(' | ')}`);
    for (const row of result.result.results) {
      assert.equal(row.ok, true, `${row.bot}: ${row.code || row.error}`);
    }
  } finally {
    await runtime.shutdown('test');
  }
});

test('goto still walks up to a solid thing instead of resolving onto its roof', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const name = config.team.names[0];
    const bot = runtime.bots.get(name);
    const feet = { x: Math.round(bot.position.x), y: Math.round(bot.position.y), z: Math.round(bot.position.z) };
    const trunk = { x: feet.x + 3, y: feet.y, z: feet.z };
    for (let dy = 0; dy < 3; dy++) bot.world.setBlock({ x: trunk.x, y: trunk.y + dy, z: trunk.z }, 'oak_log');
    const result = await runtime.commands.execute(`goto ${trunk.x} ${trunk.y} ${trunk.z}`, { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 400));
    assert.equal(result.result.exact, false, 'a tree trunk is a place to stand beside, not a stance');
    const pos = result.result.position;
    assert.ok(Math.hypot(pos.x - trunk.x, pos.z - trunk.z) <= 2.5, `stopped at ${pos.x},${pos.y},${pos.z} for trunk ${trunk.x},${trunk.z}`);
    assert.ok(pos.y < trunk.y + 3, 'the bot must not end up on top of the trunk');
  } finally {
    await runtime.shutdown('test');
  }
});

test('goto an air coordinate resolves a stance within two blocks and arrives exactly', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const name = config.team.names[1];
    const bot = runtime.bots.get(name);
    const feet = { x: Math.round(bot.position.x), y: Math.round(bot.position.y), z: Math.round(bot.position.z) };
    const requested = { x: feet.x + 5, y: feet.y + 2, z: feet.z + 5 };
    const result = await runtime.commands.execute(`goto ${requested.x} ${requested.y} ${requested.z}`, { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 400));
    assert.equal(result.result.exact, true);
    const goal = result.result.goal;
    // The resolved stance is next to the clicked point, never several blocks
    // away in x/z because of an unbounded nearby scan.
    assert.ok(Math.hypot(goal.x - requested.x, goal.z - requested.z) <= 2.5, `goal ${goal.x},${goal.z} vs requested ${requested.x},${requested.z}`);
    assert.ok(Math.abs(result.result.position.x - goal.x) <= 0.75);
    assert.ok(Math.abs(result.result.position.z - goal.z) <= 0.75);
  } finally {
    await runtime.shutdown('test');
  }
});
