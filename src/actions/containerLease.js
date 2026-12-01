'use strict';

/**
 * Cooperative container leases shared by every InventoryManager in a process.
 *
 * Minecraft lets two clients open the same chest, but concurrent transfers can
 * race each other's read/modify/write cycle: both bots read 32 items, both
 * withdraw 32, and the chest's real contents disagree with both reports. The
 * server does not provide a cross-bot mutex, so the fleet serialises its own
 * opens by physical block position. Leases expire and hand off to the oldest
 * waiter, so a thrown transfer or a dead bot cannot pin a chest forever.
 */
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_TTL_MS = 30000;
const MAX_WAITERS = 32;

class ContainerLease {
  constructor({ now = Date.now, ttlMs = DEFAULT_TTL_MS, maxWaiters = MAX_WAITERS } = {}) {
    this.now = now;
    this.ttlMs = Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.maxWaiters = Math.max(1, Math.min(128, Number(maxWaiters) || MAX_WAITERS));
    this.held = new Map();
    this.stats = { acquired: 0, released: 0, handedOff: 0, timedOut: 0, expired: 0, full: 0 };
  }

  keyFor(position) {
    if (!position || ![position.x, position.y, position.z].every((value) => Number.isFinite(Number(value)))) return null;
    return `${Math.floor(Number(position.x))},${Math.floor(Number(position.y))},${Math.floor(Number(position.z))}`;
  }

  _clearTimer(entry) {
    if (entry && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  _armTimer(key, entry) {
    this._clearTimer(entry);
    entry.timer = setTimeout(() => this._expire(key), Math.max(100, entry.expiresAt - this.now()));
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  _expire(key) {
    const entry = this.held.get(key);
    if (!entry) return;
    if (entry.expiresAt > this.now()) {
      this._armTimer(key, entry);
      return;
    }
    this.stats.expired += 1;
    this._handoff(key, entry);
  }

  _handoff(key, entry) {
    this._clearTimer(entry);
    // Skip waiters whose timeout already resolved; their timer removes them,
    // but a race between timeout and handoff must never grant a dead waiter.
    while (entry.waiters && entry.waiters.length) {
      const waiter = entry.waiters.shift();
      if (waiter.done) continue;
      waiter.done = true;
      clearTimeout(waiter.timer);
      entry.owner = waiter.owner;
      entry.expiresAt = this.now() + this.ttlMs;
      this.stats.handedOff += 1;
      this._armTimer(key, entry);
      waiter.resolve({ ok: true, key, owner: waiter.owner, waited: true });
      return;
    }
    this.held.delete(key);
  }

  acquire(position, { owner = 'unknown', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const key = this.keyFor(position);
    if (!key) return Promise.resolve({ ok: false, code: 'INVALID_CONTAINER', error: 'container position is not finite' });
    let entry = this.held.get(key);
    if (entry && entry.expiresAt <= this.now()) {
      this.stats.expired += 1;
      this._handoff(key, entry);
      entry = this.held.get(key);
    }
    if (!entry) {
      const at = this.now();
      entry = { key, owner, expiresAt: at + this.ttlMs, waiters: [] };
      this.held.set(key, entry);
      this._armTimer(key, entry);
      this.stats.acquired += 1;
      return Promise.resolve({ ok: true, key, owner, waited: false });
    }
    if (entry.owner === owner) {
      entry.expiresAt = this.now() + this.ttlMs;
      this._armTimer(key, entry);
      this.stats.acquired += 1;
      return Promise.resolve({ ok: true, key, owner, reentrant: true, waited: false });
    }
    if (entry.waiters.length >= this.maxWaiters) {
      this.stats.full += 1;
      return Promise.resolve({ ok: false, code: 'CONTAINER_BUSY', error: `container ${key} has too many waiters`, holder: entry.owner });
    }
    return new Promise((resolve) => {
      const waiter = { owner, resolve, done: false, timer: null };
      waiter.timer = setTimeout(() => {
        if (waiter.done) return;
        waiter.done = true;
        const current = this.held.get(key);
        if (current) current.waiters = current.waiters.filter((item) => item !== waiter);
        this.stats.timedOut += 1;
        resolve({ ok: false, code: 'CONTAINER_BUSY', error: `container ${key} is busy (held by ${entry.owner})`, holder: entry.owner });
      }, Math.max(100, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
      entry.waiters.push(waiter);
    });
  }

  release(position, owner = null) {
    const key = this.keyFor(position);
    if (!key) return { ok: false, error: 'invalid container position' };
    const entry = this.held.get(key);
    if (!entry) return { ok: true, released: false };
    if (owner && entry.owner !== owner) return { ok: false, error: `container ${key} is held by ${entry.owner}`, owner: entry.owner };
    this.stats.released += 1;
    const releasedBy = entry.owner;
    this._handoff(key, entry);
    return { ok: true, released: true, owner: releasedBy };
  }

  status() {
    for (const key of [...this.held.keys()]) this._expire(key);
    return {
      held: [...this.held.entries()].map(([key, entry]) => ({
        key, owner: entry.owner, expiresAt: entry.expiresAt, waiters: entry.waiters.length
      })),
      stats: { ...this.stats }
    };
  }
}

const containerLeases = new ContainerLease();

module.exports = { ContainerLease, containerLeases, DEFAULT_TIMEOUT_MS, DEFAULT_TTL_MS };
