'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { InventoryManager } = require('../src/actions/inventory');
const { ContainerLease } = require('../src/actions/containerLease');
const { ResourceLedger } = require('../src/team/resourceLedger');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');

test('a stored bed is withdrawn and verified before PLACE_BED can use it', async () => {
  const world = new MockWorld({ flat: true, seed: 77 });
  const surface = world.surfaceY(2, 0) + 1;
  const chest = { x: 2, y: surface, z: 0 };
  world.setBlock(chest, 'chest');
  const bot = new MockBot({ name: '10101000', world, inventory: {}, position: { x: 0, y: surface, z: 0 } });
  bot.containers.set(bot._chestStorageKey(chest), { white_bed: 2 });
  const ledger = new ResourceLedger();
  ledger.updateStorage('home:test', { position: chest, counts: { white_bed: 2 } });
  const inventory = new InventoryManager({ bot, ledger, home: { x: 0, y: surface, z: 0 } });
  assert.equal(bot.hasBed(), null);
  const acquired = await inventory.ensureBedFromStorage();
  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal(acquired.item, 'white_bed');
  assert.equal(acquired.source, 'home storage');
  assert.equal(bot.countItem('white_bed'), 1);
  assert.equal(bot.hasBed(), 'white_bed');
  assert.equal(ledger.storages.get('home:test').counts.white_bed, 1, 'the ledger reflects the withdrawal');
});

test('a bed is withdrawn from any registered storage, not only the nearest chest', async () => {
  const world = new MockWorld({ flat: true, seed: 77 });
  const surface = world.surfaceY(0, 0) + 1;
  const near = { x: 2, y: surface, z: 0 };
  const far = { x: 9, y: surface, z: 0 };
  world.setBlock(near, 'chest');
  world.setBlock(far, 'chest');
  const bot = new MockBot({ name: '10101000', world, inventory: {}, position: { x: 0, y: surface, z: 0 } });
  bot.containers.set(bot._chestStorageKey(near), { cobblestone: 32 });
  bot.containers.set(bot._chestStorageKey(far), { white_bed: 1 });
  const ledger = new ResourceLedger();
  ledger.updateStorage('near:empty', { position: near, counts: { cobblestone: 32 } });
  ledger.updateStorage('far:beds', { position: far, counts: { white_bed: 1 } });
  const inventory = new InventoryManager({ bot, ledger, home: { x: 0, y: surface, z: 0 } });

  const acquired = await inventory.ensureBedFromStorage();

  assert.equal(acquired.ok, true, JSON.stringify(acquired));
  assert.equal(acquired.storage.x, far.x, 'the chest that actually holds a bed is searched');
  assert.equal(acquired.source, 'home storage');
  assert.equal(bot.countItem('white_bed'), 1);
  assert.equal(ledger.storages.get('far:beds').counts.white_bed, undefined);
  assert.equal(ledger.storages.get('near:empty').counts.cobblestone, 32, 'the empty chest keeps its contents');
});

test('a container inside Minecraft reach still accepts a deposit after a short arrival', async () => {
  const world = new MockWorld({ flat: true, seed: 77 });
  const surface = world.surfaceY(0, 0) + 1;
  const chest = { x: 2, y: surface, z: 0 };
  world.setBlock(chest, 'chest');
  const bot = new MockBot({ name: '10101000', world, inventory: { cobblestone: 5 }, position: { x: 0, y: surface, z: 0 } });
  const ledger = new ResourceLedger();
  ledger.updateStorage('home:test', { position: chest, counts: {} });
  const inventory = new InventoryManager({ bot, ledger, home: { x: 0, y: surface, z: 0 } });

  bot.goTo = async () => ({
    ok: false,
    code: 'ARRIVAL_UNVERIFIED',
    error: 'pathfinder reported success but the bot is not within 3 blocks of the destination',
    position: { ...bot.position }
  });

  const result = await inventory.deposit('cobblestone', 5);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.count, 5);
  assert.equal(bot.countItem('cobblestone'), 0);
  const window = await bot.openContainer(chest);
  assert.equal(window.items().cobblestone, 5);
  await window.close();
});

test('a stale nearest storage row does not hide a live farther chest', async () => {
  const world = new MockWorld({ flat: true, seed: 77 });
  const surface = world.surfaceY(0, 0) + 1;
  const dead = { x: 1, y: surface, z: 0 };
  const live = { x: 3, y: surface, z: 0 };
  world.setBlock(live, 'chest');
  const bot = new MockBot({ name: '10101000', world, inventory: { cobblestone: 2 }, position: { x: 0, y: surface, z: 0 } });
  bot.containers.set(bot._chestStorageKey(live), {});
  bot.goTo = async () => ({ ok: true });
  const ledger = new ResourceLedger();
  ledger.updateStorage('dead:near', { position: dead, counts: { cobblestone: 32 } });
  ledger.updateStorage('live:far', { position: live, counts: {} });
  const inventory = new InventoryManager({ bot, ledger });

  const found = await inventory.findStorage();
  assert.deepEqual(found.position, live, 'the stale air block must not win over a real chest');

  const result = await inventory.deposit('cobblestone', 2);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(bot.countItem('cobblestone'), 0);
  const window = await bot.openContainer(live);
  assert.equal(window.items().cobblestone, 2);
  await window.close();
});

test('a failed route to a crafting-table site never reports a placement attempt', async () => {
  const world = new MockWorld({ flat: true, seed: 91 });
  const surface = world.surfaceY(0, 0) + 1;
  const bot = new MockBot({ name: 'Bobthechicken', world, inventory: { oak_planks: 4 }, position: { x: 0, y: surface, z: 0 } });
  let placements = 0;
  const placeBlock = bot.placeBlock.bind(bot);
  bot.placeBlock = async (...args) => { placements++; return placeBlock(...args); };
  bot.goTo = async () => ({ ok: false, error: 'no route' });
  const inventory = new InventoryManager({ bot, home: { x: 0, y: surface, z: 0 } });

  const result = await inventory.ensureCraftingTable();

  assert.equal(result.ok, false);
  assert.match(result.error, /cannot reach the crafting-table site/);
  assert.equal(placements, 0, 'placeBlock is not called after an unreachable route');
  assert.equal(bot.countItem('crafting_table'), 1, 'the crafted table stays in the inventory for a later attempt');
});

test('a thrown deposit closes the container window instead of leaking it', async () => {
  let closed = 0;
  const bot = {
    name: '10101000',
    position: { x: 0, y: 65, z: 0 },
    inventory: { cobblestone: 5 },
    countItem(name) { return this.inventory[name] || 0; },
    goTo: async () => ({ ok: true }),
    openContainer: async () => ({
      ok: true,
      items: () => ({}),
      deposit: async () => { throw new Error('transport lost during deposit'); },
      close: async () => { closed++; return { ok: true }; }
    })
  };
  const inventory = new InventoryManager({ bot });
  await assert.rejects(
    () => inventory.deposit('cobblestone', 1, { x: 2, y: 65, z: 0 }),
    /transport lost during deposit/
  );
  assert.equal(closed, 1, 'the window must be closed even when deposit throws');
});

test('a thrown withdraw closes the container window instead of leaking it', async () => {
  let closed = 0;
  const bot = {
    name: '10101000',
    position: { x: 0, y: 65, z: 0 },
    inventory: {},
    countItem(name) { return this.inventory[name] || 0; },
    goTo: async () => ({ ok: true }),
    openContainer: async () => ({
      ok: true,
      items: () => ({}),
      withdraw: async () => { throw new Error('transport lost during withdraw'); },
      close: async () => { closed++; return { ok: true }; }
    })
  };
  const inventory = new InventoryManager({ bot });
  await assert.rejects(
    () => inventory.withdraw('cobblestone', 1, { x: 2, y: 65, z: 0 }),
    /transport lost during withdraw/
  );
  assert.equal(closed, 1, 'the window must be closed even when withdraw throws');
});

test('furnace placement uses the bot position when no home is configured', async () => {
  const placed = [];
  const world = {
    blockNameAt(x, y, z) {
      if (y === 63) return 'stone';
      if (placed.some((pos) => pos.x === x && pos.y === y && pos.z === z)) return 'furnace';
      return 'air';
    }
  };
  const bot = {
    name: '10101000',
    ready: true,
    position: { x: 0, y: 64, z: 0 },
    inventory: { furnace: 1 },
    world,
    countItem(name) { return this.inventory[name] || 0; },
    getBlock(pos) { return { name: world.blockNameAt(pos.x, pos.y, pos.z) }; },
    goTo: async () => ({ ok: true }),
    placeBlock: async (pos) => { placed.push({ ...pos }); return { ok: true }; }
  };
  const inventory = new InventoryManager({ bot, home: null });
  const result = await inventory.ensureFurnace();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.placed, true);
  assert.equal(placed.length, 1, 'the furnace must be placed at the chosen free site');
  assert.equal(world.blockNameAt(placed[0].x, placed[0].y, placed[0].z), 'furnace');
});

function leaseBot(name, active) {
  return {
    name,
    dimension: 'overworld',
    position: { x: 0, y: 64, z: 0 },
    inventory: { cobblestone: 8 },
    countItem(item) { return this.inventory[item] || 0; },
    addItem(item, count = 1) { this.inventory[item] = (this.inventory[item] || 0) + count; },
    removeItem(item, count = 1) { this.inventory[item] = Math.max(0, (this.inventory[item] || 0) - count); },
    goTo: async () => ({ ok: true }),
    async openContainer() {
      active.now += 1;
      active.max = Math.max(active.max, active.now);
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        ok: true,
        items: () => ({ cobblestone: 64 }),
        deposit: async (item, count) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return { ok: true, item, count };
        },
        close: async () => { active.now -= 1; return { ok: true }; }
      };
    }
  };
}

test('two bots cannot open and transfer through the same chest concurrently', async () => {
  const leases = new ContainerLease({ ttlMs: 2000 });
  const active = { now: 0, max: 0 };
  const pos = { x: 2, y: 64, z: 0 };
  const a = new InventoryManager({ bot: leaseBot('10101000', active), containerLeases: leases, containerLeaseTimeoutMs: 1000 });
  const b = new InventoryManager({ bot: leaseBot('01010100', active), containerLeases: leases, containerLeaseTimeoutMs: 1000 });
  const [ra, rb] = await Promise.all([
    a.deposit('cobblestone', 1, pos),
    b.deposit('cobblestone', 1, pos)
  ]);
  assert.equal(ra.ok, true, JSON.stringify(ra));
  assert.equal(rb.ok, true, JSON.stringify(rb));
  assert.equal(active.max, 1, 'the second transfer must wait for the first window to close');
  assert.equal(active.now, 0, 'both windows must be closed');
  assert.equal(leases.status().held.length, 0, 'the lease must be released');
});

test('a container waiter times out with CONTAINER_BUSY instead of opening concurrently', async () => {
  const leases = new ContainerLease({ ttlMs: 5000 });
  const pos = { x: 3, y: 64, z: 0 };
  const first = await leases.acquire(pos, { owner: '10101000', timeoutMs: 100 });
  assert.equal(first.ok, true);
  const second = await leases.acquire(pos, { owner: '01010100', timeoutMs: 20 });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'CONTAINER_BUSY');
  leases.release(pos, '10101000');
  const third = await leases.acquire(pos, { owner: '01010100', timeoutMs: 100 });
  assert.equal(third.ok, true, 'the release must hand the container to the next waiter');
  leases.release(pos, '01010100');
});

test('a stale owner token cannot release a reconnect replacement lease', async () => {
  const leases = new ContainerLease({ ttlMs: 5000 });
  const pos = { x: 9, y: 64, z: 0 };
  const first = await leases.acquire(pos, { owner: '10101000', token: 'old-connection' });
  assert.equal(first.ok, true);
  assert.equal(first.token, 'old-connection');
  const stale = leases.release(pos, '10101000', 'some-earlier-token');
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'LEASE_OWNER_MISMATCH');
  assert.equal(leases.status().held.length, 1, 'a stale finally must not unlock the live lease');
  const released = leases.release(pos, '10101000', first.token);
  assert.equal(released.ok, true);
  assert.equal(leases.status().held.length, 0);
});

test('a disconnect sweep releases every container lease held by that bot', async () => {
  const leases = new ContainerLease({ ttlMs: 5000 });
  const a = { x: 10, y: 64, z: 0 };
  const b = { x: 11, y: 64, z: 0 };
  assert.equal((await leases.acquire(a, { owner: '10101000' })).ok, true);
  assert.equal((await leases.acquire(b, { owner: '10101000' })).ok, true);
  const waiter = leases.acquire(a, { owner: '01010100', timeoutMs: 100 });
  const swept = leases.releaseOwner('10101000');
  assert.equal(swept.released, 2);
  const handed = await waiter;
  assert.equal(handed.ok, true, 'the waiter must receive the freed container');
  assert.equal(leases.status().held.every((entry) => entry.owner !== '10101000'), true);
});

test('a close failure still releases the container lease for the next bot', async () => {
  const leases = new ContainerLease({ ttlMs: 5000 });
  const pos = { x: 4, y: 64, z: 0 };
  const bot = {
    name: '10101000',
    position: { x: 0, y: 64, z: 0 },
    inventory: { cobblestone: 8 },
    countItem(item) { return this.inventory[item] || 0; },
    goTo: async () => ({ ok: true }),
    openContainer: async () => ({
      ok: true,
      items: () => ({}),
      deposit: async () => { throw new Error('deposit lost'); },
      close: async () => { throw new Error('close lost'); }
    })
  };
  const inventory = new InventoryManager({ bot, containerLeases: leases, containerLeaseTimeoutMs: 200 });
  await assert.rejects(() => inventory.deposit('cobblestone', 1, pos), /deposit lost/);
  assert.equal(leases.status().held.length, 0, 'a close error must not pin the chest until the TTL');
});
