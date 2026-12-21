'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { TeamCoordinator } = require('../src/team/teamCoordinator');
const { ExcavationManager } = require('../src/excavate/manager');
const { ExcavationExecutor } = require('../src/excavate/executor');
const { ExcavationVerifier } = require('../src/excavate/verifier');
const { FLEET_NAMES } = require('./support/fleet');
const { BOT_NAMES } = require('../src/config');

function setup({ flat = true } = {}) {
  const world = new MockWorld({ flat, guaranteedOres: false });
  const bots = new Map();
  for (const name of FLEET_NAMES) {
    const bot = new MockBot({
      name,
      world,
      inventory: { iron_pickaxe: 1, stone_shovel: 1, torch: 32, bread: 8, iron_sword: 1 },
      position: { x: 0, y: 65, z: 0 }
    });
    bots.set(name, bot);
  }
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false });
  coordinator.enable();
  for (const [name, bot] of bots) coordinator.updateBot(name, bot.summary());
  coordinator.tick();
  const manager = new ExcavationManager({ coordinator });
  for (const [name, bot] of bots) manager.attachBot(name, bot);
  return { world, bots, coordinator, manager };
}

test('excavation requires preview + explicit confirmation', () => {
  const { world, manager } = setup();
  const preview = manager.preview({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 6, length: 6, depth: 3,
    blockAt: (p) => world.getBlock(p)
  });
  assert.equal(preview.ok, true);
  assert.match(preview.text, /EXCAVATION PLAN/);
  const refused = manager.start({ previewId: preview.previewId });
  assert.equal(refused.ok, false);
  assert.equal(refused.requiresConfirmation, true);
  const started = manager.start({ previewId: preview.previewId, confirm: true });
  assert.equal(started.ok, true);
  assert.equal(started.excavation.status, 'ACTIVE');
  assert.equal(started.excavation.tasks.length, started.plan.regions.length);
  assert.ok(started.excavation.objectiveId);
  // Assignments never overlap and supervisor is not digging by default.
  const regions = started.excavation.tasks.map((t) => t.region);
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i]; const b = regions[j];
      const overlap = a.min.x <= b.max.x && a.max.x >= b.min.x && a.min.z <= b.max.z && a.max.z >= b.min.z && a.min.y <= b.max.y && a.max.y >= b.min.y;
      assert.equal(overlap, false);
    }
  }
  assert.equal(started.excavation.supervisor, 'Bobthechicken');
  assert.ok(!started.excavation.assignments.some((a) => a.bot === 'Bobthechicken'));
});

test('protected blocks block a start until authorised', () => {
  const { world, manager } = setup();
  world.setBlock({ x: 2, y: 60, z: 2 }, 'chest');
  const preview = manager.preview({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 6, length: 6, depth: 4,
    blockAt: (p) => world.getBlock(p)
  });
  assert.equal(preview.plan.authorizationRequired, true);
  const noAuth = manager.start({ previewId: preview.previewId, confirm: true });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.requiresAuthorization, true);
  const okay = manager.start({ previewId: preview.previewId, confirm: true, authorized: true });
  assert.equal(okay.ok, true);
  assert.equal(okay.excavation.confirmations.authorized, true);
});

test('five bots cooperatively excavate a planned volume and verification passes on real blocks', async () => {
  const { world, bots, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 8, length: 8, depth: 4,
    blockAt: (p) => world.getBlock(p), confirm: true, createdBy: 'test'
  });
  assert.equal(res.ok, true);
  const exc = res.excavation;
  assert.equal(exc.tasks.length, 4);
  for (const entry of exc.tasks) {
    const botName = entry.assignedTo;
    assert.ok(botName, 'region must be assigned');
    const task = coordinator.board.getTask(entry.taskId);
    assert.ok(task);
    const result = await manager.executeTask(botName, task);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.verification.complete, true, `region ${entry.regionId}`);
  }
  const active = manager.get(res.excavation.id);
  assert.equal(active.status, 'COMPLETED');
  assert.ok(active.verification.complete);
  assert.equal(active.verification.forbiddenRemoved.length, 0);
  assert.equal(active.report.complete, true);
  assert.match(active.report.dimensions, /8 x 4 x 8/);
  const objective = coordinator.board.getObjective(exc.objectiveId);
  assert.equal(objective.status, 'COMPLETED');
  // Every region task is verified complete on the board.
  for (const entry of exc.tasks) assert.equal(coordinator.board.getTask(entry.taskId).status, 'COMPLETED');
  // Blocks are really gone.
  assert.equal(world.getBlock({ x: 3, y: 58, z: 3 }).name, 'air');
});

test('excavation pause, resume, status and stop control real executors', async () => {
  const { world, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 20, y: 58, z: 20 }, width: 6, length: 6, depth: 3,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(res.ok, true);
  const paused = manager.pause();
  assert.equal(paused.ok, true);
  assert.equal(paused.excavation.paused, true);
  const resumed = manager.resume();
  assert.equal(resumed.excavation.paused, false);
  const status = manager.status();
  assert.equal(status.ok, true);
  assert.ok(status.excavation.tasks.length >= 1);
  const stopped = manager.stop();
  assert.equal(stopped.ok, true);
  assert.equal(manager.get(res.excavation.id).status, 'STOPPED');
  assert.equal(manager.resume(res.excavation.id).ok, false);
  assert.equal(manager.pause(res.excavation.id).ok, false);
  assert.equal(manager.stop(res.excavation.id).ok, false);
  assert.equal(manager.get(res.excavation.id).status, 'STOPPED');
});

test('disconnected excavator regions are reassigned to healthy teammates', () => {
  const { coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: -20, y: 58, z: -20 }, width: 8, length: 8, depth: 2,
    blockAt: (p) => coordinator && manager && p ? manager.adapters.get('Bobthechicken').getBlock(p) : null,
    confirm: true
  });
  assert.equal(res.ok, true);
  const victim = res.excavation.assignments[0].bot;
  const before = res.excavation.assignments.map((a) => a.bot);
  const updates = manager.handleBotDisconnected(victim);
  assert.ok(updates.length >= 1);
  const after = manager.get().assignments.map((a) => a.bot);
  assert.ok(!after.includes(victim));
  assert.notDeepEqual(before, after);
});

test('foundation excavation derives its footprint from a schematic', async () => {
  const { bots, coordinator, manager } = setup();
  const schematic = {
    id: 'test_keep', name: 'Test Keep',
    dimensions: { width: 10, height: 16, length: 12 },
    foundation: { depth: 2 }
  };
  const preview = manager.preview({
    mode: 'FOUNDATION', schematic, origin: { x: 0, y: 63, z: 0 },
    blockAt: (p) => bots.get('Bobthechicken').getBlock(p),
    surfaceAt: (x, z) => bots.get('Bobthechicken').surfaceAt(x, z)
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.plan.schematicId, 'test_keep');
  const started = manager.start({ previewId: preview.previewId, confirm: true, authorized: true });
  assert.equal(started.ok, true);
  assert.match(started.plan.description.dimensions, /10 x 2 x 12/);
  const entry = started.excavation.tasks[0];
  const task = coordinator.board.getTask(entry.taskId);
  const result = await manager.executeTask(entry.assignedTo, task);
  assert.equal(result.ok, true);
  assert.equal(result.verification.complete, true);
});

test('quarry excavation verifies terraces rather than demanding the full bounding box', async () => {
  const { world, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'QUARRY', origin: { x: 0, y: 58, z: 0 }, width: 10, length: 10, depth: 6,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(res.ok, true);
  assert.ok(res.plan.volume < 10 * 10 * 6);
  for (const entry of res.excavation.tasks) {
    const task = coordinator.board.getTask(entry.taskId);
    const r = await manager.executeTask(entry.assignedTo, task);
    assert.equal(r.ok, true);
  }
  const active = manager.get(res.excavation.id);
  assert.equal(active.status, 'COMPLETED');
  // Preserved terrace walls remain outside the tier footprints (the access
  // corridor at z=0 is carved, so check a neighbouring preserved column).
  assert.notEqual(world.getBlock({ x: 0, y: 58, z: 1 }).name, 'air');
  assert.equal(world.getBlock({ x: 5, y: 58, z: 5 }).name, 'air');
});

test('stopping a paused executor keeps the stopped status', () => {
  const executor = new ExcavationExecutor({
    botName: 'Bobthechicken',
    bot: { position: { x: 0, y: 64, z: 0 }, getBlock: () => ({ name: 'air' }) },
    plan: { id: 'plan-test', options: {} },
    region: { id: 'R1', volume: 8, box: { min: { x: 0, y: 60, z: 0 }, max: { x: 1, y: 63, z: 1 } } },
    options: { progressEvery: 0 }
  });
  assert.equal(executor.options.progressEvery, 8);
  executor.pause('test');
  assert.equal(executor.status, 'paused');
  executor.stop('test stop');
  assert.equal(executor.status, 'stopped');
  assert.equal(executor.paused, false);
});

test('excavation torches are placed on the floor of a cleared cell, not floating above it', async () => {
  const world = new MockWorld({ flat: true, guaranteedOres: false });
  world.setBlock({ x: 0, y: 62, z: 0 }, 'stone');
  const bot = new MockBot({
    name: 'Bobthechicken', world, inventory: { iron_pickaxe: 1, torch: 4 },
    position: { x: 0, y: 65, z: 0 }
  });
  const executor = new ExcavationExecutor({
    botName: 'Bobthechicken', bot,
    plan: { id: 'torch-plan', options: {} },
    region: { id: 'R1', box: { min: { x: 0, y: 62, z: 0 }, max: { x: 0, y: 62, z: 0 } }, volume: 1 },
    options: { torchInterval: 1, progressEvery: 1 }
  });
  const result = await executor.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.stats.dug, 1);
  assert.equal(result.stats.torchesPlaced, 1);
  assert.equal(world.getBlock({ x: 0, y: 62, z: 0 }).name, 'torch');
  assert.notEqual(world.getBlock({ x: 0, y: 63, z: 0 }).name, 'torch');
});

test('a completed executor with an incomplete region verification fails the task for retry', async () => {
  const { coordinator, manager } = setup();
  const started = manager.start({
    mode: 'AT', origin: { x: 40, y: 58, z: 40 }, width: 4, length: 4, depth: 2,
    blockAt: () => ({ name: 'stone' }), confirm: true
  });
  assert.equal(started.ok, true);
  const entry = started.excavation.tasks[0];
  const task = coordinator.board.getTask(entry.taskId);
  const originalRun = ExcavationExecutor.prototype.run;
  // Simulate the real failure mode: the loop calls itself complete after
  // consecutive dig failures, but the independent verifier still sees blocks.
  ExcavationExecutor.prototype.run = async function fakeCompletedRun() {
    this.status = 'completed';
    return {
      bot: this.botName, region: this.region.id, status: 'completed',
      stats: { dug: 0, attempted: 0, failed: 1, lastError: 'block not removed' }
    };
  };
  try {
    const result = await manager.executeTask(entry.assignedTo || entry.bot, task);
    assert.equal(result.ok, false, 'an unverified region is not a completed excavation');
    assert.equal(result.verification.complete, false);
    const after = coordinator.board.getTask(task.id);
    assert.equal(after.status, 'PENDING', 'the task is released for a retry instead of staying ACTIVE');
    assert.equal(after.claimedBy, null);
    assert.match(after.lastError, /verification found/i);
  } finally {
    ExcavationExecutor.prototype.run = originalRun;
  }
});


test('stopping an excavation cancels every region and releases fleet ownership', () => {
  const { world, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 16, length: 16, depth: 4,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(res.ok, true);
  const exc = res.excavation;
  assert.equal(exc.tasks.length, 4);
  assert.equal(coordinator.board.stats().locks, 4);
  assert.equal(coordinator.board.stats().regions, 4);
  assert.equal(coordinator.board.stats().claims, 4);
  const owners = exc.assignments.map((a) => a.bot);
  for (const owner of owners) assert.ok(coordinator.assignments.has(owner), `${owner} should be assigned`);
  coordinator.memory.setFact('activeExcavation', { id: exc.id, bounds: res.plan.bounds });

  const stopped = manager.stop(exc.id, 'regression stop');
  assert.equal(stopped.ok, true);
  for (const entry of exc.tasks) {
    const task = coordinator.board.getTask(entry.taskId);
    assert.equal(task.status, 'CANCELLED', `task ${entry.taskId} must be cancelled`);
    assert.equal(task.claimedBy, null);
  }
  const after = coordinator.board.stats();
  assert.equal(after.locks, 0, 'no task lock may survive a stop');
  assert.equal(after.regions, 0, 'no region may survive a stop');
  assert.equal(after.claims, 0, 'no bot may still hold a stopped region');
  for (const owner of owners) {
    assert.equal(coordinator.assignments.has(owner), false, `${owner} assignment must be cleared`);
    assert.equal(coordinator.roles.get(owner), 'IDLE');
  }
  assert.equal(coordinator.memory.getFact('activeExcavation'), null);
  assert.equal(coordinator.board.getObjective(exc.objectiveId).status, 'CANCELLED');
});

test('pause, resume and stop only control executors owned by that excavation', () => {
  const { world, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(res.ok, true);
  const exc = res.excavation;
  const ownTask = exc.tasks[0].taskId;
  const calls = [];
  const fake = (name) => ({
    pause: () => calls.push(`${name}:pause`),
    resume: () => calls.push(`${name}:resume`),
    stop: () => calls.push(`${name}:stop`),
    summary: () => ({ bot: name, region: name, status: 'idle', stats: {} })
  });
  manager.executors.set(ownTask, fake('own'));
  manager.executors.set('task-from-another-excavation', fake('foreign'));

  assert.equal(manager.pause(exc.id).ok, true);
  assert.equal(manager.resume(exc.id).ok, true);
  assert.equal(manager.stop(exc.id, 'scoped stop').ok, true);
  assert.deepEqual(calls, ['own:pause', 'own:resume', 'own:stop']);
  assert.ok(manager.executors.has('task-from-another-excavation'), 'foreign executor is left alone');
});

test('executeTask refuses a task owned by another bot or already terminal', async () => {
  const { world, bots, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  const entry = res.excavation.tasks[0];
  const owner = entry.assignedTo;
  const other = FLEET_NAMES.find((name) => name !== owner && name !== 'Bobthechicken');
  const task = coordinator.board.getTask(entry.taskId);
  const target = { x: entry.region.min.x, y: entry.region.min.y, z: entry.region.min.z };
  assert.notEqual(world.getBlock(target).name, 'air');

  const claimed = coordinator.board.claim(entry.taskId, other, { force: true });
  assert.equal(claimed.ok, true);
  const refusedOwner = await manager.executeTask(owner, task);
  assert.equal(refusedOwner.ok, false);
  assert.match(refusedOwner.error, /owned by/);
  assert.equal(manager.executors.has(entry.taskId), false);
  assert.notEqual(world.getBlock(target).name, 'air', 'the stale owner must not dig');

  coordinator.board.cancel(entry.taskId, 'test terminal');
  const refusedTerminal = await manager.executeTask(other, task);
  assert.equal(refusedTerminal.ok, false);
  assert.match(refusedTerminal.error, /task is cancelled/);
  assert.notEqual(world.getBlock(target).name, 'air');

  const sibling = res.excavation.tasks[1];
  assert.equal(coordinator.board.release(sibling.taskId, sibling.assignedTo, 'test release').ok, true);
  const refusedUnclaimed = await manager.executeTask(sibling.assignedTo, coordinator.board.getTask(sibling.taskId));
  assert.equal(refusedUnclaimed.ok, false);
  assert.match(refusedUnclaimed.error, /not claimed/);
  assert.equal(manager.executors.has(sibling.taskId), false);
});

test('a paused excavation does not move or dig before resume', async () => {
  const { world, bots, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 40, y: 58, z: 40 }, width: 2, length: 2, depth: 1,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  const entry = res.excavation.tasks[0];
  const botName = entry.assignedTo;
  const bot = bots.get(botName);
  const before = { ...bot.position };
  assert.equal(manager.pause(res.excavation.id).ok, true);

  const running = manager.executeTask(botName, coordinator.board.getTask(entry.taskId));
  await new Promise((resolve) => setTimeout(resolve, 120));
  const executor = manager.executors.get(entry.taskId);
  assert.ok(executor, 'the executor should exist while paused');
  assert.equal(executor.summary().status, 'paused');
  assert.equal(executor.summary().stats.moved, 0, 'paused work must not navigate');
  assert.equal(executor.summary().stats.attempted, 0, 'paused work must not dig');
  assert.deepEqual({ x: bot.position.x, y: bot.position.y, z: bot.position.z }, before);

  manager.resume(res.excavation.id);
  const result = await running;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executor.status, 'completed');
  assert.equal(result.verification.complete, true);
  assert.ok(result.executor.stats.moved > 0, 'resumed work navigates');
  // The shared access staircase may clear this one-block region before the
  // layer walk reaches it, so count the verified world change rather than
  // insisting the dig came from the loop.
  assert.equal(world.getBlock(entry.region.min).name, 'air');
  assert.ok(result.executor.stats.dug + result.executor.stats.skippedAir > 0);
});

test('a thrown region verifier fails and retries instead of wedging the claim', async () => {
  const { world, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 50, y: 58, z: 50 }, width: 2, length: 2, depth: 1,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  const entry = res.excavation.tasks[0];
  const botName = entry.assignedTo;
  const task = coordinator.board.getTask(entry.taskId);
  const original = ExcavationVerifier.prototype.verifyRegion;
  ExcavationVerifier.prototype.verifyRegion = () => { throw new Error('chunk unloaded'); };
  let result;
  try {
    result = await manager.executeTask(botName, task);
  } finally {
    ExcavationVerifier.prototype.verifyRegion = original;
  }
  assert.equal(result.ok, false);
  assert.match(result.error, /verification failed: chunk unloaded/);
  assert.equal(result.verification, null);
  const after = coordinator.board.getTask(entry.taskId);
  assert.equal(after.status, 'PENDING');
  assert.equal(after.claimedBy, null);
  assert.match(after.lastError, /chunk unloaded/);
  assert.equal(coordinator.assignments.has(botName), false);
  // This region released its own task lock and spatial reservation; the three
  // sibling regions of the same excavation are still legitimately claimed.
  assert.equal(coordinator.board.stats().locks, 3);
  assert.equal(coordinator.board.stats().regions, 3);
});


test('a completion whose ownership changed is rejected, not reported as success', async () => {
  const { world, coordinator, manager } = setup();
  const res = manager.start({
    mode: 'AT', origin: { x: 60, y: 58, z: 60 }, width: 2, length: 2, depth: 1,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  const entry = res.excavation.tasks[0];
  const owner = entry.assignedTo;
  const other = FLEET_NAMES.find((name) => name !== owner && name !== 'Bobthechicken');
  const task = coordinator.board.getTask(entry.taskId);
  const originalRun = ExcavationExecutor.prototype.run;
  const originalVerify = ExcavationVerifier.prototype.verifyRegion;
  ExcavationExecutor.prototype.run = async function fakeRunWithLostClaim() {
    // Simulate a long dig during which the claim is preempted and the region
    // nevertheless reads as empty when this executor finishes.
    this.taskBoard.claim(this.plan.taskId, other, { force: true });
    this.status = 'completed';
    return { bot: this.botName, region: this.region.id, status: 'completed', stats: { dug: 1, attempted: 1, failed: 0 } };
  };
  ExcavationVerifier.prototype.verifyRegion = () => ({ complete: true, remaining: 0, checked: 1, sampled: false });
  let result;
  try {
    result = await manager.executeTask(owner, task);
  } finally {
    ExcavationExecutor.prototype.run = originalRun;
    ExcavationVerifier.prototype.verifyRegion = originalVerify;
  }
  assert.equal(result.ok, false);
  assert.match(result.error, /completion rejected: not owner/);
  const after = coordinator.board.getTask(entry.taskId);
  assert.equal(after.claimedBy, other, 'the preempting owner keeps the task');
  assert.notEqual(after.status, 'COMPLETED', 'a stale executor cannot complete another bot task');
  assert.equal(coordinator.assignments.has(owner), false, 'the stale assignment is cleared');
});

test('a second active excavation is refused instead of overwriting bot assignments', () => {
  const { world, coordinator, manager } = setup();
  const first = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 8, length: 8, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(first.ok, true);
  const owners = [...coordinator.assignments.entries()].map(([bot, assignment]) => [bot, assignment.taskId]);
  const second = manager.start({
    mode: 'AT', origin: { x: 40, y: 58, z: 40 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'EXCAVATION_ACTIVE');
  assert.match(second.error, /stop it before starting another/);
  assert.deepEqual([...coordinator.assignments.entries()].map(([bot, assignment]) => [bot, assignment.taskId]), owners);
  for (const entry of first.excavation.tasks) {
    assert.equal(coordinator.board.getTask(entry.taskId).status, 'ACTIVE');
  }
  assert.equal(manager.get().id, first.excavation.id);
});

test('a plan records its dimension and refuses a worker standing in another world', async () => {
  const { world, bots, coordinator, manager } = setup();
  const started = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 8, length: 8, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(started.ok, true);
  assert.equal(started.excavation.dimension, 'overworld');
  assert.ok(started.excavation.sourceBot);
  const entry = started.excavation.tasks[0];
  const bot = bots.get(entry.assignedTo);
  bot.dimension = 'nether';
  const task = coordinator.board.getTask(entry.taskId);
  const result = await manager.executeTask(entry.assignedTo, task);
  assert.equal(result.ok, false);
  assert.match(result.error, /is in nether, excavation is in overworld/);
  assert.equal(manager.executors.size, 0);
  assert.equal(coordinator.board.getTask(entry.taskId).status, 'ACTIVE');
});

test('whole-site verification prefers a bot in the excavation dimension', () => {
  const { world, coordinator, manager } = setup();
  const started = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(started.ok, true);
  for (const entry of started.excavation.tasks) {
    const task = coordinator.board.getTask(entry.taskId);
    coordinator.board.updateProgress(task.id, { current: task.units.target, target: task.units.target });
    const completed = coordinator.board.complete(task.id, { by: task.claimedBy, verified: true });
    assert.equal(completed.ok, true, JSON.stringify(completed));
  }
  manager.adapters.clear();
  manager.attachBot('wrong-dimension', {
    dimension: 'nether',
    getBlock: () => { throw new Error('verification read the wrong dimension'); }
  });
  manager.attachBot('right-dimension', {
    dimension: 'overworld',
    getBlock: () => ({ name: 'air', boundingBox: 'empty' })
  });
  const exc = manager.get(started.excavation.id);
  manager._maybeFinish(exc);
  assert.equal(exc.status, 'COMPLETED');
  assert.equal(exc.verification.complete, true);
  assert.equal(exc.report.complete, true);
});

test('manual verification refuses to read through a bot in the wrong dimension', () => {
  const { world, manager } = setup();
  const started = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(started.ok, true);
  manager.adapters.clear();
  manager.attachBot('nether-only', { dimension: 'nether', getBlock: () => ({ name: 'air' }) });
  const result = manager.verify(started.excavation.id);
  assert.equal(result.ok, false);
  assert.match(result.error, /no attached bot in overworld/);
});

test('an INCOMPLETE site does not wedge every future excavation start', () => {
  const { world, coordinator, manager } = setup();
  // Both starts share a timestamp: `get()` must still pick the newer one by
  // sequence instead of relying on Map insertion order.
  manager.now = () => 1000;
  const first = manager.start({
    mode: 'AT', origin: { x: 0, y: 58, z: 0 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(first.ok, true);
  for (const entry of first.excavation.tasks) {
    const task = coordinator.board.getTask(entry.taskId);
    coordinator.board.updateProgress(task.id, { current: task.units.target, target: task.units.target });
    const completed = coordinator.board.complete(task.id, { by: task.claimedBy, verified: true });
    assert.equal(completed.ok, true, JSON.stringify(completed));
    coordinator.clearAssignment(task.claimedBy);
  }
  manager.adapters.clear();
  const exc = manager.get(first.excavation.id);
  manager._maybeFinish(exc);
  assert.equal(exc.status, 'INCOMPLETE');
  const second = manager.start({
    mode: 'AT', origin: { x: 20, y: 58, z: 20 }, width: 4, length: 4, depth: 2,
    blockAt: (p) => world.getBlock(p), confirm: true
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.notEqual(second.excavation.id, first.excavation.id);
  assert.ok(second.excavation.sequence > first.excavation.sequence);
  assert.equal(manager.get().id, second.excavation.id);
});
