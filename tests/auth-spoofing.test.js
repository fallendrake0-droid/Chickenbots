'use strict';

/**
 * BUG-02: player chat must never be able to fake a login prompt or a login
 * confirmation. BUG-03: a password containing `$` must reach the server intact.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveAuthProfile, classifyAuthText, buildAuthCommand, redactAuthCommand } = require('../src/bot/authProfiles');
const { RealBot } = require('../src/bot/realBot');
const { FLEET_NAMES } = require('./support/fleet');

const authme = resolveAuthProfile('authme');

function spoofTest(profile, text) {
  const verdict = classifyAuthText(text, profile);
  assert.equal(verdict.kind, 'unknown', `${text} must not classify`);
  assert.equal(verdict.prompt, false);
  assert.equal(verdict.success, false);
  assert.equal(verdict.failure, false);
}

test('player chat shapes never classify as auth text', () => {
  const spoofs = [
    '<griefer> please login now',
    '<griefer> Successfully logged in',
    '<griefer> wrong password',
    '[ADMIN] <griefer> Login successful.',
    'griefer whispers to you: /login hunter2',
    '[griefer -> me] you are now logged in'
  ];
  for (const text of spoofs) spoofTest(authme, text);
  // The genuine system lines still classify.
  assert.equal(classifyAuthText('Please login with /login <password>', authme).kind, 'prompt');
  assert.equal(classifyAuthText('Login successful.', authme).kind, 'success');
  assert.equal(classifyAuthText('Successfully logged in!', authme).kind, 'success');
  assert.equal(classifyAuthText('Wrong password. Try again.', authme).kind, 'failure');
});

test('a spoofed success in player chat leaves the session authenticating', async () => {
  const real = new RealBot({
    roster: FLEET_NAMES,
    name: 'Bobthechicken',
    authProfile: 'authme',
    credentials: { password: 'secret-password' },
    authEnabled: true,
    authCommandsEnabled: true,
    authDelayMs: 1,
    authTimeoutMs: 120,
    authMaxAttempts: 1,
    loginPassword: 'secret-password',
    createBot: () => ({ chat() {}, clearControlStates() {}, quit() {}, entity: {} })
  });
  real.authenticated = false;
  real.bot = { entity: {}, chat() {}, clearControlStates() {}, quit() {} };
  real.connected = true;
  real.spawned = true;

  // A player line arrives through mineflayer's message event with position
  // 'chat'; a spoofed system line goes through profileless chat.
  real._ingestChatText('<griefer> Login successful.', 'message', { position: 'chat' });
  real._ingestChatText('Successfully logged in!', 'profileless_chat');
  real._ingestChatText('<griefer> please login with /login', 'player_chat');

  assert.equal(real.authenticated, false, 'player chat cannot authenticate the session');
  assert.equal(real.authRequiredManual, false, 'player chat cannot raise a manual auth gate');
  assert.ok(real.chatLog.some((entry) => /Login successful/.test(entry.text)), 'the line is still recorded for diagnostics');
  await real.disconnect('test');
});

test('server chat still drives authentication', () => {
  const real = new RealBot({
    roster: FLEET_NAMES,
    name: 'Bobthechicken',
    authProfile: 'authme',
    credentials: { password: 'secret-password' },
    authEnabled: true,
    authCommandsEnabled: true,
    createBot: () => ({ chat() {}, clearControlStates() {}, quit() {}, entity: {} })
  });
  real.bot = { entity: {}, chat() {}, clearControlStates() {}, quit() {} };
  const prompts = [];
  real.onChat((text, meta) => prompts.push({ text, serverOrigin: meta && meta.serverOrigin }));
  real._ingestChatText('Please login with /login <password>', 'systemChat');
  real._ingestChatText('<griefer> please login with /login <password>', 'message', { position: 'chat' });
  assert.equal(real.authPromptSeen, true);
  assert.equal(prompts.length, 2, 'both lines reach diagnostics');
  assert.equal(prompts[0].serverOrigin, true);
  assert.equal(prompts[1].serverOrigin, false);
});

test('a password with $ survives command construction and redaction', () => {
  const passwords = ['a$&b', '$1', '$`', "$'", '$$', 'p$&w', 'pre$1post'];
  for (const password of passwords) {
    const command = buildAuthCommand('/login {password}', password);
    assert.equal(command, `/login ${password}`, `literal password ${password}`);
    assert.equal(redactAuthCommand(command, password), '/login [redacted]');
  }
  assert.equal(buildAuthCommand('/register {password} {password}', 'a$&b'), '/register a$&b a$&b');
});
