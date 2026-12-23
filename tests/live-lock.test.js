'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { acquireLiveLock } = require('../src/liveLock');

test('the live lock names its file, refuses a live owner, and releases cleanly', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenbots-live-lock-'));
  try {
    const dir = path.join(root, 'data', 'runtime');
    const file = path.join(dir, 'live.pid');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, String(process.ppid));

    const held = acquireLiveLock({ root });
    assert.equal(held.ok, false);
    assert.equal(held.pid, process.ppid);
    assert.equal(held.file, file, 'the refusal must say where the lock lives');

    fs.unlinkSync(file);
    const owned = acquireLiveLock({ root });
    assert.equal(owned.ok, true);
    assert.equal(owned.file, file);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(written.pid, process.pid, 'the holder is recorded as JSON');
    assert.ok(written.startedAt && written.hostname, 'the record names when and where it was taken');
    owned.release();
    assert.equal(fs.existsSync(file), false, 'release removes the lock it owns');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stale lock from a dead pid is reclaimed exactly once', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenbots-live-lock-'));
  try {
    const dir = path.join(root, 'data', 'runtime');
    const file = path.join(dir, 'live.pid');
    fs.mkdirSync(dir, { recursive: true });
    // A pid that is certainly not running (well above any real pid limit).
    fs.writeFileSync(file, '4194303');
    const owned = acquireLiveLock({ root });
    assert.equal(owned.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
    owned.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an empty or corrupt lock file is treated as stale', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenbots-live-lock-'));
  try {
    const dir = path.join(root, 'data', 'runtime');
    const file = path.join(dir, 'live.pid');
    fs.mkdirSync(dir, { recursive: true });
    for (const content of ['', 'not json at all', '{"pid":0}']) {
      fs.writeFileSync(file, content);
      const owned = acquireLiveLock({ root });
      assert.equal(owned.ok, true, `reclaimed ${JSON.stringify(content)}`);
      owned.release();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a legacy plain-pid lock is still understood', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenbots-live-lock-'));
  try {
    const dir = path.join(root, 'data', 'runtime');
    const file = path.join(dir, 'live.pid');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, String(process.ppid));
    const held = acquireLiveLock({ root });
    assert.equal(held.ok, false);
    assert.equal(held.pid, process.ppid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('two processes starting together: exactly one owns the lock', async () => {
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenbots-live-lock-race-'));
  const script = `
    const { acquireLiveLock } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'liveLock'))});
    const lock = acquireLiveLock({ root: ${JSON.stringify(root)} });
    process.stdout.write(JSON.stringify({ ok: lock.ok, pid: lock.pid }));
    if (lock.ok) setTimeout(() => lock.release(), 300);
  `;
  try {
    const run = () => new Promise((resolve) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('close', () => resolve(out));
    });
    const results = await Promise.all([run(), run(), run()]);
    const parsed = results.map((text) => JSON.parse(text));
    assert.equal(parsed.filter((result) => result.ok).length, 1, JSON.stringify(parsed));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('release only removes a lock this process still owns', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenbots-live-lock-'));
  try {
    const owned = acquireLiveLock({ root });
    assert.equal(owned.ok, true);
    // Somebody else replaced the lock; our release must not delete theirs.
    fs.writeFileSync(owned.file, JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
    assert.equal(owned.release(), false);
    assert.equal(fs.existsSync(owned.file), true);
    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
