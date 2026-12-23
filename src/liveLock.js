'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ROOT } = require('./config');

/**
 * A second live runtime would log in with the same roster and make the server
 * kick the first instance (duplicate login), which surfaces as a raw
 * EPIPE/ECONNRESET rather than a readable kick message. The dashboard and the
 * CLI both acquire this lock so one process owns the roster at a time.
 *
 * The file is created with O_EXCL, so two processes starting together cannot
 * both believe they won. A file left behind by a crashed process is reclaimed
 * once, never in a loop.
 *
 * Limitation: a pid can be reused by an unrelated process after a crash. The
 * recorded `startedAt` makes that visible in the message, but a stale lock from
 * a reused pid has to be removed by hand.
 */

const LOCK_VERSION = 1;

function readHolder(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!raw) return { pid: null, raw: '' };
  // Back-compat: the old file held a bare pid.
  if (/^\d+$/.test(raw)) return { pid: Number(raw), startedAt: null, hostname: null, argv0: null, legacy: true };
  try {
    const parsed = JSON.parse(raw);
    const pid = Number(parsed && parsed.pid);
    return {
      pid: Number.isFinite(pid) && pid > 0 ? pid : null,
      startedAt: parsed && parsed.startedAt ? String(parsed.startedAt) : null,
      hostname: parsed && parsed.hostname ? String(parsed.hostname) : null,
      argv0: parsed && parsed.argv0 ? String(parsed.argv0) : null,
      legacy: false
    };
  } catch (_) {
    return { pid: null, raw, corrupt: true };
  }
}

function holderAlive(holder) {
  if (!holder || !holder.pid) return false;
  if (holder.pid === process.pid) return true;
  try {
    process.kill(holder.pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user.
    return err.code === 'EPERM';
  }
}

function tryCreate(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: false, exists: true };
    throw err;
  }
  try {
    const payload = JSON.stringify({
      version: LOCK_VERSION,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      hostname: os.hostname(),
      argv0: process.argv[1] || process.argv[0] || null
    });
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true };
}

function acquireLiveLock({ root = ROOT } = {}) {
  const dir = path.join(root, 'data', 'runtime');
  const file = path.join(dir, 'live.pid');
  fs.mkdirSync(dir, { recursive: true });

  const attach = () => {
    const release = () => {
      const holder = readHolder(file);
      if (!holder || holder.pid !== process.pid) return false;
      try { fs.unlinkSync(file); } catch (_) { return false; }
      return true;
    };
    if (typeof process.once === 'function') process.once('exit', release);
    return { ok: true, file, pid: process.pid, release };
  };

  const first = tryCreate(file);
  if (first.ok) return attach();

  const holder = readHolder(file);
  if (holderAlive(holder)) return { ok: false, pid: holder.pid, file, holder };
  // Stale (dead pid, empty or unreadable file): reclaim exactly once.
  try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const second = tryCreate(file);
  if (second.ok) return attach();
  // Another process won the race between unlink and create.
  const racer = readHolder(file);
  return { ok: false, pid: racer && racer.pid ? racer.pid : null, file, holder: racer, raced: true };
}

module.exports = { acquireLiveLock, readHolder, holderAlive, LOCK_VERSION, _internals: { readHolder, holderAlive, tryCreate } };
