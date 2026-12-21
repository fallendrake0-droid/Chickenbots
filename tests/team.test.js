'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { BOT_NAMES } = require('../src/config');
const { FLEET_NAMES } = require('./support/fleet');
const { TeamMemory } = require('../src/team/teamMemory');
const { TaskBoard } = require('../src/team/taskBoard');
const { scoreTaskForBot, assignBotsToTasks } = require('../src/team/allocation');
const { ResourceLedger } = require('../src/team/resourceLedger');
const { Leadership } = require('../src/team/leadership');
const { computeSlots, separation, slotOffsets } = require('../src/team/formations');
const { EmergencyManager, classifyEmergency } = require('../src/team/emergencies');
const { TeamCoordinator } = require('../src/team/teamCoordinator');
const { createSurvivalBasePlan, createCollectPlan, splitQuota } = require('../src/team/plans');

function clock(start = 1000000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('bot identities are exact and frozen', () => {
  // The shipped roster is a single account; multi-bot cooperation below is
  // exercised through an explicit test fleet.
  assert.deepEqual([...BOT_NAMES], ['Bobthechicken']);
  assert.deepEqual([...FLEET_NAMES], ['Bobthechicken', '10101000', '01010100', '11001100', '00110000']);
  assert.throws(() => BOT_NAMES.push('extra'));
});

test('shared memory requires attribution, position and valid type', () => {
  const c = clock();
  const mem = new TeamMemory({ now: c.now, defaultTtlMs: 1000, botNames: FLEET_NAMES });
  assert.equal(mem.observe({ type: 'ORE_DEPOSIT', position: { x: 1, y: 2, z: 3 } }).ok, false);
  assert.equal(mem.observe({ type: 'ORE_DEPOSIT', reportedBy: '10101000' }).ok, false);
  assert.equal(mem.observe({ type: 'NOT_A_TYPE', reportedBy: '10101000', position: { x: 0, y: 0, z: 0 } }).ok, false);
  const res = mem.observe({ type: 'ORE_DEPOSIT', reportedBy: '10101000', position: { x: 10, y: 24, z: -8 }, resource: 'iron_ore', confidence: 0.98 });
  assert.equal(res.ok, true);
  assert.equal(res.observation.reportedBy, '10101000');
  assert.equal(res.observation.confidence, 0.98);
});

test('shared memory expires observations and merges duplicates', () => {
  const c = clock();
  const mem = new TeamMemory({ now: c.now, defaultTtlMs: 5000, botNames: FLEET_NAMES });
  mem.observe({ type: 'TREE', reportedBy: '10101000', position: { x: 5, y: 64, z: 5 }, resource: 'oak_log', confidence: 0.5 });
  const dup = mem.observe({ type: 'TREE', reportedBy: '01010100', position: { x: 5, y: 64, z: 5 }, resource: 'oak_log', confidence: 0.9 });
  assert.equal(dup.updated, true);
  assert.equal(mem.query({ type: 'TREE' }).length, 1);
  assert.equal(mem.query({ type: 'TREE' })[0].reportedBy, '01010100');
  c.advance(6000);
  assert.equal(mem.query({ type: 'TREE' }).length, 0);
  assert.equal(mem.query({ type: 'TREE', includeExpired: true }).length, 1);
});

test('stale shared observations are rejected before travel', async () => {
  const mem = new TeamMemory({ botNames: FLEET_NAMES });
  const { observation } = mem.observe({ type: 'ORE_DEPOSIT', reportedBy: '10101000', position: { x: 0, y: 12, z: 0 }, resource: 'diamond_ore' });
  const bad = await mem.verify(observation.id, () => false);
  assert.equal(bad.ok, false);
  assert.equal(mem.get(observation.id).status, 'STALE');
  const good = mem.observe({ type: 'ORE_DEPOSIT', reportedBy: '10101000', position: { x: 1, y: 12, z: 0 }, resource: 'diamond_ore' });
  assert.equal((await mem.verify(good.observation.id, () => true)).ok, true);
});

test('task claims prevent duplicate work and honour locks/regions', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now });
  const obj = board.createObjective({ title: 'Test' });
  const { task } = board.addTask({ objectiveId: obj.id, type: 'MINE_ORE', params: { ore: 'iron_ore' }, units: { target: 10 }, lockKeys: ['ore:10,20,30'] });
  assert.equal(board.claim(task.id, '10101000').ok, true);
  const second = board.claim(task.id, '01010100');
  assert.equal(second.ok, false);
  assert.equal(second.heldBy, '10101000');
  assert.equal(board.claim(task.id, '01010100', { force: true }).ok, true);
  assert.equal(board.getTask(task.id).claimedBy, '01010100');
  assert.equal(board.locksHeldBy('10101000').length, 0);
});

test('heartbeat renews a task-held resource lock, not only the synthetic task lock', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now, lockTtlMs: 100, claimTtlMs: 1000 });
  const { task } = board.addTask({ type: 'MINE_ORE', lockKeys: ['ore:10,20,30'] });
  assert.equal(board.claim(task.id, '10101000').ok, true);
  const resource = board.locks.get('ore:10,20,30');
  assert.equal(resource.taskId, task.id);
  const firstExpiry = resource.expiresAt;
  c.advance(80);
  assert.equal(board.heartbeat(task.id, '10101000'), true);
  assert.ok(resource.expiresAt > firstExpiry, 'heartbeat must extend the resource lock');
  c.advance(50);
  assert.equal(board.isLocked('ore:10,20,30'), true);
});

test('an expired reentrant lock is released instead of leaking forever', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now, lockTtlMs: 10 });
  assert.equal(board.acquireLock('resource:wood', '10101000', { taskId: 't1' }).ok, true);
  assert.equal(board.acquireLock('resource:wood', '10101000', { taskId: 't1' }).reentrant, true);
  assert.equal(board.locks.get('resource:wood').reentrant, 2);
  c.advance(11);
  board.expire();
  assert.equal(board.isLocked('resource:wood'), false);
});

test('task claims expire and become claimable again', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now, claimTtlMs: 1000 });
  const obj = board.createObjective({ title: 'T' });
  const { task } = board.addTask({ objectiveId: obj.id, type: 'CHOP_WOOD' });
  board.claim(task.id, '10101000');
  c.advance(1500);
  const expired = board.expire();
  assert.equal(expired.length, 1);
  assert.equal(board.getTask(task.id).status, 'PENDING');
  assert.equal(board.claim(task.id, '01010100').ok, true);
});

test('re-claiming after the lease expired renews ownership instead of returning a dead lease', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now, claimTtlMs: 1000 });
  const { task } = board.addTask({ type: 'MINE_ORE' });
  assert.equal(board.claim(task.id, '10101000').ok, true);
  c.advance(1500);
  const again = board.claim(task.id, '10101000');
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(again.renewed, true);
  assert.ok(board.getTask(task.id).claimExpiresAt > c.now(), 'the returned claim must have a live lease');
  assert.equal(board.expire().length, 0, 'the renewed claim must not be expired by the next sweep');
  assert.equal(board.getTask(task.id).claimedBy, '10101000');
});

test('late progress cannot rewrite terminal task units', () => {
  const board = new TaskBoard();
  const { task } = board.addTask({ type: 'MINE_ORE', units: { current: 0, target: 3 } });
  board.claim(task.id, '10101000');
  board.updateProgress(task.id, { current: 3 });
  assert.equal(board.complete(task.id, { by: '10101000', verified: true }).ok, true);
  board.updateProgress(task.id, { current: 0, target: 10 });
  assert.equal(board.getTask(task.id).units.current, 3);
  assert.equal(board.getTask(task.id).units.target, 3);
  const cancelled = board.addTask({ type: 'CHOP_WOOD' }).task;
  board.claim(cancelled.id, '01010100');
  assert.equal(board.cancel(cancelled.id, 'test').ok, true);
  board.updateProgress(cancelled.id, { current: 1, target: 5 });
  assert.equal(board.getTask(cancelled.id).units.current, 0);
  assert.equal(board.getTask(cancelled.id).units.target, 1);
});

test('dependencies gate task claims and objective progress follows real units', () => {
  const board = new TaskBoard();
  const obj = board.createObjective({ title: 'Base', progress: { current: 0, target: 2, unit: 'tasks' } });
  const a = board.addTask({ objectiveId: obj.id, type: 'FIND_SITE', units: { target: 1 } }).task;
  const b = board.addTask({ objectiveId: obj.id, type: 'BUILD_PHASE', dependsOn: [a.id], units: { target: 5 } }).task;
  assert.equal(board.claim(b.id, '10101000').ok, false);
  board.claim(a.id, '10101000');
  assert.equal(board.complete(a.id, { by: '10101000', verified: true }).ok, true);
  assert.equal(board.claim(b.id, '10101000').ok, true);
  board.start(b.id, '10101000');
  board.updateProgress(b.id, { current: 5 });
  assert.equal(board.getObjective(obj.id).progress.current, 6);
  assert.equal(board.complete(b.id, { by: '10101000', verified: false }).ok, false);
  assert.equal(board.complete(b.id, { by: '10101000', verified: true }).ok, true);
  assert.equal(board.getObjective(obj.id).status, 'COMPLETED');
});

test('terminal tasks cannot be resurrected by a late fail or cancel', () => {
  const board = new TaskBoard();
  const { task } = board.addTask({ type: 'MINE_ORE' });
  assert.equal(board.claim(task.id, '10101000').ok, true);
  assert.equal(board.complete(task.id, { by: '10101000', verified: true }).ok, true);
  assert.equal(board.complete(task.id, { by: '10101000', verified: true }).already, true);
  assert.equal(board.fail(task.id, 'late failure', { by: '10101000' }).ok, false);
  assert.equal(board.cancel(task.id, 'late cancel').ok, false);
  assert.equal(board.getTask(task.id).status, 'COMPLETED');
});

test('completed tasks reject restart/heartbeat and non-finite progress', () => {
  const board = new TaskBoard();
  const { task } = board.addTask({ type: 'MINE_ORE', units: { target: 5 } });
  board.claim(task.id, '10101000');
  board.start(task.id, '10101000');
  assert.equal(board.updateProgress(task.id, { current: Number.NaN }), null);
  assert.equal(board.updateProgress(task.id, { target: Infinity }), null);
  const underTarget = board.complete(task.id, { by: '10101000', verified: true });
  assert.equal(underTarget.ok, false);
  assert.match(underTarget.error, /below the unit target/);
  board.updateProgress(task.id, { current: 5 });
  assert.equal(board.complete(task.id, { by: '10101000', verified: true }).ok, true);
  assert.equal(board.start(task.id, '10101000').ok, false);
  assert.equal(board.heartbeat(task.id, '10101000'), false);
  assert.equal(board.claim(task.id, '10101000').ok, false);
});

test('spatial reservations stop overlapping excavation regions', () => {
  const board = new TaskBoard();
  const boxA = { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 8, z: 15 } };
  const boxB = { min: { x: 8, y: 0, z: 0 }, max: { x: 24, y: 8, z: 15 } };
  assert.equal(board.reserveRegion('10101000', boxA).ok, true);
  const conflict = board.reserveRegion('01010100', boxB);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict.owner, '10101000');
  assert.equal(board.reserveRegion('01010100', { min: { x: 16, y: 0, z: 0 }, max: { x: 31, y: 8, z: 15 } }).ok, true);
});

test('dependency deadlocks are detected and broken by preemption', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now });
  const obj = board.createObjective({ title: 'cycle' });
  const t1 = board.addTask({ objectiveId: obj.id, type: 'BUILD_PHASE', priority: 10 }).task;
  const t2 = board.addTask({ objectiveId: obj.id, type: 'BUILD_PHASE', priority: 90 }).task;
  // Manually create a circular dependency (as a planner bug recovery case).
  board.claim(t1.id, '10101000');
  board.claim(t2.id, '01010100');
  t1.dependsOn = [t2.id];
  t2.dependsOn = [t1.id];
  const cycles = board.detectDeadlocks();
  assert.ok(cycles.length >= 1);
  const resolved = board.resolveDeadlocks();
  assert.ok(resolved.length >= 1);
  assert.equal(board.getTask(resolved[0].taskId).claimedBy, null);
});

test('an expired lock does not retain its waiters', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now, lockTtlMs: 100 });
  assert.equal(board.acquireLock('chest:stale', '10101000').ok, true);
  assert.equal(board.acquireLock('chest:stale', '01010100').ok, false);
  assert.equal(board.waiters.get('chest:stale').has('01010100'), true);
  c.advance(150);
  board.expire();
  assert.equal(board.isLocked('chest:stale'), false);
  assert.equal(board.waiters.has('chest:stale'), false, 'an expired holder has no waiter relationship left');
});

test('mutual lock waits are detected as deadlocks', () => {
  const board = new TaskBoard();
  assert.equal(board.acquireLock('chest:1', '10101000').ok, true);
  assert.equal(board.acquireLock('chest:2', '01010100').ok, true);
  // A single wait is not a deadlock.
  assert.equal(board.acquireLock('chest:1', '01010100').ok, false);
  assert.equal(board.detectDeadlocks().length, 0);
  // Mutual wait is a deadlock.
  assert.equal(board.acquireLock('chest:2', '10101000').ok, false);
  const cycles = board.detectDeadlocks();
  assert.ok(cycles.length >= 1);
  board.releaseLock('chest:1', '10101000');
  board.releaseLock('chest:2', '01010100');
  assert.equal(board.acquireLock('chest:1', '01010100').ok, true);
});

test('allocation prefers equipped, healthy, close bots', () => {
  const task = { id: 't1', type: 'MINE_ORE', priority: 80, requires: { tool: 'pickaxe', tier: 3 }, params: { position: { x: 0, y: 20, z: 0 } } };
  const miner = { name: '10101000', position: { x: 4, y: 20, z: 0 }, health: 20, food: 20, equipment: { pickaxe: 4 }, inventory: {}, capabilities: ['mine'] };
  const woodcutter = { name: '01010100', position: { x: 4, y: 20, z: 0 }, health: 20, food: 20, equipment: { pickaxe: 0 }, inventory: { stone_axe: 1 }, capabilities: ['chop'] };
  const injured = { name: '11001100', position: { x: 1, y: 20, z: 0 }, health: 5, food: 20, equipment: { pickaxe: 3 }, inventory: {}, capabilities: ['mine'] };
  const a = scoreTaskForBot(task, miner);
  const b = scoreTaskForBot(task, woodcutter);
  const d = scoreTaskForBot(task, injured);
  assert.ok(a.score > b.score);
  assert.ok(a.score > d.score);
  const assigned = assignBotsToTasks([task], [woodcutter, miner, injured]);
  assert.equal(assigned[0].bot, '10101000');
});

test('allocation refuses disconnected and dying bots', () => {
  const task = { id: 't', type: 'CHOP_WOOD', priority: 50 };
  assert.equal(scoreTaskForBot(task, { name: 'x', connected: false }).score, -Infinity);
  assert.equal(scoreTaskForBot(task, { name: 'y', spawned: false }).score, -Infinity);
  assert.ok(scoreTaskForBot(task, { name: 'z', health: 2, food: 2, inventory: {} }).score < 0);
});

test('completed work feeds the scoring variety history instead of a dead field', () => {
  const c = clock();
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false, now: c.now });
  coordinator.enable();
  const name = '01010100';
  for (const botName of FLEET_NAMES) {
    coordinator.updateBot(botName, {
      connected: true, spawned: true, health: 20, food: 20,
      position: { x: 0, y: 64, z: 0 }, inventory: { bread: 5 },
      equipment: { sword: 1, armor: 0 }, capabilities: ['mine']
    });
  }
  const task = coordinator.board.addTask({ type: 'MINE_ORE', units: { target: 4 } }).task;
  assert.equal(coordinator.assignTask(name, task.id).ok, true);
  coordinator.clearAssignment(name, { completed: true });
  const row = coordinator.getState().bots.find((bot) => bot.name === name);
  assert.deepEqual(row.recentTaskTypes, ['MINE_ORE']);
  const active = coordinator.activeBots().find((bot) => bot.name === name);
  assert.deepEqual(active.recentTaskTypes, ['MINE_ORE'], 'the allocator must receive the history');
  const other = coordinator.activeBots().find((bot) => bot.name === '11001100');
  const scoreTask = { type: 'MINE_ORE', priority: 50, units: { target: 4 }, requires: {}, metadata: {} };
  assert.ok(scoreTaskForBot(scoreTask, active).score < scoreTaskForBot(scoreTask, other).score,
    'recently repeated work must score lower than fresh work');
});

test('resource ledger tracks real inventories, reserves and shortages', () => {
  const ledger = new ResourceLedger({ reserves: { oak_log: 128, iron_ingot: 32, food: 64 } });
  ledger.updateBotInventory('10101000', { oak_log: 100, iron_ingot: 8, bread: 10 });
  ledger.updateBotInventory('01010100', { oak_log: 100, iron_ingot: 8, cooked_beef: 5 });
  ledger.updateStorage('home-chest', { position: { x: 0, y: 64, z: 0 }, counts: { oak_log: 112, iron_ingot: 16, bread: 20 } });
  assert.equal(ledger.total('oak_log'), 312);
  assert.equal(ledger.total('food'), 35);
  const res = ledger.reserve('oak_log', 240, { purpose: 'walls', owner: 'builder' });
  assert.equal(res.ok, true);
  assert.equal(ledger.available('oak_log'), 72);
  assert.equal(ledger.reserve('oak_log', 100).ok, false);
  const shortages = ledger.shortages();
  assert.equal(ledger.total('iron_ingot'), 32);
  assert.ok(!shortages.find((s) => s.item === 'iron_ingot')); // 32/32 is met
  ledger.setReserveTarget('iron_ingot', 64);
  assert.ok(ledger.shortages().find((s) => s.item === 'iron_ingot'));
  assert.ok(shortages.find((s) => s.item === 'food'));
  const rows = ledger.summary();
  assert.equal(rows.find((r) => r.item === 'oak_log').status, 'DEFICIT');
});

test('resource commits are capped at the reservation and cannot run after release', () => {
  const ledger = new ResourceLedger({ reserves: {} });
  ledger.updateBotInventory('10101000', { oak_log: 10 });
  const { reservation } = ledger.reserve('oak_log', 4, { purpose: 'walls', owner: 'builder' });
  const over = ledger.commit(reservation.id, 10);
  assert.equal(over.ok, true);
  assert.equal(over.committed, 4);
  assert.equal(over.excess, 6);
  assert.equal(over.reservation.remaining, 0);
  assert.equal(ledger.commit(reservation.id, 1).ok, false);
  assert.equal(ledger.available('oak_log'), 10);
});

test('reservation retention stays bounded when every active slot is in use', () => {
  const ledger = new ResourceLedger({ reserves: {}, maxInactiveReservations: 100 });
  ledger.updateBotInventory('10101000', { stone: 1000 });
  const active = [];
  for (let i = 0; i < 100; i++) {
    const reserved = ledger.reserve('stone', 1, { owner: `task-${i}` });
    assert.equal(reserved.ok, true, `reservation ${i} should fit`);
    active.push(reserved.reservation);
  }
  for (let i = 0; i < 5; i++) {
    const extra = ledger.reserve('stone', 1, { owner: `churn-${i}` });
    assert.equal(extra.ok, true);
    ledger.release(extra.reservation.id);
    assert.equal(ledger.reservations.length, 100, 'released rows must not grow past the cap');
  }
  assert.equal(ledger.reservations.filter((r) => r.active).length, 100);
});

test('releasing an owner trims the reservations it just made inactive', () => {
  const ledger = new ResourceLedger({ reserves: {}, maxInactiveReservations: 100 });
  ledger.updateBotInventory('10101000', { stone: 200 });
  for (let i = 0; i < 101; i++) {
    assert.equal(ledger.reserve('stone', 1, { owner: 'miner' }).ok, true);
  }
  assert.equal(ledger.reservations.length, 101);
  assert.equal(ledger.releaseOwner('miner'), 101);
  assert.equal(ledger.reservations.length, 100, 'owner release must apply the retention cap too');
  assert.equal(ledger.reservations.filter((r) => r.active).length, 0);
});

test('transfer plans move real items from donor bots only', () => {
  const ledger = new ResourceLedger({ reserves: {} });
  const donors = [
    { name: '10101000', counts: { bread: 20 }, distance: 3 },
    { name: '01010100', counts: { bread: 4 }, distance: 10 },
    { name: '00110000', counts: { bread: 0 }, distance: 1 }
  ];
  const { plan, fulfilled, remaining } = ledger.transferPlan('food', 16, donors, '11001100');
  assert.equal(fulfilled, 16);
  assert.equal(remaining, 0);
  assert.deepEqual(plan[0], { from: '10101000', to: '11001100', item: 'food', count: 16 });
});

test('protected/junk decisions never drop valuable items', () => {
  const ledger = new ResourceLedger();
  const counts = { diamond: 3, diamond_pickaxe: 1, bread: 10, dirt: 64, gravel: 64, cobblestone: 64, emerald: 2 };
  const junk = ledger.junkCandidates(counts, 3).map((j) => j.name);
  assert.ok(!junk.includes('diamond'));
  assert.ok(!junk.includes('bread'));
  assert.ok(!junk.includes('diamond_pickaxe'));
  assert.equal(junk.length, 3);
});

test('leadership keeps the preferred bot, then elects a successor', () => {
  const lead = new Leadership({ preferred: 'Bobthechicken', order: FLEET_NAMES });
  const states = FLEET_NAMES.map((name) => ({ name, connected: true, spawned: true, health: 20, food: 20 }));
  assert.equal(lead.update(states).leader, 'Bobthechicken');
  assert.equal(lead.update(states).leader, 'Bobthechicken');
  assert.equal(lead.update(states.filter((s) => s.name !== 'Bobthechicken')).leader, '10101000');
  assert.equal(lead.update(states.filter((s) => !['Bobthechicken', '10101000'].includes(s.name))).leader, '01010100');
  assert.equal(lead.update(states.map((s) => ({ ...s, connected: false }))).leader, null);
});

test('leadership never elects a dead or unspawned bot', () => {
  const lead = new Leadership({ preferred: 'Bobthechicken', order: FLEET_NAMES });
  const res = lead.update([
    { name: 'Bobthechicken', connected: true, spawned: false, health: 20 },
    { name: '10101000', connected: true, spawned: true, health: 1 },
    { name: '01010100', connected: true, spawned: true, health: 0 }
  ]);
  assert.equal(res.leader, '10101000');
});

test('formation slots are unique and separation avoids stacking', () => {
  const positions = {};
  for (const name of FLEET_NAMES) positions[name] = { x: 0, z: 0 };
  const slots = computeSlots({ leader: 'Bobthechicken', members: FLEET_NAMES, formation: 'DEFENSIVE', heading: 0, positions });
  const unique = new Set(slots.slots.map((s) => `${s.position.x},${s.position.z}`));
  assert.equal(unique.size, FLEET_NAMES.length);
  assert.equal(slots.slots[0].name, 'Bobthechicken');
  const seps = separation(positions, { minDistance: 2 });
  assert.ok(Object.values(seps).some((v) => v.x !== 0 || v.z !== 0));
  for (const formation of ['FOLLOW', 'COMPACT', 'EXPLORATION', 'MINING', 'BUILDING', 'RETREAT', 'REGROUP']) {
    const s = computeSlots({ leader: FLEET_NAMES[0], members: FLEET_NAMES, formation, positions });
    assert.equal(s.slots.length, FLEET_NAMES.length, formation);
    assert.equal(new Set(s.slots.map((x) => `${x.position.x},${x.position.z}`)).size, FLEET_NAMES.length, formation);
  }
});

test('emergency classification covers lava, falls, starvation and swarms', () => {
  const base = { name: '10101000', connected: true, spawned: true, health: 20, food: 20 };
  assert.equal(classifyEmergency({ ...base, inLava: true })[0].severity, 'CRITICAL');
  assert.equal(classifyEmergency({ ...base, fallDistance: 20, velocity: { y: -1.2 } })[0].action, 'CLUTCH');
  assert.equal(classifyEmergency({ ...base, food: 0 })[0].kind, 'STARVATION');
  assert.equal(classifyEmergency({ ...base, threats: 4, nearestThreatDistance: 6 })[0].kind, 'SWARM');
  assert.equal(classifyEmergency({ ...base, health: 3 })[0].kind, 'LOW_HEALTH');
  assert.deepEqual(classifyEmergency({ ...base }), []);
});

test('an emergency loses telemetry as UNCONFIRMED, never as confirmed safe', () => {
  let now = 0;
  const em = new EmergencyManager({ now: () => now, ttlMs: 1000 });
  em.report({ name: '10101000', connected: true, spawned: true, health: 3, food: 20, position: { x: 0, y: 64, z: 0 } });
  const emergency = em.active()[0];
  now = 2000;
  const resolved = em.refresh([]);
  assert.deepEqual(resolved, [emergency.id]);
  assert.equal(em.get(emergency.id).status, 'UNCONFIRMED');
  assert.equal(em.get(emergency.id).resolution.confirmedSafe, false);
  assert.match(em.get(emergency.id).resolution.reason, /outcome unknown/i);
});

test('a disconnected victim does not keep an emergency ACTIVE forever', () => {
  let now = 0;
  const em = new EmergencyManager({ now: () => now, ttlMs: 1000 });
  em.report({ name: '10101000', connected: true, spawned: true, health: 3, food: 20, position: { x: 0, y: 64, z: 0 } });
  const emergency = em.active()[0];
  const disconnected = { name: '10101000', connected: false, spawned: false, health: 0, food: 0 };
  now = 500;
  assert.deepEqual(em.refresh([disconnected]), [], 'the TTL must still give a reconnect a chance');
  assert.equal(em.get(emergency.id).status, 'ACTIVE');
  now = 2000;
  assert.deepEqual(em.refresh([disconnected]), [emergency.id]);
  assert.equal(em.get(emergency.id).status, 'UNCONFIRMED');
  assert.equal(em.get(emergency.id).resolution.confirmedSafe, false);
  assert.match(em.get(emergency.id).resolution.reason, /disconnected|outcome unknown/i);
});

test('rescue plans do not send the whole team into danger', () => {
  const em = new EmergencyManager();
  const victim = { name: '10101000', health: 4, food: 10, position: { x: 0, y: 20, z: 0 } };
  em.report(victim);
  const active = em.active();
  assert.equal(active.length, 1);
  const states = [victim, ...FLEET_NAMES.slice(1).map((name, i) => ({
    name, connected: true, spawned: true, health: 18, food: 18, position: { x: i + 1, y: 20, z: 0 }, equipment: { sword: 2 }, armor: 4, inventory: { bread: 10 }
  }))];
  const plan = em.planRescue(active[0], states, { teamSize: 5 });
  assert.ok(plan.responders.length <= 2);
  assert.ok(!plan.responders.some((r) => r.name === victim.name));
  const swarm = { name: '01010100', health: 12, food: 15, threats: 6, nearestThreatDistance: 5, position: { x: 0, y: 20, z: 0 } };
  em.report(swarm);
  const swarmEm = em.byBot('01010100').find((e) => e.kind === 'SWARM');
  const weak = states.map((s) => ({ ...s, health: 15, armor: 0 }));
  const weakPlan = em.planRescue(swarmEm, weak, { teamSize: 5 });
  assert.equal(weakPlan.strategy, 'REGROUP_AND_RETREAT');
  assert.equal(weakPlan.responders.length, 0);
  assert.ok(weakPlan.withholdReason);
});

test('survival base plan has real dependencies and quotas', () => {
  const board = new TaskBoard();
  const plan = createSurvivalBasePlan(board, { botNames: FLEET_NAMES });
  assert.equal(plan.created, true);
  const tasks = board.listTasks({ objectiveId: plan.objective.id });
  assert.ok(tasks.length >= 10);
  const woodTasks = tasks.filter((t) => t.type === 'CHOP_WOOD');
  assert.equal(woodTasks.reduce((s, t) => s + t.units.target, 0), 256);
  const foundation = tasks.find((t) => t.params.phase === 'FOUNDATION');
  assert.ok(foundation.dependsOn.length >= 2);
  const again = createSurvivalBasePlan(board, { botNames: FLEET_NAMES });
  assert.equal(again.created, false);
  assert.deepEqual(splitQuota(256, 4), [64, 64, 64, 64]);
  assert.deepEqual(splitQuota(10, 4), [3, 3, 2, 2]);
  assert.deepEqual(splitQuota(10, 0), [10]);
  assert.deepEqual(splitQuota(10, -2), [10]);
  assert.deepEqual(splitQuota(-5, 2), [0, 0]);
  assert.equal(splitQuota(10, 99999).reduce((sum, n) => sum + n, 0), 10);
});

test('collect plan splits work between four bots', () => {
  const board = new TaskBoard();
  const plan = createCollectPlan(board, { resource: 'iron_ore', count: 128, method: 'mine', parts: 4 });
  assert.equal(plan.ok, true);
  assert.equal(plan.tasks.length, 4);
  assert.equal(plan.tasks.reduce((s, t) => s + t.units.target, 0), 128);
});

test('planning is opt-in and can be toggled without deleting existing work', () => {
  const c = clock();
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, now: c.now });
  coordinator.enable();
  coordinator.tick();
  assert.equal(coordinator.planningStatus().autoPlan, false);
  assert.equal(coordinator.board.listObjectives().length, 0);
  assert.equal(coordinator.ensureObjectives(), null);
  const on = coordinator.setAutoPlan(true);
  assert.equal(on.autoPlan, true);
  coordinator.ensureObjectives();
  const objective = coordinator.board.listObjectives('ACTIVE')[0];
  assert.ok(objective);
  const off = coordinator.setAutoPlan(false);
  assert.equal(off.autoPlan, false);
  assert.equal(coordinator.board.getObjective(objective.id).status, 'ACTIVE', 'stopping the planner leaves the current objective alone');
  assert.equal(coordinator.getState().team.planning.autoPlan, false);
});

test('coordinator assigns, reassigns after disconnect, and preserves objectives', () => {
  const c = clock();
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, now: c.now, autoPlan: true });
  coordinator.enable();
  for (const name of FLEET_NAMES) {
    coordinator.updateBot(name, {
      connected: true, spawned: true, health: 20, food: 20,
      position: { x: 0, y: 64, z: 0 }, inventory: { wooden_axe: 1, wooden_pickaxe: 1, bread: 10 },
      equipment: { axe: 1, pickaxe: 1, sword: 1, armor: 0 }, capabilities: ['chop', 'mine']
    });
  }
  const summary = coordinator.tick();
  assert.equal(coordinator.leader, 'Bobthechicken');
  assert.ok(summary.assignments.length >= 1);
  const assignedBot = summary.assignments[0].bot;
  const assignment = coordinator.getAssignment(assignedBot);
  assert.ok(assignment.taskId);
  assert.equal(coordinator.board.getTask(assignment.taskId).claimedBy, assignedBot);
  const assignedState = coordinator.getState().bots.find((row) => row.name === assignedBot);
  assert.equal(assignedState.currentTaskId, assignment.taskId, 'rescue/allocation scoring must see the real task');
  coordinator.setDisconnected(assignedBot, 'socket reset');
  assert.equal(coordinator.getAssignment(assignedBot), null);
  const state = coordinator.getState();
  assert.equal(state.team.online, FLEET_NAMES.length - 1);
  assert.ok(state.team.objectives.length >= 1);
  // The remaining bots still work: nobody is blocked by the loss.
  coordinator.tick();
  const claimed = coordinator.board.listTasks().filter((t) => t.claimedBy);
  assert.ok(claimed.length >= 1);
});

test('coordinator detects a bot in danger and dispatches one rescuer', () => {
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false });
  coordinator.enable();
  const names = FLEET_NAMES;
  names.forEach((name, i) => coordinator.updateBot(name, {
    connected: true, spawned: true, health: name === '10101000' ? 4 : 20, food: 20,
    position: { x: i * 3, y: 64, z: 0 }, inventory: { bread: 5, iron_sword: 1 },
    equipment: { sword: 3, armor: 4 }, threats: 0, capabilities: ['mine']
  }));
  const summary = coordinator.tick();
  assert.ok(summary.emergencies.length >= 1);
  assert.ok(summary.rescues.length >= 1);
  assert.ok(summary.rescues.length <= 2);
  assert.ok(summary.rescues.every((r) => r.victim === '10101000'));
});

test('a resolved emergency releases its rescuer for allocation again', () => {
  const c = clock(1000000);
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false, now: c.now });
  coordinator.enable();
  const victim = '10101000';
  const states = FLEET_NAMES.map((name, i) => ({
    connected: true, spawned: true, health: name === victim ? 4 : 20, food: 20,
    position: { x: i * 3, y: 64, z: 0 }, inventory: { bread: 5, iron_sword: 1 },
    equipment: { sword: 3, armor: 4 }, threats: 0, capabilities: ['mine']
  }));
  FLEET_NAMES.forEach((name, i) => coordinator.updateBot(name, states[i]));
  const first = coordinator.tick();
  const dispatched = first.rescues.find((row) => row.responder);
  assert.ok(dispatched, JSON.stringify(first));
  const rescuer = dispatched.responder;
  assert.equal(coordinator.getRescue(rescuer).victim, victim);

  c.advance(16000);
  coordinator.updateBot(victim, { health: 20, food: 20, threats: 0, position: { ...states[1].position } });
  const second = coordinator.tick();
  assert.equal(coordinator.getRescue(rescuer), null, 'the emergency ended, so the rescue record must go');
  assert.notEqual(coordinator.roles.get(rescuer), 'RESCUER');
  assert.equal(second.rescuesCleared.length, 1);
  assert.equal(second.rescuesCleared[0].responder, rescuer);
  assert.equal(second.rescuesCleared[0].victim, victim);
  assert.equal(coordinator.comms.recent(null, 50).some((message) => message.type === 'RESCUE_RELEASED' && message.payload.bot === rescuer), true);

  // The freed bot must be eligible for ordinary work again. Leave it as the
  // only available worker so the allocation result is unambiguous.
  for (const name of FLEET_NAMES) if (name !== rescuer) coordinator.setDisconnected(name, 'test cleanup');
  const task = coordinator.board.addTask({ type: 'FIND_SITE', label: 'post-rescue work', units: { target: 1 } }).task;
  const third = coordinator.tick();
  assert.equal(coordinator.getAssignment(rescuer).taskId, task.id, JSON.stringify(third));
  assert.equal(third.assignments.some((row) => row.bot === rescuer && row.taskId === task.id), true);
});


test('rescue scoring sees a busy bot\'s real assignment instead of null', () => {
  const c = clock();
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false, now: c.now });
  coordinator.enable();
  const victim = '10101000';
  const busy = 'Bobthechicken';
  for (const name of FLEET_NAMES) {
    coordinator.updateBot(name, {
      connected: true, spawned: true, health: name === victim ? 4 : 20, food: 20,
      position: { x: name === victim ? 0 : 10, y: 64, z: 0 },
      inventory: { bread: 5, iron_sword: 1 }, equipment: { sword: 3, armor: 4 },
      threats: 0, capabilities: ['mine']
    });
  }
  const task = coordinator.board.addTask({ type: 'FIND_SITE', label: 'busy work', units: { target: 1 } }).task;
  assert.equal(coordinator.assignTask(busy, task.id).ok, true);
  const summary = coordinator.tick();
  assert.ok(summary.rescues.length >= 1, JSON.stringify(summary));
  assert.ok(!summary.rescues.some((row) => row.responder === busy),
    'a bot already holding work should not win an otherwise equal rescue race');
});

test('a disconnected victim\'s emergency expires and frees its rescuer', () => {
  const c = clock(1000000);
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false, now: c.now });
  coordinator.enable();
  const victim = '10101000';
  FLEET_NAMES.forEach((name, i) => coordinator.updateBot(name, {
    connected: true, spawned: true, health: name === victim ? 4 : 20, food: 20,
    position: { x: i * 3, y: 64, z: 0 }, inventory: { bread: 5, iron_sword: 1 },
    equipment: { sword: 3, armor: 4 }, threats: 0, capabilities: ['mine']
  }));
  const first = coordinator.tick();
  const dispatched = first.rescues.find((row) => row.responder);
  assert.ok(dispatched, JSON.stringify(first));
  const rescuer = dispatched.responder;

  // The victim disappears. Its frozen state row remains in the coordinator
  // until the ten-minute cleanup, so this must expire on the emergency TTL.
  coordinator.setDisconnected(victim, 'test victim disconnect');
  c.advance(91000);
  const second = coordinator.tick();
  assert.equal(coordinator.emergencies.active().length, 0, JSON.stringify(second));
  assert.equal(coordinator.getRescue(rescuer), null, 'the rescuer must not stay reserved for a vanished victim');
  assert.equal(second.rescuesCleared.some((row) => row.responder === rescuer), true);
  assert.notEqual(coordinator.roles.get(rescuer), 'RESCUER');
});

test('a rescue is replanned when its responders become unavailable', () => {
  const c = clock(1000000);
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, autoPlan: false, now: c.now });
  coordinator.enable();
  const victim = '10101000';
  FLEET_NAMES.forEach((name, i) => coordinator.updateBot(name, {
    connected: true, spawned: true, health: name === victim ? 4 : 20, food: 20,
    position: { x: i * 3, y: 64, z: 0 }, inventory: { bread: 5, iron_sword: 1 },
    equipment: { sword: 3, armor: 4 }, threats: 0, capabilities: ['mine']
  }));
  const first = coordinator.tick();
  const previous = first.rescues.filter((row) => row.responder).map((row) => row.responder);
  assert.ok(previous.length >= 1, JSON.stringify(first));
  for (const name of previous) coordinator.setDisconnected(name, 'lost during rescue');

  const second = coordinator.tick();
  assert.equal(second.rescuesReplanned.length, 1, JSON.stringify(second));
  assert.deepEqual(second.rescuesReplanned[0].previous, previous);
  const replacement = second.rescues.find((row) => row.responder && !previous.includes(row.responder));
  assert.ok(replacement, JSON.stringify(second));
  assert.equal(coordinator.getRescue(replacement.responder).victim, victim);
  for (const name of previous) assert.equal(coordinator.getRescue(name), null);
});

test('a degraded collect plan labels its real quota count, never a zero denominator', () => {
  const board = new TaskBoard();
  const plan = createCollectPlan(board, { resource: 'oak_log', count: 4, method: 'chop', parts: 0 });
  assert.equal(plan.ok, true);
  const tasks = board.listTasks({ objectiveId: plan.objective.id });
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].label, /1\/1/);
  assert.doesNotMatch(tasks[0].label, /\/0/);
});

test('reopening an objective releases the old owner locks and region', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now, lockTtlMs: 30000 });
  const obj = board.createObjective({ title: 'Reopen retry' });
  const { task } = board.addTask({
    objectiveId: obj.id,
    type: 'EXCAVATE',
    lockKeys: ['ore:10,20,30'],
    region: { min: { x: 0, y: 60, z: 0 }, max: { x: 4, y: 64, z: 4 } }
  });
  assert.equal(board.claim(task.id, '10101000').ok, true);
  assert.equal(board.locksHeldBy('10101000').length, 1);
  assert.equal(board.regionsFor('10101000').length, 1);

  const reopened = board.reopenObjective(obj.id, { reason: 'planner retry' });
  assert.equal(reopened.ok, true);
  assert.equal(board.getTask(task.id).status, 'PENDING');
  assert.equal(board.getTask(task.id).claimedBy, null);
  assert.equal(board.locksHeldBy('10101000').length, 0, 'the old task/resource locks are released');
  assert.equal(board.regionsFor('10101000').length, 0, 'the old excavation region is released');

  const other = board.claim(task.id, '01010100');
  assert.equal(other.ok, true, other.error);
  assert.equal(board.getTask(task.id).claimedBy, '01010100');
});

test('an expired claim never leaves a connected bot permanently assigned to unowned work', () => {
  const c = clock();
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, now: c.now, autoPlan: true });
  coordinator.enable();
  for (const name of FLEET_NAMES) {
    coordinator.updateBot(name, {
      connected: true, spawned: true, health: 20, food: 20,
      position: { x: 0, y: 64, z: 0 }, inventory: { wooden_axe: 1, wooden_pickaxe: 1, bread: 10 },
      equipment: { axe: 1, pickaxe: 1, sword: 1, armor: 0 }, capabilities: ['chop', 'mine']
    });
  }
  const first = coordinator.tick();
  assert.ok(first.assignments.length >= 1);
  const owner = first.assignments[0].bot;
  const taskId = first.assignments[0].taskId;
  const task = coordinator.board.getTask(taskId);
  assert.equal(task.claimedBy, owner);

  // The bot stays connected but its action stops heartbeating. The board
  // expires the claim first; reconciliation must release the stale assignment.
  c.advance(coordinator.board.claimTtlMs + 1);
  const second = coordinator.tick();
  assert.ok(second.expired.some((entry) => entry.taskId === taskId), 'the claim must expire');
  assert.ok(
    second.released.some((entry) => entry.bot === owner && entry.taskId === taskId),
    `the coordinator must release the dead assignment: ${JSON.stringify(second.released)}`
  );

  const assignment = coordinator.getAssignment(owner);
  if (assignment) {
    const owned = coordinator.board.getTask(assignment.taskId);
    assert.ok(owned, 'an existing assignment must point at a real task');
    assert.equal(owned.claimedBy, owner, 'an assignment must always match current task ownership');
    assert.ok(['CLAIMED', 'ACTIVE'].includes(owned.status));
  }
});

test('a disconnected bot does not keep publishing a stale work role', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now });
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, board, now: c.now });
  coordinator.updateBot('Bobthechicken', {
    connected: true, spawned: true, health: 20, food: 20,
    position: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, capabilities: ['mine']
  });
  const task = board.addTask({ type: 'MINE_ORE' }).task;
  assert.equal(coordinator.assignTask('Bobthechicken', task.id).ok, true);
  assert.notEqual(coordinator.roles.get('Bobthechicken'), 'IDLE');
  coordinator.setDisconnected('Bobthechicken', 'test disconnect');
  assert.equal(coordinator.roles.get('Bobthechicken'), 'IDLE');
  assert.equal(coordinator.getAssignment('Bobthechicken'), null);
});

test('a reconnect announces BOT_CONNECTED once, not once per changed flag', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now });
  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, board, now: c.now });
  const snapshot = {
    connected: true, spawned: true, health: 20, food: 20,
    position: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, capabilities: []
  };
  coordinator.updateBot('Bobthechicken', snapshot);
  coordinator.setDisconnected('Bobthechicken', 'test disconnect');
  const sent = [];
  coordinator.comms.send = (type, from, payload) => sent.push({ type, from, payload });
  coordinator.updateBot('Bobthechicken', snapshot);
  assert.equal(sent.filter((entry) => entry.type === 'BOT_CONNECTED').length, 1);
});

test('disconnect releases live work without rewriting completed-task attribution', () => {
  const c = clock();
  const board = new TaskBoard({ now: c.now });
  const { task } = board.addTask({ type: 'MINE_ORE' });
  assert.equal(board.claim(task.id, 'Bobthechicken').ok, true);
  board.updateProgress(task.id, { current: 1, target: 1 });
  assert.equal(board.complete(task.id, { by: 'Bobthechicken', verified: true }).ok, true);
  assert.equal(board.getTask(task.id).claimedBy, 'Bobthechicken');

  const coordinator = new TeamCoordinator({ botNames: FLEET_NAMES, board, now: c.now });
  coordinator.updateBot('Bobthechicken', {
    connected: true, spawned: true, health: 20, food: 20,
    position: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, capabilities: []
  });
  const sent = [];
  coordinator.comms.send = (type, from, payload) => sent.push({ type, payload });
  coordinator.setDisconnected('Bobthechicken', 'test disconnect');
  assert.equal(board.getTask(task.id).status, 'COMPLETED');
  assert.equal(board.getTask(task.id).claimedBy, 'Bobthechicken', 'completed attribution must survive a reconnect');
  assert.equal(sent.filter((entry) => entry.type === 'TASK_RELEASED').length, 0);
});
