'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TeamRuntime, FLEET_NAMES } = require('./support/fleet');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { config } = require('../src/config');

test('ready bots run safety ticks while the team is still joining', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const calls = [];
  const readyBot = { name: 'Bobthechicken', ready: true, connected: true, spawned: true, authenticated: true, health: 20 };
  const joiningBot = { name: '10101000', ready: false, connected: false, spawned: false, authenticated: false, health: 20 };
  const names = ['Bobthechicken', '10101000', '01010100', '11001100', '00110000'];
  runtime.bots = new Map(names.map((name) => [name, name === readyBot.name ? readyBot : joiningBot]));
  runtime.actions = {
    list: () => [
      { bot: readyBot, safetyTick: async () => { calls.push('ready'); } },
      { bot: joiningBot, safetyTick: async () => { calls.push('joining'); } }
    ]
  };
  runtime.ticking = false;
  runtime.running = true;
  await runtime._tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['ready']);
  // The team view must not keep four disconnected bots green while the gate is
  // closed; coordinator state is synchronised before the autonomy check.
  const team = runtime.coordinator.getState();
  assert.equal(team.team.online, 1);
  assert.equal(team.bots.find((bot) => bot.name === 'Bobthechicken').online, true);
  assert.equal(team.bots.find((bot) => bot.name === '10101000').online, false);
  const stats = runtime.eventLoopStats();
  assert.ok(stats && Number.isInteger(stats.samples), 'event loop delays must be measurable');
  runtime.eventLoopDelay.disable();
});

test('pausing autonomy never stops reconnect supervision', async () => {
  const runtime = new TeamRuntime({ simulate: false, connect: true, dashboard: false, botNames: FLEET_NAMES });
  runtime.bots = new Map();
  runtime.actions = { list: () => [] };
  runtime.running = true;
  runtime.paused = true;
  runtime.supervisorTicks = 1;
  runtime._syncBots = () => {};
  let recovered = 0;
  runtime._recoverDisconnected = async () => { recovered++; };
  await runtime._tick();
  assert.equal(recovered, 1, 'a paused runtime must still restore dropped bots');
  assert.equal(runtime.ticking, false);
});

test('live autonomy waits for spawn chunks to settle before starting ten pathfinders', () => {
  const runtime = new TeamRuntime({ simulate: false, connect: false, dashboard: false, botNames: FLEET_NAMES });
  Object.defineProperty(runtime, 'allBotsReady', { configurable: true, get: () => true });
  runtime.autonomyArmed = true;
  runtime.autonomyArmedAt = runtime.now() - 1000;
  assert.equal(runtime.autonomySettled, false);
  assert.equal(runtime.autonomyAllowed, false);
  assert.ok(runtime.autonomyWarmupRemainingMs > 0);
  runtime.autonomyArmedAt = runtime.now() - config.autonomy.warmupMs - 1;
  assert.equal(runtime.autonomySettled, true);
  assert.equal(runtime.autonomyAllowed, true);
});

test('a slow controller action never blocks the autonomy tick or the next bot', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = [];
  const bot = { name: 'Bobthechicken', connected: true, spawned: true, health: 20 };
  runtime.actions = {
    list: () => [{
      bot,
      recovery: { canWork: () => true },
      safetyTick: async () => {},
      step: async () => { started.push(bot.name); await gate; }
    }]
  };
  runtime.coordinator = { getAssignment: () => ({ type: 'MINE_ORE' }) };
  runtime.ticks = 20;
  const before = Date.now();
  const result = runtime._launchBotWork();
  assert.ok(Date.now() - before < 500, 'launching work must not await the action');
  assert.equal(result.launched, 1);
  assert.equal(runtime.botSteps.size, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started.length, 1);
  // A second launch cannot duplicate the same bot's step.
  runtime._launchBotWork();
  assert.equal(started.length, 1);
  release();
  await runtime.drainBotWork(1000);
  assert.equal(runtime.botSteps.size, 0);
});

test('a bot whose spawn column is still streaming does safety work, not pathfinding', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const calls = [];
  const bot = { name: 'Bobthechicken', connected: true, spawned: true, health: 20, isChunkReady: () => false };
  runtime.actions = {
    list: () => [{
      bot,
      recovery: { canWork: () => true },
      safetyTick: async () => { calls.push('safety'); },
      step: async () => { calls.push('step'); }
    }]
  };
  runtime.coordinator = { getAssignment: () => ({ type: 'CHOP_WOOD' }) };
  runtime.ticks = 20;
  const result = runtime._launchBotWork();
  assert.equal(result.launched, 0);
  await runtime.drainBotWork(1000);
  assert.deepEqual(calls, ['safety'], 'no pathfinder may start before the local column exists');
});

test('a terminal kick is reconnected even if the legacy connected flag is stale', async () => {
  const runtime = new TeamRuntime({ simulate: false, connect: true, dashboard: false, botNames: FLEET_NAMES });
  runtime.serverVersion = '26.1';
  const started = [];
  runtime._startConnection = (bot) => { started.push(bot.name); return Promise.resolve({ ok: true }); };
  runtime.bots = new Map([['Bobthechicken', {
    name: 'Bobthechicken',
    connected: true,
    _transportDead: true,
    ready: false,
    lastSessionEndedAt: 0,
    connection: { snapshot: () => ({ generation: 1, state: 'failed', open: false, spawned: true, authenticated: true }) }
  }]]);
  await runtime._recoverDisconnected();
  assert.deepEqual(started, ['Bobthechicken'], 'a dead transport must not be skipped because connected=true');
});

test('connect() reopens a socket after a terminal kick left connected=true', async () => {
  const { RealBot } = require('../src/bot/realBot');
  const real = new RealBot({ name: 'Bobthechicken', createBot: () => ({}) });
  let opened = 0;
  real.connected = true;
  real._transportDead = true;
  real._connectOnce = async () => { opened++; return { ok: true }; };
  const result = await real.connect();
  assert.equal(result.ok, true);
  assert.equal(opened, 1);
});

test('reconnect supervision is callable even while a bot action is in flight', async () => {
  const runtime = new TeamRuntime({ simulate: false, connect: true, dashboard: false, botNames: FLEET_NAMES });
  runtime.serverVersion = '26.1';
  let recovered = 0;
  runtime._recoverDisconnected = async () => { recovered++; };
  await runtime._superviseConnections();
  assert.equal(recovered, 1);
  assert.equal(runtime.supervisorBusy, false);
});

test('bots wait for the version probe instead of burning attempts on VERSION_UNRESOLVED', async () => {
  const runtime = new TeamRuntime({ simulate: false, connect: true, dashboard: false, botNames: FLEET_NAMES });
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  runtime._ensureServerVersion = async () => {
    await gate;
    runtime.serverVersion = '26.1';
    return true;
  };
  runtime._acquireJoinSlot = async () => () => {};
  runtime._markJoinSuccess = () => ({ strikes: 0, maxStrikes: 10 });
  runtime._anchorHomeToSpawn = () => {};
  const connects = [];
  const bot = {
    name: 'Bobthechicken', ready: false, retryPaused: false, lastSessionEndedAt: 0,
    version: 'auto', passwordRequired: false,
    connect: async () => { connects.push('connect'); bot.ready = true; return { ok: true }; }
  };
  runtime.bots = new Map([[bot.name, bot]]);
  const task = runtime._connectWithRetry(bot);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(connects, [], 'no socket may be opened before the version is resolved');
  releaseGate();
  const result = await task;
  assert.equal(result.ok, true);
  assert.equal(connects.length, 1);
  runtime.eventLoopDelay.disable();
});

test('the supervisor only claims it restored a bot that had a previous session', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const logs = [];
  runtime.logger = { info: (message) => logs.push(String(message)), warn() {}, error() {}, debug() {} };
  const initial = {
    name: 'Bobthechicken', connected: false, ready: false, spawned: false,
    authenticated: false, lastSessionEndedAt: 0
  };
  runtime.bots = new Map([[initial.name, initial]]);
  let starts = 0;
  runtime._startConnection = () => { starts++; return Promise.resolve({ ok: true }); };
  await runtime._recoverDisconnected();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 1);
  assert.ok(!logs.some((line) => line.includes('reconnect supervisor restored')), 'an initial join is not a restoration');

  const returning = { ...initial, lastSessionEndedAt: Date.now() - 1000 };
  runtime.bots = new Map([[returning.name, returning]]);
  await runtime._recoverDisconnected();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 2);
  assert.ok(logs.some((line) => line.includes('reconnect supervisor restored')), 'a real reconnect is reported');
  runtime.eventLoopDelay.disable();
});

test('a single bot login stall does not trigger the fleet-wide join pause', () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const backs = [];
  runtime._registerJoinBackoff = (kind, error) => backs.push({ kind, error });
  runtime.logger = { info() {}, warn() {}, error() {}, debug() {} };
  const bot = { name: '10101000' };
  const healthy = ['Bobthechicken', '01010100', '11001100', '00110000'].map((name) => ({
    name, ready: true, connected: true, spawned: true, authenticated: true
  }));
  runtime.bots = new Map([[bot.name, bot], ...healthy.map((entry) => [entry.name, entry])]);
  assert.equal(runtime._registerJoinFailure(bot, { ok: false, error: 'timed out after 30000ms waiting for protocol login' }), 'stalled');
  assert.deepEqual(backs, [], 'a login timeout must stay per-bot');
  assert.equal(runtime.joinCooldownUntil, 0, 'one bot stalling must not close the fleet join queue');
  assert.ok(healthy.every((entry) => entry.ready && entry.connected), 'the other four sessions remain untouched');
  assert.equal(runtime._registerJoinFailure(bot, { ok: false, error: 'Connection throttled! Please wait before reconnecting' }), 'throttled');
  assert.equal(backs.length, 1);
  assert.equal(backs[0].kind, 'throttled');
  runtime.eventLoopDelay.disable();
});

test('the dashboard state exposes the per-bot retry attempt without a fleet pause', () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const bot = { name: '10101000', ready: false, connected: false, spawned: false, authenticated: false };
  runtime.bots = new Map([[bot.name, bot]]);
  const retry = { attempt: 3, nextRetryAt: Date.now() + 30000, lastError: 'timed out after 30000ms waiting for protocol login', since: Date.now() };
  runtime.retryMeta.set(bot.name, retry);
  const row = runtime.state().bots.find((entry) => entry.name === bot.name);
  assert.deepEqual(row.retry, retry);
  assert.equal(runtime.joinCooldownUntil, 0);
  runtime.eventLoopDelay.disable();
});

test('an operator command takes an exclusive slot and cancels the autonomous step', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const cancelled = [];
  runtime.bots = new Map([['Bobthechicken', { name: 'Bobthechicken', cancelAction: (reason) => cancelled.push(reason) }]]);
  let finishPrior;
  const prior = new Promise((resolve) => { finishPrior = resolve; });
  runtime.botSteps.set('Bobthechicken', prior);
  let ran = false;
  const command = runtime.runExclusive('Bobthechicken', async () => {
    ran = true;
    assert.equal(runtime.commandLocks.has('Bobthechicken'), true, 'the lock is held while the command runs');
    return { ok: true };
  });
  assert.equal(runtime.commandLocks.has('Bobthechicken'), true);
  assert.deepEqual(cancelled, ['operator command']);
  finishPrior();
  const result = await command;
  assert.deepEqual(result, { ok: true });
  assert.equal(ran, true);
  assert.equal(runtime.commandLocks.has('Bobthechicken'), false, 'the lock is released in finally');
});

test('operator commands for one bot queue in FIFO order instead of racing', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  runtime.bots = new Map([['Bobthechicken', { name: 'Bobthechicken' }]]);
  const order = [];
  let releaseFirst;
  const first = runtime.runExclusive('Bobthechicken', async () => {
    order.push('first-start');
    await new Promise((resolve) => { releaseFirst = resolve; });
    order.push('first-end');
    return { ok: true };
  });
  const second = runtime.runExclusive('Bobthechicken', async () => {
    order.push('second-start');
    return { ok: true };
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['first-start']);
  assert.equal(runtime.commandLocks.has('Bobthechicken'), true);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-start', 'first-end', 'second-start']);
  assert.equal(runtime.commandLocks.has('Bobthechicken'), false);
  assert.equal(runtime.commandWaiters.size, 0);
});

test('a command refuses to overlap work that ignores cancellation', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES, commandCancelGraceMs: 20 });
  runtime.bots = new Map([['Bobthechicken', { name: 'Bobthechicken', cancelAction: () => {} }]]);
  runtime.botSteps.set('Bobthechicken', new Promise(() => {}));
  // The grace timer is intentionally unref'ed, so keep the test process alive
  // while the command decides whether the stuck step settled.
  const keepAlive = setInterval(() => {}, 50);
  try {
    let ran = false;
    const result = await runtime.runExclusive('Bobthechicken', async () => {
      ran = true;
      return { ok: true };
    });
    assert.equal(ran, false, 'the command must not run beside the stuck step');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BOT_BUSY');
    assert.equal(runtime.commandLocks.has('Bobthechicken'), false, 'the failed command still releases its lock');
  } finally {
    clearInterval(keepAlive);
    runtime.eventLoopDelay.disable();
  }
});

test('an operator command also cancels an in-flight safety task', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const cancelled = [];
  runtime.bots = new Map([['Bobthechicken', { name: 'Bobthechicken', cancelAction: (reason) => cancelled.push(reason) }]]);
  let finishSafety;
  const safety = new Promise((resolve) => { finishSafety = resolve; });
  runtime.botSafety.set('Bobthechicken', safety);
  let ran = false;
  const command = runtime.runExclusive('Bobthechicken', async () => {
    ran = true;
    assert.equal(runtime.commandLocks.has('Bobthechicken'), true);
    return { ok: true };
  });
  assert.equal(runtime.commandLocks.has('Bobthechicken'), true);
  assert.deepEqual(cancelled, ['operator command']);
  assert.equal(ran, false, 'the command waits for the cancelled safety task to settle');
  finishSafety();
  assert.deepEqual(await command, { ok: true });
  assert.equal(ran, true);
  assert.equal(runtime.commandLocks.has('Bobthechicken'), false);
});

test('pre-join safety is scheduled per bot and never blocks the runtime tick', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const bot = new MockBot({ name: 'Bobthechicken', world: new MockWorld({ flat: true }) });
  runtime.bots = new Map([[bot.name, bot]]);
  let started = 0;
  runtime.actions = {
    list: () => [{
      bot,
      safetyTick: async () => { started++; await new Promise((resolve) => setTimeout(resolve, 250)); }
    }]
  };
  runtime.running = true;
  runtime.ticking = false;
  Object.defineProperty(runtime, 'autonomyAllowed', { configurable: true, get: () => false });
  const began = Date.now();
  await runtime._tick();
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 150, `_tick returned in ${elapsed}ms instead of waiting for the safety action`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 1, 'the safety action really started on the next turn');
  assert.equal(runtime.botSafety.has(bot.name), true, 'the per-bot map prevents a second overlapping pass');
  await Promise.allSettled([...runtime.botSafety.values()]);
  assert.equal(runtime.botSafety.has(bot.name), false, 'the slot is released when the action settles');
});

test('per-stage safety timings survive for the dashboard diagnostics', () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  runtime._recordSafetyStages('Bobthechicken', { totalMs: 12, stages: { assess: 1, survival: 8, defend: 3 } }, Date.now() - 12);
  const stored = runtime.safetyStages.get('Bobthechicken');
  assert.equal(stored.totalMs, 12);
  assert.deepEqual(stored.stages, { assess: 1, survival: 8, defend: 3 });
  assert.ok(stored.at > 0);
});

test('team rescue and healing are dispatched, never awaited by the tick', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = Date.now();
  const task = runtime._dispatchTeamWork('rescue', () => gate);
  assert.ok(task, 'the work is dispatched');
  assert.ok(Date.now() - started < 100, 'dispatch returns immediately');
  assert.equal(runtime._dispatchTeamWork('rescue', () => gate), null, 'one rescue at a time');
  assert.equal(runtime.teamDispatches.size, 1);
  release({ ok: true });
  await task;
  assert.equal(runtime.teamDispatches.size, 0);
});

test('a running task yields when damage or a hazard appears mid-action', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const now = Date.now();
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 20 }, now - 1000), null);
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 8 }, now - 1000), 'health 8');
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 20, inLava: true }, now - 1000), 'lava');
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 20, onFire: true }, now - 1000), 'fire');
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 20, lastDamageAt: now }, now - 1000), 'damage taken');
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 20, lastDamageAt: now - 5000 }, now), null, 'old damage must not cancel new work');
  assert.equal(runtime._safetyPreemptReason({ ready: false, health: 20, inLava: true }, now), null);
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 20, lastDamageAt: now }, now - 1000, { damage: false }), null,
    'a combat task is allowed to take damage');
  assert.equal(runtime._safetyPreemptReason({ ready: true, health: 4, lastDamageAt: now }, now - 1000, { damage: false }), 'health 4');
});

test('a long task is cancelled by the per-bot safety pre-emption timer', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  runtime.ticks = 20;
  const bot = { name: 'Bobthechicken', ready: true, connected: true, spawned: true, authenticated: true, health: 20, lastDamageAt: 0 };
  runtime.bots = new Map([[bot.name, bot]]);
  let stepStarted = 0;
  let stepFinished = 0;
  let cancelled = null;
  const actions = {
    bot,
    recovery: { canWork: () => true, needsReplan: false },
    safetyTick: async () => {
      // The bot is hurt while the safety pass is still running; pre-emption
      // starts only after the pass so it cannot cancel its own assessment.
      bot.health = 7;
      return { stages: {} };
    },
    step: async () => {
      stepStarted = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 1200));
      stepFinished = Date.now();
      return { ok: true };
    }
  };
  runtime.coordinator.getAssignment = () => ({ type: 'FARM_CROP' });
  runtime._cancelBotWork = (name, reason) => { cancelled = { name, reason, at: Date.now() }; };
  const task = runtime._startBotStep(actions);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.ok(cancelled, 'the pre-emption timer must fire while the task is awaited');
  assert.equal(cancelled.name, 'Bobthechicken');
  assert.match(cancelled.reason, /safety pre-empt: health 7/);
  assert.equal(actions.recovery.needsReplan, true, 'the old assignment is released for re-planning');
  assert.ok(cancelled.at - stepStarted < 1000, 'pre-emption must not wait for the 1.2s task');
  await task;
  assert.ok(stepFinished >= stepStarted);
  const state = runtime.state();
  assert.equal(state.bots.find((entry) => entry.name === 'Bobthechicken').safetyPreemption.reason, 'health 7');
});

test('a timed-out safety pass does not start a task beside the stuck await', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const bot = { name: 'Bobthechicken', ready: true, connected: true, spawned: true, authenticated: true, health: 20 };
  runtime.bots = new Map([[bot.name, bot]]);
  let steps = 0;
  const actions = {
    bot,
    recovery: { canWork: () => true, needsReplan: false },
    safetyTick: async () => ({ ok: false, timedOut: true, stages: { deadline: 6000 } }),
    step: async () => { steps++; return { ok: true }; }
  };
  runtime.coordinator.getAssignment = () => ({ type: 'FARM_CROP' });
  await runtime._startBotStep(actions);
  assert.equal(steps, 0, 'no task may own movement until the next safety pass');
  assert.equal(runtime.botSteps.has(bot.name), false);
});

test('status cache refreshes yield between bots instead of blocking one turn', () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const calls = [];
  const bots = ['Bobthechicken', '10101000', '01010100'].map((name) => ({
    bot: { name, connected: true, spawned: true },
    refreshStatus: () => calls.push(name)
  }));
  runtime.actions = { list: () => bots };
  runtime._statusRefreshBusy = false;
  const chunks = [];
  runtime._scheduleStatusRefreshes({ schedule: (fn) => chunks.push(fn) });
  assert.deepEqual(calls, [], 'the first refresh is deferred, not run inline');
  assert.equal(chunks.length, 1);
  while (chunks.length) {
    const before = calls.length;
    chunks.shift()();
    assert.ok(calls.length - before <= 1, 'at most one bot refreshes per event-loop turn');
  }
  assert.deepEqual(calls, ['Bobthechicken', '10101000', '01010100']);
  assert.equal(runtime._statusRefreshBusy, false, 'the busy flag is released after the last bot');
});

test('with nobody watching, the status cache is only kept warm', async () => {
  const make = (dashboard) => {
    const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
    const calls = [];
    runtime.actions = {
      list: () => [{ bot: { name: 'Bobthechicken', connected: true, spawned: true }, refreshStatus: () => calls.push('x') }]
    };
    runtime.dashboard = dashboard;
    runtime._statusRefreshBusy = false;
    let scheduled = 0;
    for (let i = 0; i < 9; i++) {
      runtime._statusRefreshBusy = false;
      runtime._scheduleStatusRefreshes({ schedule: () => { scheduled += 1; } });
    }
    return { calls, scheduled };
  };

  const idle = make({ eventClientCount: () => 0, lastApiAt: () => 0 });
  // Keep warm, not live: one tick in three refreshes a single controller, which
  // keeps a full sweep inside the 30 s freshness window at a third of the work.
  assert.equal(idle.scheduled, 3, `idle ticks scheduled ${idle.scheduled} refreshes`);
  const watching = make({ eventClientCount: () => 1, lastApiAt: () => 0 });
  assert.equal(watching.scheduled, 9, 'a viewer gets a refresh every tick');
  const recentApi = make({ eventClientCount: () => 0, lastApiAt: () => Date.now() });
  assert.equal(recentApi.scheduled, 9, 'a recent API call counts as demand (CLI)');
});

test('disconnecting a bot releases its resource and bed leases', async () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const released = [];
  runtime.bots = new Map([['Bobthechicken', { name: 'Bobthechicken', disconnect: async () => {} }]]);
  runtime.actions = {
    get: (name) => (name === 'Bobthechicken' ? { sleep: { release: () => released.push('bed') } } : null)
  };
  runtime.reservations = { releaseOwner: (name) => released.push(`resources:${name}`) };
  runtime.combatTeam = { releaseBot: (name) => released.push(`combat:${name}`) };
  const result = await runtime.disconnectBot('Bobthechicken');
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(released, ['resources:Bobthechicken', 'combat:Bobthechicken', 'bed'], 'every lease owner is released');
  if (runtime.eventLoopDelay) runtime.eventLoopDelay.disable();
});

test('a failed state sync releases the bot leases along with its tasks', () => {
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: {} });
  bot.position = { x: 0, y: 64, z: 0 };
  bot.summary = () => { throw new Error('snapshot exploded'); };
  runtime.bots = new Map([[bot.name, bot]]);
  runtime.coordinator.updateBot(bot.name, {
    online: true, ready: true, spawned: true, connected: true, authenticated: true,
    health: 20, food: 20, position: bot.position, inventory: {}
  });
  assert.equal(runtime.reservations.claim('tree:4,4', bot.name, { ttlMs: 180000 }).ok, true);
  assert.equal(runtime.reservations.holder('tree:4,4').owner, bot.name);

  runtime._syncBots();

  assert.equal(runtime.reservations.holder('tree:4,4'), null, 'a disconnected bot must not pin its resource lease');
  const team = runtime.coordinator.getState();
  assert.equal(team.bots.find((entry) => entry.name === bot.name).online, false);
  runtime.eventLoopDelay.disable();
});

test('queue cooldown reset clears the authoritative join scheduler, not only its mirrors', () => {
  let now = 100000;
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES, now: () => now });
  runtime.joinScheduler.now = () => now;
  runtime._registerJoinBackoff('throttled', 'slow down');
  assert.ok(runtime.joinCooldownUntil > now, 'the strike paused joins');
  assert.equal(runtime.joinScheduler.waitMs(), runtime.joinCooldownUntil - now);

  const reset = runtime.resetJoinCooldown();

  assert.equal(reset.ok, true);
  assert.equal(runtime.joinCooldownUntil, 0);
  assert.equal(runtime.throttleStrikes, 0);
  assert.equal(runtime.joinScheduler.waitMs(), 0, 'the scheduler cooldown is cleared');
  assert.equal(runtime.joinScheduler.snapshot().strikes, 0, 'the scheduler strike level is cleared');
  assert.equal(runtime.joinScheduler.snapshot().episodeOpen, false);

  // A later failure must start a fresh first-strike pause, not resurrect the
  // cleared one. The old bug copied the scheduler's retained cooldown back
  // into joinCooldownUntil on the next strike.
  now += 1000;
  runtime._registerJoinBackoff('throttled', 'still blocked');
  const pause = runtime.joinCooldownUntil - now;
  assert.ok(pause >= 85000 && pause <= 91000, `expected a fresh base pause, got ${pause}ms`);
  assert.equal(runtime.throttleStrikes, 1);
  runtime.eventLoopDelay.disable();
});

test('a reconnected bot reports a live activity instead of the stale offline marker', async () => {
  const { statusSnapshot } = require('../src/runtimeState');
  const runtime = new TeamRuntime({ simulate: true, connect: false, dashboard: false, botNames: FLEET_NAMES });
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: {} });
  bot.connected = true;
  bot.spawned = true;
  bot.authenticated = true;
  runtime.bots = new Map([[bot.name, bot]]);
  try {
    const dropped = await runtime.disconnectBot(bot.name, 'dashboard');
    assert.equal(dropped.ok, true, dropped.error);
    assert.equal(bot.summary().activity, 'offline', 'a stopped bot reports offline');

    const restored = await runtime.reconnectBot(bot.name);
    assert.equal(restored.ok, true, restored.error);
    assert.equal(bot.ready, true, 'the simulated reconnect restores the session');

    // The dashboard reads activity from the bot summary. disconnect() wrote
    // 'offline' there and nothing cleared it, so the card of an online bot read
    // "offline" until the process was restarted.
    assert.equal(bot.summary().activity, 'idle', 'a live bot must not report offline activity');
    const snapshot = statusSnapshot({ bots: runtime.bots, actions: null });
    assert.equal(snapshot.bots[0].online, true);
    assert.equal(snapshot.bots[0].activity, 'idle', 'the dashboard snapshot must not advertise an online bot as offline');
  } finally {
    runtime.eventLoopDelay.disable();
  }
});

test('the offline activity marker is cleared only when a session is live', () => {
  const world = new MockWorld({ flat: true });
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: {} });
  bot.connected = true;
  bot.spawned = true;
  bot.authenticated = true;
  bot.activity = 'offline';
  assert.equal(bot.markOnline(), 'idle', 'a stale offline marker becomes idle');
  bot.activity = 'mining';
  assert.equal(bot.markOnline(), 'mining', 'real work is never replaced');
  bot.connected = false;
  bot.activity = 'offline';
  assert.equal(bot.summary().activity, 'offline', 'a stopped bot still reports offline');
  bot.connected = true;
  assert.equal(bot.summary().activity, 'idle', 'the summary cannot advertise offline activity on a live socket');
});
