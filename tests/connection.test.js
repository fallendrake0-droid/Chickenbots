'use strict';

const { FLEET_NAMES } = require('./support/fleet');

const test = require('node:test');
const assert = require('node:assert/strict');
const { isThrottleError, reconnectDelay, staggerDelay, sleep, movementRetryVerdict, MOVEMENT_KICK_PAUSE_THRESHOLD } = require('../src/bot/connection');
const { RealBot } = require('../src/bot/realBot');

test('join throttling is detected and retried behind a longer jittered backoff', () => {
  const throttled = 'Connection throttled! Please wait before reconnecting.';
  assert.equal(isThrottleError(throttled), true);
  assert.equal(isThrottleError('ECONNREFUSED'), false);
  const delay = reconnectDelay({
    attempt: 1, error: throttled, baseDelayMs: 5000, maxDelayMs: 120000,
    throttleDelayMs: 30000, jitterMs: 4000, random: () => 0.5
  });
  assert.equal(delay, 32000);
  const generic = reconnectDelay({
    attempt: 2, error: 'socket closed', baseDelayMs: 5000, maxDelayMs: 120000,
    throttleDelayMs: 30000, jitterMs: 4000, random: () => 0
  });
  assert.equal(generic, 7500);
});

test('join and recovery starts are staggered so bots do not retry in lockstep', () => {
  assert.equal(staggerDelay({ staggerMs: 7000, jitterMs: 2000, random: () => 0 }), 7000);
  assert.equal(staggerDelay({ staggerMs: 7000, jitterMs: 2000, random: () => 0.5 }), 8000);
  assert.equal(staggerDelay({ staggerMs: 0, jitterMs: 0, random: () => 1 }), 0);
});

test('kick reasons are flattened into readable chat text', () => {
  const bot = new RealBot({ name: 'Bobthechicken' });
  const reason = {
    type: 'compound',
    value: {
      extra: { type: 'list', value: { type: 'string', value: ['Invalid move player packet received'] } },
      text: { type: 'string', value: '' }
    }
  };
  assert.equal(bot._formatKickReason(reason), 'Invalid move player packet received');
  assert.equal(bot._formatKickReason('plain reason'), 'plain reason');
  assert.equal(bot._formatKickReason(null), 'null');
});

function authHarness({ loginPassword = 'secret', registerPassword = null, registerOnFirstJoin = false, authRegistrationEnabled = false, reply = null } = {}) {
  const real = new RealBot({ name: 'Bobthechicken', loginPassword, registerPassword, registerOnFirstJoin, authRegistrationEnabled, authCommandsEnabled: true, authDelayMs: 0, authTimeoutMs: 500 });
  const commands = [];
  const fake = {
    entity: {},
    physicsEnabled: true,
    chat(line) {
      commands.push(line);
      const text = reply ? reply(line) : (line.startsWith('/register') ? 'Successfully registered!' : 'Successfully logged in!');
      setImmediate(() => real._testChat(text));
    },
    clearControlStates() {},
    quit() {}
  };
  real.bot = fake;
  real.connected = true;
  real.spawned = true;
  real.onChat = (listener) => { real._testChat = listener; return () => {}; };
  return { real, commands, fake };
}

test('shutdown abort wakes a reconnect sleep immediately', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = sleep(60000, controller.signal);
  controller.abort();
  await pending;
  assert.ok(Date.now() - started < 1000);
});

test('periodic activity verifies the session without fabricating movement', () => {
  const real = new RealBot({ name: 'Bobthechicken' });
  let swings = 0;
  real.bot = {
    entity: { onGround: true },
    pathfinder: { isMoving: () => false },
    swingArm() { swings++; }
  };
  real.connected = true;
  real.spawned = true;
  real.authenticated = true;
  real.health = 20;

  real._antiAfkPulse();
  real._antiAfkPulse();
  real._antiAfkPulse();
  assert.equal(swings, 3);
  real._antiAfkPulse();
  assert.equal(swings, 4);
  assert.equal(real._antiAfkJumpTimer, null, 'V6 never fabricates movement to defeat idle kicks');
  real._stopAntiAfk();
  assert.equal(real._antiAfkTimer, null);
  assert.equal(real._antiAfkJumpTimer, null);
});

test('a bot with a password stays unauthenticated until the server confirms login', async () => {
  const { real, commands } = authHarness({ loginPassword: 'secret' });
  assert.equal(real.ready, false);
  assert.equal(real.authenticated, false);
  const result = await real._handleLoginCommands();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(real.authenticated, true);
  assert.equal(real.authConfirmed, true);
  assert.equal(real.ready, true);
  assert.deepEqual(commands, ['/login secret']);
});

test('registration is confirmed before the login step when explicitly enabled', async () => {
  const { real, commands } = authHarness({ registerPassword: 'secret', loginPassword: 'secret', registerOnFirstJoin: true });
  const ok = await real._handleLoginCommands();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(commands, ['/register secret secret', '/login secret']);
  assert.equal(real.authenticated, true);

  const failed = authHarness({
    registerPassword: 'secret', loginPassword: 'secret', registerOnFirstJoin: true,
    reply: (line) => line.startsWith('/register') ? 'Successfully registered!' : 'Wrong password. Try again.'
  });
  const denied = await failed.real._handleLoginCommands();
  assert.equal(denied.ok, false);
  assert.match(denied.error, /wrong password/i);
  assert.equal(failed.real.authenticated, false);
});

test('existing accounts send only /login and never /register by default', async () => {
  const { real, commands } = authHarness({ registerPassword: 'secret', loginPassword: 'secret' });
  const result = await real._handleLoginCommands();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(commands, ['/login secret']);
  assert.equal(real.hasRegistered, false);
});

test('a login for an unregistered account automatically registers once then logs in', async () => {
  let loginAttempts = 0;
  const { real, commands } = authHarness({
    registerPassword: 'secret', loginPassword: 'secret', registerOnFirstJoin: false, authRegistrationEnabled: true,
    reply: (line) => {
      if (line.startsWith('/register')) return 'Successfully registered!';
      loginAttempts++;
      return loginAttempts === 1 ? 'You are not registered.' : 'Login successful.';
    }
  });
  const result = await real._handleLoginCommands();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(commands, ['/login secret', '/register secret secret', '/login secret']);
  assert.equal(real.hasRegistered, true);
  assert.equal(real.authenticated, true);
});

test('status scans are skipped until a live bot is ready', () => {
  const { findBlocks } = require('../src/actions/common');
  const fake = {
    ready: false,
    position: { x: 0, y: 64, z: 0 },
    getBlock() { throw new Error('world not loaded'); }
  };
  assert.deepEqual(findBlocks(fake, ['stone']), []);
  assert.deepEqual(findBlocks(null, ['stone']), []);
  const real = new RealBot({ name: 'Bobthechicken' });
  real.bot = {};
  real.connected = true;
  real.spawned = true;
  assert.equal(real._blockAt({ x: 0, y: 64, z: 0 }), null);
});

test('password auth can be disabled for a server without a plugin', () => {
  const real = new RealBot({ authCommandsEnabled: true,  name: 'Bobthechicken', authEnabled: false, loginPassword: 'secret', registerPassword: 'secret' });
  assert.equal(real.passwordRequired, false);
});

test('register is only sent when registration is opt-in', async () => {
  const { real, commands } = authHarness({ registerPassword: 'secret', loginPassword: 'secret' });
  const first = await real._handleLoginCommands();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(commands, ['/login secret']);

  commands.length = 0;
  real.authenticated = false;
  const second = await real._handleLoginCommands();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(commands, ['/login secret']);
});

test('a handshake error fails the connection immediately instead of waiting for the spawn timeout', async () => {
  const handlers = new Map();
  const fake = {
    on(event, cb) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(cb); return this; },
    quit() {}
  };
  const real = new RealBot({
    name: 'Bobthechicken', createBot: () => fake, version: '1.21.4',
    loginPassword: '', registerPassword: '', connectTimeoutMs: 5000
  });
  const started = Date.now();
  const pending = real.connect({ timeoutMs: 5000 });
  const error = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
  for (const listener of handlers.get('error') || []) listener(error);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.match(result.error, /socket closed/);
  assert.ok(Date.now() - started < 1000, 'connect should not wait for the full timeout');
});

test('position packets are suppressed until password auth is released', () => {
  const writes = [];
  const fake = {
    _client: { write(name) { writes.push(name); return true; } },
    quit() {}
  };
  const real = new RealBot({ authCommandsEnabled: true,  name: 'Bobthechicken', loginPassword: 'secret', registerPassword: null, authEnabled: true });
  real.bot = fake;
  real.connected = true;
  real.spawned = true;
  real._lockMovement();
  fake._client.write('position_look', {});
  fake._client.write('position', {});
  fake._client.write('chat', {});
  assert.deepEqual(writes, ['chat']);
  assert.equal(real._movementLock, true);
  real._unlockMovement();
  fake._client.write('position_look', { x: 1, y: 64, z: 1, yaw: 0, pitch: 0, onGround: true });
  assert.deepEqual(writes, ['chat', 'position_look']);
  assert.equal(real._movementLock, false);

  // The write wrapper must not synthesise a duplicate tick_end. The client
  // tick scheduler owns the single per-tick tick_end (see
  // tests/connection-lifecycle.test.js).
  fake._client.write('position', { x: 1, y: 64, z: 1 });
  assert.deepEqual(writes.slice(-1), ['position']);
  assert.equal(writes.filter((name) => name === 'tick_end').length, 0);
});

test('AuthMe replies "Login successful." and "You are already registered." are accepted', async () => {
  const { real, commands } = authHarness({
    registerPassword: 'secret', loginPassword: 'secret', registerOnFirstJoin: true,
    reply: (line) => line.startsWith('/register') ? 'You are already registered.' : 'Login successful.'
  });
  const result = await real._handleLoginCommands();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(real.authenticated, true);
  assert.deepEqual(commands, ['/register secret secret', '/login secret']);
});

test('join throttles and spawn stalls share an exponential fleet cooldown', () => {
  const { isJoinStallError, throttleCooldown } = require('../src/bot/connection');
  assert.equal(isJoinStallError('timed out waiting for spawn'), true);
  assert.equal(isJoinStallError('connection closed before the bot became ready'), true);
  assert.equal(isJoinStallError('socket hang up'), false);
  assert.equal(throttleCooldown({ strikes: 1, throttleDelayMs: 90000, maxDelayMs: 600000 }), 90000);
  assert.equal(throttleCooldown({ strikes: 2, throttleDelayMs: 90000, maxDelayMs: 600000 }), 180000);
  assert.equal(throttleCooldown({ strikes: 9, throttleDelayMs: 90000, maxDelayMs: 600000 }), 600000);
  assert.equal(throttleCooldown({ strikes: 0, throttleDelayMs: 90000, maxDelayMs: 600000 }), 90000);
});

test('a post-login respawn does not wipe a confirmed password session', () => {
  const real = new RealBot({ authCommandsEnabled: true,  name: 'Bobthechicken', loginPassword: 'secret' });
  real.passwordRequired = true;
  real.authConfirmed = true;
  assert.equal(real._applySpawnAuth(), true);
  assert.equal(real.authenticated, true);

  const fresh = new RealBot({ authCommandsEnabled: true,  name: '10101000', roster: FLEET_NAMES, loginPassword: 'secret' });
  fresh.passwordRequired = true;
  fresh.authConfirmed = false;
  assert.equal(fresh._applySpawnAuth(), false);
  assert.equal(fresh.authenticated, false);
});

test('three consecutive movement rejections pause automatic retries', () => {
  assert.equal(MOVEMENT_KICK_PAUSE_THRESHOLD, 3);
  assert.deepEqual(movementRetryVerdict(1), { strikes: 1, pause: false, retry: true });
  assert.deepEqual(movementRetryVerdict(2), { strikes: 2, pause: false, retry: true });
  assert.deepEqual(movementRetryVerdict(3), { strikes: 3, pause: true, retry: false });
  assert.equal(movementRetryVerdict(99).pause, true);
  assert.equal(movementRetryVerdict(-4).strikes, 0);
});
