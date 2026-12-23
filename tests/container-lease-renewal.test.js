'use strict';

/**
 * BUG-11: a container lease must not expire under a holder that is still
 * transferring. Renewal is the holder's job; expiry without renewal is
 * unchanged.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ContainerLease } = require('../src/actions/containerLease');

const POSITION = { x: 10, y: 64, z: -3 };

function clocked(ttlMs = 30000) {
  let now = 1_000_000;
  const lease = new ContainerLease({ now: () => now, ttlMs });
  return { lease, advance: (ms) => { now += ms; }, at: () => now };
}

test('a holder that renews keeps the lease past the original TTL', async () => {
  const { lease, advance } = clocked();
  const first = await lease.acquire(POSITION, { owner: 'A' });
  assert.equal(first.ok, true);

  let granted = null;
  const waiting = lease.acquire(POSITION, { owner: 'B', timeoutMs: 120000 }).then((result) => { granted = result; return result; });

  for (let i = 0; i < 6; i++) {
    advance(10000);
    const renewed = lease.renew(POSITION, 'A', first.token);
    assert.equal(renewed.ok, true, `renewal ${i} failed`);
    assert.equal(granted, null, 'B must still be waiting');
  }
  assert.equal(lease.stats.renewed, 6);
  assert.equal(lease.stats.expired, 0);

  lease.release(POSITION, 'A', first.token);
  const result = await waiting;
  assert.equal(result.ok, true);
  assert.equal(result.owner, 'B');
  assert.equal(result.waited, true);
});

test('without renewal the lease still expires and hands off', async () => {
  const { lease, advance } = clocked();
  const first = await lease.acquire(POSITION, { owner: 'A' });
  advance(30001);
  const second = await lease.acquire(POSITION, { owner: 'B', timeoutMs: 500 });
  assert.equal(second.ok, true);
  assert.equal(second.owner, 'B');
  assert.ok(lease.stats.expired >= 1);
  lease.release(POSITION, 'B', second.token);
  // The stale holder can no longer release the container.
  const stale = lease.release(POSITION, 'A', first.token);
  assert.equal(stale.ok, true, 'releasing an unheld container is a no-op');
});

test('renewal is refused for a different owner, a stale token or a lost lease', async () => {
  const { lease, advance } = clocked();
  const first = await lease.acquire(POSITION, { owner: 'A' });
  const wrongOwner = lease.renew(POSITION, 'B', first.token);
  assert.equal(wrongOwner.ok, false);
  assert.equal(wrongOwner.code, 'LEASE_OWNER_MISMATCH');
  const wrongToken = lease.renew(POSITION, 'A', 'not-the-token');
  assert.equal(wrongToken.ok, false);
  assert.equal(wrongToken.code, 'LEASE_OWNER_MISMATCH');

  advance(30001);
  const expired = lease.renew(POSITION, 'A', first.token);
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'LEASE_EXPIRED');

  const missing = lease.renew({ x: 1, y: 2, z: 3 }, 'A', first.token);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'LEASE_LOST');
  assert.equal(lease.stats.refusedRenew, 2);
});
