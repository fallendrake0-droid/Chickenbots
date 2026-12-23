'use strict';

/**
 * Regression tests for BUG-32 (retired-host list), BUG-33 (retired skin
 * configuration) and BUG-34 (build id in a worktree or without .git).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { RETIRED_HOSTS } = require('../src/branding');
const { gitRevision, resolveGitDir, buildInfo } = require('../src/dashboard/buildInfo');

function tmpdir(prefix = 'cb-build-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test('the retired-host list is project data, not a literal in the validator (BUG-32)', () => {
  assert.deepEqual(RETIRED_HOSTS, ['empismp.aternos.me', 'bgc1-d99x.aternos.me']);
  assert.ok(Object.isFrozen(RETIRED_HOSTS));
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'config.js'), 'utf8');
  assert.ok(!source.includes("'empismp.aternos.me'"), 'config.js must not hard-code the host list');
  assert.ok(source.includes('RETIRED_HOSTS'), 'config.js reads the shared list');
});

test('the join skin command is reported as retired, not as live configuration (BUG-33)', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'server.js'), 'utf8');
  assert.match(server, /joinSkin: \{ retired: true, enabled: false, command: null, delayMs: null \}/);
});

test('a worktree .git file resolves to the real commit (BUG-34)', () => {
  const root = tmpdir();
  const common = path.join(root, 'main-git');
  const gitDir = path.join(common, 'worktrees', 'wt');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(path.join(common, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feature\n');
  const sha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  fs.writeFileSync(path.join(common, 'refs', 'heads', 'feature'), `${sha}\n`);
  // A linked worktree: `.git` is a file pointing at the per-worktree gitdir.
  fs.writeFileSync(path.join(root, '.git'), `gitdir: ${gitDir}\n`);

  const resolved = resolveGitDir(root);
  assert.equal(resolved.gitDir, gitDir);
  assert.equal(resolved.commonDir, common);
  assert.equal(withEnv('CHICKENBOTS_BUILD_SHA', undefined, () => withEnv('GIT_COMMIT', undefined, () => withEnv('GITHUB_SHA', undefined, () => gitRevision(root)))), sha);
});

test('a detached worktree HEAD resolves directly (BUG-34)', () => {
  const root = tmpdir();
  const gitDir = path.join(root, 'elsewhere', 'git');
  fs.mkdirSync(gitDir, { recursive: true });
  const sha = 'ffffffffffffffffffffffffffffffffffffffff';
  fs.writeFileSync(path.join(gitDir, 'HEAD'), `${sha}\n`);
  fs.writeFileSync(path.join(root, '.git'), `gitdir: ${path.relative(root, gitDir)}\n`);
  assert.equal(withEnv('CHICKENBOTS_BUILD_SHA', undefined, () => withEnv('GIT_COMMIT', undefined, () => withEnv('GITHUB_SHA', undefined, () => gitRevision(root)))), sha);
});

test('without any git metadata the build id says nogit once, never null (BUG-34)', () => {
  const root = tmpdir();
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'probe', version: '9.9.9' }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'index.js'), 'module.exports = 1;\n');
  fs.mkdirSync(path.join(root, 'public'));
  fs.writeFileSync(path.join(root, 'public', 'app.js'), 'x\n');
  const info = withEnv('CHICKENBOTS_BUILD_SHA', undefined, () => withEnv('GIT_COMMIT', undefined, () => withEnv('GITHUB_SHA', undefined, () => buildInfo({ root, publicDir: path.join(root, 'public') }))));
  assert.equal(info.gitCommit, null);
  assert.equal(info.gitShort, null);
  assert.match(info.buildId, /^9\.9\.9\+nogit\.[0-9a-f]{12}\.[0-9a-f]{12}$/);
  assert.ok(!info.buildId.includes('null'), info.buildId);
});

test('CHICKENBOTS_BUILD_SHA identifies a packaged build (BUG-34)', () => {
  const root = tmpdir();
  assert.equal(withEnv('CHICKENBOTS_BUILD_SHA', '1234abc', () => gitRevision(root)), '1234abc');
  assert.equal(withEnv('CHICKENBOTS_BUILD_SHA', 'not-a-sha', () => withEnv('GIT_COMMIT', 'abcdef1', () => gitRevision(root))), 'abcdef1');
});

test('shutdown waits for the connection loop and closes watchers (BUG-56)', async () => {
  const { createRuntime } = require('../src/runtime');
  const { CustomSchematicStore } = require('../src/building/customLibrary');
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  try {
    // A connection attempt in flight must be awaited (bounded), not abandoned.
    let settled = 0;
    runtime.connectLoop = new Promise((resolve) => setTimeout(() => { settled += 1; resolve('connected'); }, 20));
    // A watcher that would keep the process alive.
    const dir = tmpdir('cb-custom-');
    const store = new CustomSchematicStore({ dir, watch: true });
    const closed = [];
    store.watcher = { close: () => closed.push('closed') };
    runtime.library.custom = store;
    let saved = 0;
    const originalSave = runtime.construction._save.bind(runtime.construction);
    runtime.construction._save = () => { saved += 1; return originalSave(); };

    await runtime.shutdown('test');
    assert.equal(settled, 1, 'the connect loop finished before shutdown returned');
    assert.deepEqual(closed, ['closed'], 'the schematic watcher is closed');
    assert.equal(store.watcher, null);
    assert.equal(saved, 1, 'the construction ledger is written once more');
  } finally {
    await runtime.shutdown('test cleanup');
  }
});
