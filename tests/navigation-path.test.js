'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRuntime } = require('../src/runtime');
const { FleetCongestion } = require('../src/navigation/congestion');
const { planRoute } = require('../src/navigation/planner');
const { NavigationManager } = require('../src/navigation/manager');

test('path plans a route without moving the bot', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const bot = runtime.bots.get(runtime.bots.keys().next().value);
    const before = { ...bot.position };
    const result = await runtime.commands.execute('path 12 65 12', { source: 'internal' });
    assert.equal(result.result.ok, true, JSON.stringify(result.result).slice(0, 500));
    assert.equal(result.result.reachable, true);
    assert.ok(result.result.steps > 0);
    assert.equal(result.result.moved, false);
    assert.deepEqual({ x: bot.position.x, y: bot.position.y, z: bot.position.z }, before);
    assert.deepEqual(result.result.target, { x: 12, y: 65, z: 12 });
    assert.ok(Array.isArray(result.result.path));
  } finally {
    await runtime.shutdown('test');
  }
});

test('path accepts a leading or trailing bot name and reports navigation state', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    const name = runtime.bots.keys().next().value;
    for (const line of [`path ${name} 4 65 4`, `path 4 65 4 ${name}`, `path ${name}`]) {
      const result = await runtime.commands.execute(line, { source: 'internal' });
      assert.equal(result.result.ok, true, `${line}: ${JSON.stringify(result.result).slice(0, 400)}`);
      assert.equal(result.result.bot, name);
    }
    const status = await runtime.commands.execute(`path ${name}`, { source: 'internal' });
    assert.ok(status.result.navigation, 'navigation status must be exposed');
    assert.equal(typeof status.result.navigation.telemetry.attempts, 'number');
  } finally {
    await runtime.shutdown('test');
  }
});

test('fleet congestion relocates a second claim and still reports the conflict', () => {
  const now = { at: 1000 };
  const fleet = new FleetCongestion({ now: () => now.at, radius: 1.5, ttlMs: 5000 });
  const first = fleet.claim('A', { x: 0, y: 64, z: 0 }, { kind: 'task' });
  assert.equal(first.relocated, false);
  const second = fleet.claim('B', { x: 0, y: 64, z: 0 }, { kind: 'task' });
  assert.equal(second.conflicts.length, 1);
  assert.equal(second.relocated, true);
  assert.notDeepEqual(second.position, { x: 0, y: 64, z: 0 });
  const operator = fleet.claim('C', { x: 0, y: 64, z: 0 }, { kind: 'operator', mayRelocate: false });
  assert.equal(operator.relocated, false);
  assert.ok(operator.conflicts.length >= 1, 'operator moves report but do not yield');
  assert.equal(fleet.snapshot().relocations, 1);
  now.at += 6000;
  assert.equal(fleet.snapshot().active.length, 0);
});

test('fleet relocation advertises the stance actually handed to the executor', async () => {
  const bot = { name: 'A', position: { x: 0, y: 65, z: 0 }, health: 20 };
  const reader = {
    getBlock(pos) { return pos.y === 64 ? { name: 'stone' } : { name: 'air' }; }
  };
  const fleet = new FleetCongestion({ now: () => 1000, ttlMs: 60000 });
  fleet.claim('other', { x: 1, y: 65, z: 0 }, { kind: 'task', ttlMs: 60000 });
  const nav = new NavigationManager({ bot, reader, fleet, now: () => 1000, settings: { strict: true, waitForWorldMs: 0, recoveryDelayMs: 0 } });
  let observed = null;
  const result = await nav._navigateOnce({ x: 0, y: 65, z: 0 }, { range: 0, timeoutMs: 5000, owner: 'mining' }, async (goal) => {
    const active = fleet.claims.get('A');
    observed = { goal: { ...goal }, claim: active ? { ...active.position } : null };
    bot.position = { ...goal };
    return { ok: true };
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
  assert.equal(result.relocated, true);
  assert.deepEqual(observed.claim, observed.goal, 'another bot must not see the old relocated cell as free');
});

test('fleet relocation falls back to the real stance and claim when the offset is not standable', async () => {
  const bot = { name: 'A', position: { x: 0, y: 65, z: 0 }, health: 20 };
  const reader = {
    getBlock(pos) {
      if (pos.x === 0 && pos.z === 0 && pos.y === 64) return { name: 'stone' };
      return { name: 'air' };
    }
  };
  const fleet = new FleetCongestion({ now: () => 1000, ttlMs: 60000 });
  fleet.claim('other', { x: 1, y: 65, z: 0 }, { kind: 'task', ttlMs: 60000 });
  const nav = new NavigationManager({ bot, reader, fleet, now: () => 1000, settings: { strict: true, waitForWorldMs: 0, recoveryDelayMs: 0 } });
  let observed = null;
  const result = await nav._navigateOnce({ x: 0, y: 65, z: 0 }, { range: 0, timeoutMs: 5000, owner: 'mining' }, async (goal) => {
    const active = fleet.claims.get('A');
    observed = { goal: { ...goal }, claim: active ? { ...active.position } : null };
    bot.position = { ...goal };
    return { ok: true };
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
  assert.equal(result.relocated, false, 'a fallback to the requested stance is not a relocation');
  assert.deepEqual(observed.claim, { x: 0, y: 65, z: 0 });
  assert.deepEqual(observed.claim, observed.goal);
});

function flatReader(groundY = 63) {
  return {
    getBlock(pos) {
      if (pos.y === groundY) return { name: 'stone' };
      return { name: 'air' };
    }
  };
}

test('a rejected equal-priority move cannot delete the running move\'s fleet claim', async () => {
  const bot = { name: 'A', position: { x: 0, y: 65, z: 0 }, health: 20 };
  const reader = {
    getBlock(pos) { return pos.y === 64 ? { name: 'stone' } : { name: 'air' }; }
  };
  const fleet = new FleetCongestion({ radius: 1.5, ttlMs: 5000 });
  const nav = new NavigationManager({ bot, reader, fleet, settings: { recoveryDelayMs: 0 } });
  let releaseFirst;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const firstPromise = nav.navigate({ x: 10, y: 65, z: 0 }, {
    range: 0, priority: 'task', owner: 'mining', timeoutMs: 5000, attempts: 1
  }, (goal) => {
    markStarted();
    return new Promise((resolve) => { releaseFirst = () => { bot.position = { ...goal }; resolve({ ok: true }); }; });
  });
  await started;
  assert.equal(nav.fleet.snapshot().active.length, 1, 'the running move must own a fleet destination');

  const blocked = await nav.navigate({ x: 20, y: 65, z: 0 }, {
    range: 0, priority: 'task', owner: 'woodcutting', timeoutMs: 5000, attempts: 1
  }, async () => ({ ok: true }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'MOVEMENT_BUSY');
  const claims = nav.fleet.snapshot().active;
  assert.equal(claims.length, 1, 'the losing request must not erase the running claim');
  assert.equal(claims[0].owner, 'A');
  assert.deepEqual(claims[0].position, { x: 10, y: 65, z: 0 });

  releaseFirst();
  const finished = await firstPromise;
  assert.equal(finished.ok, true, JSON.stringify(finished));
});

test('a superseded move cannot release the replacement move\'s fleet claim', async () => {
  const bot = { name: 'A', position: { x: 0, y: 65, z: 0 }, health: 20 };
  const reader = {
    getBlock(pos) { return pos.y === 64 ? { name: 'stone' } : { name: 'air' }; }
  };
  const fleet = new FleetCongestion({ radius: 1.5, ttlMs: 5000 });
  const nav = new NavigationManager({ bot, reader, fleet, settings: { recoveryDelayMs: 0 } });
  let releaseFirst;
  let markFirst;
  const firstStarted = new Promise((resolve) => { markFirst = resolve; });
  const firstPromise = nav.navigate({ x: 10, y: 65, z: 0 }, {
    range: 0, priority: 'task', owner: 'mining', timeoutMs: 5000, attempts: 1
  }, () => {
    markFirst();
    return new Promise((resolve) => {
      releaseFirst = () => resolve({ ok: false, cancelled: true, superseded: true, error: 'superseded' });
    });
  });
  await firstStarted;

  let releaseSecond;
  let markSecond;
  const secondStarted = new Promise((resolve) => { markSecond = resolve; });
  const secondPromise = nav.navigate({ x: 20, y: 65, z: 0 }, {
    range: 0, priority: 'operator', owner: 'operator-goto', timeoutMs: 5000, attempts: 1
  }, (goal) => {
    markSecond();
    return new Promise((resolve) => {
      releaseSecond = () => { bot.position = { ...goal }; resolve({ ok: true }); };
    });
  });
  await secondStarted;
  assert.equal(nav.arbiter.current.owner, 'operator-goto');
  assert.deepEqual(nav.fleet.snapshot().active[0].position, { x: 20, y: 65, z: 0 });

  releaseFirst();
  await firstPromise;
  const claims = nav.fleet.snapshot().active;
  assert.equal(claims.length, 1, 'the replacement move must keep its fleet claim');
  assert.equal(claims[0].owner, 'A');
  assert.deepEqual(claims[0].position, { x: 20, y: 65, z: 0 });

  releaseSecond();
  const finished = await secondPromise;
  assert.equal(finished.ok, true, JSON.stringify(finished));
});

test('planner stops at its wall-clock deadline instead of the node limit', () => {
  const result = planRoute({
    reader: flatReader(),
    from: { x: 0, y: 64, z: 0 },
    to: { x: 40, y: 64, z: 40 },
    maxNodes: 100000,
    deadline: Date.now() - 1
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'time-budget');
  assert.equal(result.expanded, 0, 'the deadline is checked before the first expansion');
});

test('planner without a deadline still returns an open-ground route', () => {
  const result = planRoute({
    reader: flatReader(),
    from: { x: 0, y: 64, z: 0 },
    to: { x: 12, y: 64, z: 12 }
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 400));
  assert.ok(result.path.length > 0);
  assert.equal(result.reason, 'path');
});

test('a short arrival gets one re-path before reporting ARRIVAL_UNVERIFIED', async () => {
  const bot = { name: 'A', position: { x: 0, y: 65, z: 0 }, health: 20 };
  const reader = {
    getBlock(pos) {
      if (pos.y === 64) return { name: 'stone' };
      return { name: 'air' };
    }
  };
  const nav = new NavigationManager({ bot, reader, settings: { recoveryDelayMs: 0 } });
  let calls = 0;
  const result = await nav.navigate({ x: 5, y: 65, z: 0 }, { range: 1, timeoutMs: 5000, attempts: 1, verifyArrival: true }, async () => {
    calls++;
    // The first attempt claims success without moving: exactly the transient
    // "stopped short of home storage" case. The retry moves the bot and is
    // verified normally.
    if (calls === 2) bot.position = { x: 5, y: 65, z: 0 };
    return { ok: true, path: [], steps: 0 };
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
  assert.equal(result.arrived, true);
  assert.equal(result.attempts, 2);
  assert.equal(calls, 2);
});

test('a deterministic no-path result is not re-planned', async () => {
  const bot = { name: 'A', position: { x: 0, y: 65, z: 0 }, health: 20 };
  const reader = {
    getBlock(pos) { return pos.y === 64 ? { name: 'stone' } : { name: 'air' }; }
  };
  const nav = new NavigationManager({ bot, reader, settings: { recoveryDelayMs: 0 } });
  let calls = 0;
  const result = await nav.navigate({ x: 20, y: 65, z: 0 }, { range: 1, timeoutMs: 5000 }, async () => {
    calls++;
    return { ok: false, noPath: true, code: 'PATH_NOT_FOUND', error: 'No path to the goal!', timings: { totalMs: 120, planMs: null } };
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'PATH_NOT_FOUND');
  assert.equal(calls, 1, 'the same map must not be searched three times');
  assert.equal(result.timings.totalMs, 120);
});

test('a second task cannot steal an equal-priority movement claim, but the owner may refresh it', () => {
  const { MotionArbiter } = require('../src/navigation/arbiter');
  let now = 1000;
  const arbiter = new MotionArbiter({ now: () => now, generation: () => 7 });
  const first = arbiter.claim({ priority: 'task', owner: 'mining', timeoutMs: 5000, generation: 7 });
  assert.equal(first.ok, true);
  const blocked = arbiter.claim({ priority: 'task', owner: 'woodcutting', timeoutMs: 5000, generation: 7 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.superseded, true);
  assert.match(blocked.reason, /owned by mining/);
  assert.equal(arbiter.isCurrent(first.token), true);
  const refresh = arbiter.claim({ priority: 'task', owner: 'mining', timeoutMs: 5000, generation: 7 });
  assert.equal(refresh.ok, true, 'the same owner may refresh its own path');
  assert.equal(refresh.superseded.owner, 'mining');
  assert.equal(arbiter.isCurrent(refresh.token), true);
  const operator = arbiter.claim({ priority: 'operator', owner: 'operator-goto', timeoutMs: 5000, generation: 7 });
  assert.equal(operator.ok, true, 'operator priority still pre-empts task movement');
  now += 11000;
  assert.equal(arbiter.snapshot(), null);
});
