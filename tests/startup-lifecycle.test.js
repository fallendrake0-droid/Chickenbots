'use strict';

/**
 * BUG-10 / BUG-15: the supervisor contract of the entry points. Ctrl+C during a
 * long startup must shut down cleanly, and bad CLI values must be refused
 * before anything binds.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function run(args, { env = {}, timeoutMs = 15000, onSpawn = null, stdin = 'ignore' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: [stdin, 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    if (typeof onSpawn === 'function') onSpawn(child);
  });
}

test('a bad --port is refused with exit code 2 and a clear message', async () => {
  const result = await run(['src/index.js', '--port', 'abc']);
  assert.equal(result.code, 2);
  assert.match(`${result.stdout}${result.stderr}`, /--port needs a number/);
  assert.match(result.stdout, /Usage: node src\/index\.js/);
});

test('a missing --host value is refused instead of binding "undefined"', async () => {
  const result = await run(['src/index.js', '--host']);
  assert.equal(result.code, 2);
  assert.match(`${result.stdout}${result.stderr}`, /--host needs an address/);
});

test('SIGINT during a slow startup shuts down cleanly instead of being ignored', async () => {
  const result = await run(['src/index.js', '--simulate', '--no-dashboard'], {
    env: { CHICKENBOTS_STARTUP_DELAY_MS: '20000' },
    timeoutMs: 12000,
    onSpawn: (child) => { setTimeout(() => child.kill('SIGINT'), 1200); }
  });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.signal, null, 'the process exited on its own');
  assert.match(result.stdout, /shutting down/);
});

test('the CLI also registers its signal handlers before starting', async () => {
  // Keep stdin open so readline waits instead of closing on EOF.
  const result = await run(['src/cli.js', '--simulate'], {
    stdin: 'pipe',
    timeoutMs: 12000,
    onSpawn: (child) => { setTimeout(() => child.kill('SIGINT'), 1200); }
  });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout + result.stderr, /shutting down/);
});
