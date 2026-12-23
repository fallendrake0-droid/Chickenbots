'use strict';

const { Logger } = require('../logger');
const { config } = require('../config');
const { distance } = require('../util/vec');
const { categoryOf, bestTool, FOODS, LOGS, PLANKS, BED_NAMES, inventorySlotUsage } = require('../world/items');
const { findBlocks } = require('./common');
const { containerLeases: sharedContainerLeases, DEFAULT_TIMEOUT_MS: CONTAINER_LEASE_TIMEOUT_MS } = require('./containerLease');

const TOOL_MATERIALS = {
  wooden_pickaxe: { oak_planks: 3, stick: 2 },
  wooden_axe: { oak_planks: 3, stick: 2 },
  stone_pickaxe: { cobblestone: 3, stick: 2 },
  stone_axe: { cobblestone: 3, stick: 2 },
  stone_sword: { cobblestone: 2, stick: 1 },
  iron_pickaxe: { iron_ingot: 3, stick: 2 },
  iron_sword: { iron_ingot: 2, stick: 1 },
  torch: { coal: 1, stick: 1 }
};

const CONTAINER_BLOCKS = Object.freeze(['chest', 'trapped_chest', 'barrel', 'shulker_box']);
// A full bot should use real storage at the work site before walking home. The
// scan is deliberately bounded: overflow is rare, but it must not become a
// full-column world walk on the autonomy tick. Barrels and shulker boxes are
// real containers too; treating only chests as storage made a nearby barrel
// look like bare ground.
const NEARBY_STORAGE_RADIUS = 8;
const DEFAULT_OVERFLOW_FREE_SLOTS = 4;
const DEFAULT_OVERFLOW_RATIO = 0.9;
const CONTAINER_NAMES = new Set(CONTAINER_BLOCKS);
const CHEST_NAMES = new Set(['chest', 'trapped_chest']);

/**
 * Inventory, storage and reserve management.
 *
 * Reserves are real counts (bot inventories plus verified storage), deposits
 * and withdrawals move items through container windows, and sharing between
 * teammates is a real toss (recorded as a ledger transfer).
 */
class InventoryManager {
  constructor({
    bot, ledger = null, memory = null, logger = null, home = null, containerLeases = null,
    containerLeaseTimeoutMs = CONTAINER_LEASE_TIMEOUT_MS, nearbyStorageRadius = NEARBY_STORAGE_RADIUS,
    overflowFreeSlots = DEFAULT_OVERFLOW_FREE_SLOTS, overflowRatio = DEFAULT_OVERFLOW_RATIO
  } = {}) {
    if (!bot) throw new Error('InventoryManager requires a bot');
    this.bot = bot;
    this.ledger = ledger;
    this.memory = memory;
    this.logger = logger || new Logger({ level: 'warn' });
    this.home = home ? { ...home } : null;
    this.homeStorage = null;
    this.containerLeases = containerLeases || sharedContainerLeases;
    this._containerLeaseSeq = 0;
    this._lastStorageScan = null;
    this.containerLeaseTimeoutMs = Math.max(100, Number(containerLeaseTimeoutMs) || CONTAINER_LEASE_TIMEOUT_MS);
    this.nearbyStorageRadius = Math.max(1, Math.min(32, Number(nearbyStorageRadius) || NEARBY_STORAGE_RADIUS));
    this.overflowFreeSlots = Math.max(1, Math.min(18, Number(overflowFreeSlots) || DEFAULT_OVERFLOW_FREE_SLOTS));
    this.overflowRatio = Math.max(0.5, Math.min(1, Number(overflowRatio) || DEFAULT_OVERFLOW_RATIO));
    this.stats = { deposited: 0, withdrawn: 0, shared: 0, crafted: 0, junkDropped: 0, overflowRuns: 0, overflowDropped: 0 };
    this.lastOverflow = null;
  }

  snapshot() {
    const items = Object.entries(this.bot.inventory || {}).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count, category: categoryOf(name) }))
      .sort((a, b) => b.count - a.count);
    const usage = this.slots();
    const pressure = this.pressure(usage);
    return {
      bot: this.bot.name,
      slotsUsed: usage.used,
      slotsFree: usage.free,
      capacity: usage.capacity,
      totalItems: items.reduce((s, i) => s + i.count, 0),
      items,
      food: items.filter((i) => FOODS[i.name]).reduce((s, i) => s + i.count, 0),
      tools: items.filter((i) => ['pickaxe', 'axe', 'shovel', 'sword', 'hoe'].includes(i.category)),
      blocks: items.filter((i) => i.category === 'block').reduce((s, i) => s + i.count, 0),
      full: usage.free <= 0,
      pressure,
      overflow: {
        strategy: 'nearby-container',
        nearbyRadius: this.nearbyStorageRadius,
        scan: {
          radius: this.nearbyStorageRadius, ySpan: 7, budgetMs: 8, method: 'findBlocks',
          last: this._lastStorageScan
        },
        triggerFreeSlots: this.overflowFreeSlots,
        triggerRatio: this.overflowRatio,
        containers: [...CONTAINER_BLOCKS],
        runs: this.stats.overflowRuns,
        dropped: this.stats.overflowDropped,
        last: this.lastOverflow
      }
    };
  }

  /** Slot pressure, not distinct item names: 36 slots can hold thousands of items. */
  pressure(usage = this.slots()) {
    const used = Math.max(0, Number(usage.used) || 0);
    const capacity = Math.max(1, Number(usage.capacity) || 36);
    const free = Math.max(0, capacity - used);
    const ratio = used / capacity;
    const ratioHit = ratio >= this.overflowRatio;
    const freeHit = free <= this.overflowFreeSlots;
    return {
      pressure: ratioHit || freeHit,
      used, free, capacity,
      ratio: Math.round(ratio * 1000) / 1000,
      freeSlots: free,
      triggerFreeSlots: this.overflowFreeSlots,
      triggerRatio: this.overflowRatio,
      reason: ratioHit ? 'slot-ratio' : (freeHit ? 'low-free-slots' : null)
    };
  }

  shouldOffload() { return this.pressure().pressure; }

  slots(capacity = 36) {
    if (typeof this.bot.inventorySlots === 'function') return this.bot.inventorySlots(capacity);
    return inventorySlotUsage(this.bot.inventory, capacity);
  }

  updateHome(home) { this.home = home ? { ...home } : null; }

  reserveStatus() {
    const targets = { ...config.reserves };
    const held = {};
    const shortages = [];
    for (const [item, target] of Object.entries(targets)) {
      let count = this.bot.countItem(item);
      if (item === 'food') {
        count = Object.entries(this.bot.inventory).filter(([n]) => FOODS[n]).reduce((s, [, c]) => s + c, 0);
      }
      held[item] = count;
      if (count < target) shortages.push({ item, have: count, target, missing: target - count });
    }
    return { targets, held, shortages, satisfied: shortages.length === 0 };
  }

  reportInventory() {
    if (this.ledger) this.ledger.updateBotInventory(this.bot.name, this.bot.inventory);
    return this.snapshot();
  }

  async ensureTool(category) {
    if (this.bot.bestToolFor(category)) return { ok: true, tool: this.bot.bestToolFor(category) };
    const candidates = Object.entries(TOOL_MATERIALS).filter(([name]) => name.includes(category));
    for (const [tool, materials] of candidates) {
      if (!Object.entries(materials).every(([name, count]) => this.bot.countItem(name) >= count)) continue;
      const result = await this.bot.craft(tool, 1);
      if (result.ok) { this.stats.crafted++; return { ok: true, tool, crafted: true }; }
    }
    return { ok: false, error: `cannot craft a ${category}` };
  }

  /** Public wrapper used by the pickaxe bootstrap (planks/table/furnace). */
  async ensurePlanks(needed = 4) {
    if (this._countPlanks() >= needed) return { ok: true, planks: this._countPlanks(), already: true };
    return this._convertLogsToPlanks(needed);
  }

  async ensureCraftingTable() {
    if (!this.home) return { ok: false, error: 'no home position for a crafting table' };
    return this._ensureCraftingTable(this.home, []);
  }

  async craftAt(item, count = 1) {
    let result = await this.bot.craft(item, count).catch((err) => ({ ok: false, error: err.message }));
    if (!result.ok && /recipe|table|crafting/i.test(String(result.error || ''))) {
      const table = await this.ensureCraftingTable();
      if (table.ok) result = await this.bot.craft(item, count).catch((err) => ({ ok: false, error: err.message }));
    }
    return result;
  }

  /**
   * A live furnace must exist within reach for realBot.smelt(). Craft and place
   * one at home when the bot lacks it; a real tool bootstrap cannot smelt iron
   * without this step.
   */
  async ensureFurnace() {
    const near = this.home || this.bot.position;
    const found = findBlocks(this.bot, ['furnace', 'blast_furnace'], { near, radius: 8, limit: 1 });
    if (found.length) return { ok: true, existing: true, position: { x: found[0].x, y: found[0].y, z: found[0].z } };
    if (!this.bot.countItem('furnace')) {
      if (this.bot.countItem('cobblestone') < 8) return { ok: false, error: 'need 8 cobblestone to craft a furnace' };
      const crafted = await this.craftAt('furnace', 1);
      if (!crafted.ok) return { ok: false, error: `cannot craft a furnace: ${crafted.error}` };
    }
    const site = this._freeChestSites(near, 6)[0];
    if (!site) return { ok: false, error: 'no free site for a furnace near the bot' };
    const move = await this.bot.goTo(site, { range: 4, timeoutMs: 12000 });
    if (move && move.ok === false) return { ok: false, error: `cannot reach the furnace site: ${move.error}` };
    const placed = await this.bot.placeBlock(site, 'furnace');
    if (!placed.ok) return { ok: false, error: `cannot place a furnace: ${placed.error}` };
    const name = this._blockName(site);
    if (name !== 'furnace' && name !== 'blast_furnace') return { ok: false, error: `furnace placement was not visible (${name})` };
    return { ok: true, position: site, placed: true };
  }

  /**
   * A pathfinder can stop one or two blocks short of a container and still be
   * inside Minecraft's ~4.5-block container reach. Treating that as a failed
   * trip made the overflow pass abort with ARRIVAL_UNVERIFIED even though the
   * chest could be opened. Only a move that leaves the bot outside reach is a
   * real failure; the open itself remains the verification.
   */
  async _reachContainer(position, { range = 3, timeoutMs = 15000 } = {}) {
    const move = await this.bot.goTo(position, { range, timeoutMs });
    if (!move || move.ok !== false) return { ok: true, move };
    let reach = Infinity;
    try { reach = distance(this.bot.position, position); } catch (_) { /* keep Infinity */ }
    // ARRIVAL_UNVERIFIED means the route completed but the entity settled short
    // of the requested range. It is not evidence that the container is out of
    // reach: a narrow base corridor can end the route five blocks out while the
    // chest is still openable. Try the open; its result is the verification.
    if (move.code === 'ARRIVAL_UNVERIFIED' || move.arrivalUnverified) {
      return { ok: true, tolerated: true, distance: reach, code: move.code || null, move };
    }
    return { ok: false, error: move.error || 'cannot reach the container', move };
  }

  /**
   * Every storage the fleet has registered, ordered by evidence that it holds a
   * bed and then by distance. `findStorage()` deliberately returns the nearest
   * chest for deposits; a bed task cannot use that rule because the nearest
   * chest may be an empty construction cache while the homes' beds sit in
   * another chest twenty blocks away.
   */
  _storageCandidates({ limit = 8 } = {}) {
    const candidates = new Map();
    const add = (id, position, counts = null) => {
      if (!position || !Number.isFinite(Number(position.x)) || !Number.isFinite(Number(position.z))) return;
      const key = `${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`;
      const bedCount = counts
        ? Object.entries(counts).reduce((sum, [name, count]) => sum + (BED_NAMES.has(name) ? Number(count) || 0 : 0), 0)
        : 0;
      const existing = candidates.get(key);
      const distanceFromBot = distance(this.bot.position, position);
      if (existing) {
        existing.bedCount = Math.max(existing.bedCount, bedCount);
        existing.distance = Math.min(existing.distance, distanceFromBot);
        if (id) existing.id = existing.id || id;
        return;
      }
      candidates.set(key, { id: id || `world:${key}`, position: { ...position }, bedCount, distance: distanceFromBot });
    };
    if (this.ledger && this.ledger.storages) {
      for (const [id, storage] of this.ledger.storages.entries()) add(id, storage && storage.position, storage && storage.counts);
    }
    if (this.homeStorage && Array.isArray(this.homeStorage.positions)) {
      for (const position of this.homeStorage.positions) add(null, position, this.homeStorage.counts);
    }
    const remembered = this.memory && typeof this.memory.getFact === 'function' ? this.memory.getFact('home_storage') : null;
    if (remembered && Array.isArray(remembered.positions)) {
      for (const position of remembered.positions) add(null, position, remembered.counts);
    }
    return [...candidates.values()]
      .sort((a, b) => b.bedCount - a.bedCount || a.distance - b.distance)
      .slice(0, Math.max(1, limit));
  }

  async findStorage() {
    if (!this.ledger) return null;
    // The map key is the storage id; the value does not carry one. Reading
    // storage.id produced `{id: undefined}`, so deposit()/withdraw() later
    // updated a bogus storage row and never refreshed the real chest.
    const registered = [...this.ledger.storages.entries()]
      .filter(([, storage]) => storage && storage.position)
      .map(([id, storage]) => ({
        id,
        position: storage.position,
        distance: distance(this.bot.position, storage.position)
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 16);
    let best = null;
    // A chest can be broken or moved while its ledger row survives. The old
    // nearest-row rule then sent every deposit to a block of air and never
    // tried the live chest beside it. Prefer the nearest row whose block is a
    // real container; keep the nearest unreadable row only as a fallback for
    // an unloaded chunk.
    let unknown = null;
    for (const entry of registered) {
      const name = this._blockName(entry.position);
      if (name === null) {
        if (!unknown) unknown = entry;
        continue;
      }
      if (CONTAINER_NAMES.has(name)) { best = entry; break; }
    }
    if (!best) best = unknown;
    if (best) return best;
    // No usable registered storage: discover real containers in the world,
    // then register them only after the position is known to hold a container.
    const containers = findBlocks(this.bot, CONTAINER_BLOCKS, { radius: 32, limit: 12 });
    for (const block of containers) {
      const position = { x: block.x, y: block.y, z: block.z };
      const d = distance(this.bot.position, position);
      if (!best || d < best.distance) best = { id: `world:${block.name}:${block.x},${block.y},${block.z}`, position, distance: d, name: block.name };
    }
    if (best && this.ledger) this.ledger.updateStorage(best.id, { position: best.position, counts: {}, label: best.name || 'world storage' });
    return best;
  }

  /**
   * Serialise a transfer against every other bot by physical container. The
   * lease is released in finally, after window.close(), so a throw cannot keep
   * the chest locked. A waiter that exceeds the timeout returns a retryable
   * CONTAINER_BUSY instead of opening the same chest concurrently.
   */
  async _withContainerLease(position, action) {
    const token = `${this.bot.name}:${Date.now()}:${++this._containerLeaseSeq}`;
    const lease = await this.containerLeases.acquire(position, {
      owner: this.bot.name,
      token,
      timeoutMs: this.containerLeaseTimeoutMs
    });
    if (!lease.ok) return { ok: false, code: lease.code || 'CONTAINER_BUSY', error: lease.error || 'container is busy', position: { ...position } };
    // Keep the lease alive for as long as the transfer really takes. Without
    // this, a walk plus a multi-stack move over 30s handed the chest to a
    // waiter while this bot was still writing to it.
    const ttlMs = Number(this.containerLeases.ttlMs) || 30000;
    const heartbeat = setInterval(() => {
      const renewed = this.containerLeases.renew(position, this.bot.name, lease.token);
      if (!renewed.ok) clearInterval(heartbeat);
    }, Math.max(500, Math.floor(ttlMs / 3)));
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    try {
      return await action();
    } finally {
      clearInterval(heartbeat);
      this.containerLeases.release(position, this.bot.name, lease.token);
    }
  }

  /**
   * Run one container transfer and always close its window. A live Mineflayer
   * window holds inventory listeners and a server-side open container; a
   * thrown adapter call used to skip close() and leave that state behind.
   * Preserve the original transfer error if close also fails.
   */
  async _runContainerTransfer(window, transfer) {
    let result = null;
    let remaining = null;
    let failure = null;
    try {
      result = await transfer();
      // Read before close(): a live mineflayer window is not readable afterwards.
      remaining = window.items();
    } catch (err) {
      failure = err;
    }
    try {
      await window.close();
    } catch (err) {
      if (!failure) failure = err;
    }
    if (failure) throw failure;
    return { result, remaining };
  }

  async deposit(itemName, count, position = null) {
    const storage = position ? { id: `manual:${position.x},${position.y},${position.z}`, position } : await this.findStorage();
    if (!storage) return { ok: false, error: 'no verified storage' };
    const reach = await this._reachContainer(storage.position);
    if (!reach.ok) return { ok: false, error: reach.error };
    return this._withContainerLease(storage.position, async () => {
      const window = await this.bot.openContainer(storage.position);
      if (!window.ok) return window;
      const { result, remaining } = await this._runContainerTransfer(window, () => window.deposit(itemName, count));
      if (this.ledger) this.ledger.updateStorage(storage.id, { position: storage.position, counts: remaining });
      if (result.ok) this.stats.deposited += Number(result.count) || 0;
      return result;
    });
  }

  async withdraw(itemName, count, position = null) {
    const storage = position ? { id: `manual:${position.x},${position.y},${position.z}`, position } : await this.findStorage();
    if (!storage) return { ok: false, error: 'no verified storage' };
    const reach = await this._reachContainer(storage.position);
    if (!reach.ok) return { ok: false, error: reach.error };
    return this._withContainerLease(storage.position, async () => {
      const window = await this.bot.openContainer(storage.position);
      if (!window.ok) return window;
      const { result, remaining } = await this._runContainerTransfer(window, () => window.withdraw(itemName, count));
      if (this.ledger) this.ledger.updateStorage(storage.id, { position: storage.position, counts: remaining });
      if (result.ok) this.stats.withdrawn += Number(result.count) || 0;
      return result;
    });
  }

  /**
   * A bed placed by PLACE_BED must come from the placing bot's inventory. The
   * team deposits spare beds in the shared home chest, so an empty-handed bot
   * used to fail with "no bed available" while five beds sat in storage. Pull
   * exactly one bed back out and prove it is held before the caller places it.
   */
  async ensureBedFromStorage() {
    if (typeof this.bot.hasBed === 'function' && this.bot.hasBed()) {
      return { ok: true, source: 'inventory', item: this.bot.hasBed() };
    }
    const candidates = this._storageCandidates({ limit: 8 });
    if (!candidates.length) {
      // No storage has been registered yet (fresh process, existing world).
      // Fall back to the old single-container discovery so a home chest made
      // before this process started is still usable.
      const discovered = await this.findStorage();
      if (discovered) candidates.push(discovered);
    }
    if (!candidates.length) return { ok: false, error: 'no bed in inventory and no verified storage' };
    let lastError = null;
    const searched = [];
    for (const candidate of candidates) {
      // A chest that the fleet recorded as holding a bed is checked first; the
      // rest are still checked because a live container's ledger counts can be
      // older than its real contents.
      const reach = await this._reachContainer(candidate.position, { timeoutMs: 8000 });
      if (!reach.ok) { lastError = reach.error; searched.push({ position: candidate.position, error: reach.error }); continue; }
      const leaseToken = `${this.bot.name}:${Date.now()}:bed:${++this._containerLeaseSeq}`;
      const lease = await this.containerLeases.acquire(candidate.position, {
        owner: this.bot.name, token: leaseToken, timeoutMs: this.containerLeaseTimeoutMs
      });
      if (!lease.ok) {
        lastError = lease.error || 'container is busy';
        searched.push({ position: candidate.position, error: lastError });
        continue;
      }
      let window = null;
      try {
        window = await this.bot.openContainer(candidate.position);
        if (!window.ok) {
          lastError = window.error || 'cannot open storage';
          searched.push({ position: candidate.position, error: lastError });
          continue;
        }
        const contents = { ...window.items() };
        const bedName = Object.keys(contents).find((name) => BED_NAMES.has(name) && Number(contents[name]) > 0) || null;
        if (!bedName) { searched.push({ position: candidate.position, beds: 0 }); continue; }
        const taken = await window.withdraw(bedName, 1);
        if (!taken.ok) return { ok: false, error: taken.error || 'could not withdraw a bed', item: bedName, storage: candidate.position };
        const held = typeof this.bot.hasBed === 'function' ? this.bot.hasBed() : null;
        return {
          ok: Boolean(held), item: bedName, count: 1, held, source: 'home storage',
          storage: candidate.position, searched: searched.length + 1
        };
      } finally {
        try {
          // Read before closing: a live mineflayer window is unreadable afterwards.
          if (window && window.ok) {
            const remaining = { ...window.items() };
            await window.close();
            if (this.ledger) this.ledger.updateStorage(candidate.id, { position: candidate.position, counts: remaining });
          }
        } finally {
          // A close failure must not pin the chest until the lease TTL.
          this.containerLeases.release(candidate.position, this.bot.name, lease.token);
        }
      }
    }
    return {
      ok: false,
      error: lastError ? `no bed in inventory or home storage (${lastError})` : 'no bed in inventory or home storage',
      searched
    };
  }

  async share(itemName, count, recipient) {
    if (!recipient || recipient === this.bot) return { ok: false, error: 'invalid recipient' };
    if (this.bot.countItem(itemName) < count) return { ok: false, error: `not enough ${itemName}` };
    const before = typeof recipient.countItem === 'function' ? recipient.countItem(itemName) : 0;
    const toss = await this.bot.tossItem(itemName, count);
    if (!toss.ok) return toss;
    const dropped = Math.max(1, Number(toss.count) || 1);
    if (typeof recipient.addItem === 'function') {
      recipient.addItem(itemName, dropped);
    } else if (typeof recipient.refreshInventory === 'function') {
      // Real adapters cannot be mutated locally: wait for the pickup and then
      // verify the recipient's actual inventory before claiming the transfer.
      await new Promise((resolve) => setTimeout(resolve, 900));
      recipient.refreshInventory();
    } else {
      return { ok: false, error: 'recipient cannot receive tossed items through this adapter', tossed: true };
    }
    // Both paths must prove the recipient's inventory grew. The simulated
    // addItem() path was assumed to work; a no-op then still reported a share.
    const after = typeof recipient.countItem === 'function' ? recipient.countItem(itemName) : before;
    const received = Math.max(0, after - before);
    if (received <= 0) return { ok: false, error: 'recipient did not pick up the tossed item', tossed: true, item: itemName, count: dropped };
    this.stats.shared += received;
    if (this.ledger) {
      const request = this.ledger.requestTransfer({ from: this.bot.name, to: recipient.name, item: itemName, count: received, reason: 'inventory share' });
      if (request.ok) { this.ledger.claimTransfer(request.request.id, recipient.name); this.ledger.completeTransfer(request.request.id, true); }
    }
    return { ok: true, item: itemName, count: received, to: recipient.name };
  }

  async dropJunk() {
    if (typeof this.bot.dropJunk === 'function') {
      const result = await this.bot.dropJunk();
      this.stats.junkDropped += (result.dropped || []).length;
      return result;
    }
    return { ok: false, error: 'adapter does not support junk dropping' };
  }

  /**
   * Tools, combat gear, food and light stay on the bot. Everything else is
   * surplus that belongs in the home chest. Armour is normally equipped and
   * therefore absent from the inventory, but keep it if it is carried.
   */
  protectedItem(name) {
    if (!name) return true;
    if (FOODS[name]) return true;
    if (['torch', 'lantern', 'crafting_table', 'shield', 'water_bucket', 'bucket', 'fishing_rod', 'shears', 'flint_and_steel'].includes(name)) return true;
    if (/_seeds$|_sapling$|_propagule$/.test(name) || ['bone_meal', 'sugar_cane', 'cocoa_beans', 'pitcher_pod'].includes(name)) return true;
    if (categoryOf(name) === 'tools' || categoryOf(name) === 'armor' || categoryOf(name) === 'weapons') return true;
    if (/potion$|_potion$/.test(name) || name === 'golden_apple' || name === 'enchanted_golden_apple' || name === 'totem_of_undying') return true;
    if (/_helmet$|_chestplate$|_leggings$|_boots$|elytra/.test(name)) return true;
    return false;
  }

  protectedItems() {
    const kept = {};
    for (const [name, count] of Object.entries(this.bot.inventory || {})) {
      if (count > 0 && this.protectedItem(name)) kept[name] = count;
    }
    return kept;
  }

  _blockName(pos) {
    const block = typeof this.bot.getBlock === 'function' ? this.bot.getBlock(pos) : null;
    return block && block.name ? String(block.name).replace(/^minecraft:/, '') : null;
  }

  _chestsNear(home, radius = 7, { budgetMs = 8, limit = 64 } = {}) {
    if (!home) return [];
    const origin = { x: Math.floor(home.x), y: Math.floor(home.y), z: Math.floor(home.z) };
    // Use the shared bounded scanner instead of a private triple loop. The
    // old loop did 2k+ direct block reads on every overflow and could not be
    // interrupted by the status/action budget; a barrel 40 cells away was
    // still missed if the loop happened to be truncated by a slow live world.
    // findBlocks uses the adapter's palette index when available and a
    // time-budgeted fallback otherwise.
    const diagnostics = {};
    const found = findBlocks(this.bot, [...CONTAINER_BLOCKS], {
      near: origin, radius, limit, yFrom: origin.y - 3, yTo: origin.y + 3, budgetMs,
      diagnostics
    });
    this._lastStorageScan = {
      at: Date.now(), center: { ...origin }, radius, limit, budgetMs,
      found: found.length,
      method: diagnostics.method || 'none',
      truncated: Boolean(diagnostics.truncated),
      reason: diagnostics.reason || null,
      visited: diagnostics.visited === undefined ? null : diagnostics.visited,
      durationMs: diagnostics.durationMs === undefined ? null : diagnostics.durationMs,
      indexedError: Boolean(diagnostics.indexedError)
    };
    return found
      .map((block) => ({
        x: Math.floor(block.x), y: Math.floor(block.y), z: Math.floor(block.z),
        name: block.name, distance: distance(origin, block)
      }))
      .filter((entry) => CONTAINER_NAMES.has(entry.name))
      .sort((a, b) => a.distance - b.distance);
  }

  _findDoubleChest(origin, radius = 7) {
    const chests = this._chestsNear(origin, radius).filter((entry) => CHEST_NAMES.has(entry.name));
    for (const chest of chests) {
      for (const [dx, dz] of [[1, 0], [0, 1]]) {
        const other = chests.find((entry) => entry.name === chest.name && entry.x === chest.x + dx && entry.y === chest.y && entry.z === chest.z + dz);
        if (other) return [chest, other];
      }
    }
    return null;
  }

  /**
   * Every nearby real container, nearest first. A double chest is one candidate
   * (capacity 54), not two; a barrel or shulker box is a real 27-slot target.
   * Full candidates are still returned once so the caller can try them and fall
   * through to the next one instead of assuming the first block is usable.
   */
  _nearbyContainers(origin, radius = this.nearbyStorageRadius) {
    if (!origin) return [];
    const all = this._chestsNear(origin, radius);
    const byKey = new Map(all.map((entry) => [`${entry.x},${entry.y},${entry.z}`, entry]));
    const seen = new Set();
    const candidates = [];
    for (const entry of all) {
      const k = `${entry.x},${entry.y},${entry.z}`;
      if (seen.has(k)) continue;
      const pair = CHEST_NAMES.has(entry.name)
        ? [[1, 0], [-1, 0], [0, 1], [0, -1]]
          .map(([dx, dz]) => byKey.get(`${entry.x + dx},${entry.y},${entry.z + dz}`))
          .filter((other) => other && other.name === entry.name && origin)
        : [];
      const positions = [entry, ...pair].slice(0, 2)
        .sort((a, b) => (a.x - b.x) || (a.z - b.z));
      const canonical = positions[0];
      const canonicalKey = `${canonical.x},${canonical.y},${canonical.z}`;
      if (seen.has(canonicalKey)) continue;
      seen.add(canonicalKey);
      for (const part of positions) seen.add(`${part.x},${part.y},${part.z}`);
      candidates.push({
        position: { x: canonical.x, y: canonical.y, z: canonical.z },
        name: canonical.name,
        positions: positions.map((part) => ({ x: part.x, y: part.y, z: part.z })),
        capacity: positions.length > 1 ? 54 : 27,
        double: positions.length > 1,
        distance: distance(origin, canonical)
      });
    }
    return candidates.sort((a, b) => a.distance - b.distance);
  }

  _freeChestSites(home, radius = 7) {
    if (!home) return [];
    const origin = { x: Math.floor(home.x), y: Math.floor(home.y), z: Math.floor(home.z) };
    const sites = [];
    for (let z = origin.z - radius; z <= origin.z + radius; z++) {
      for (let x = origin.x - radius; x <= origin.x + radius; x++) {
        const dx = x - origin.x;
        const dz = z - origin.z;
        const away = Math.hypot(dx, dz);
        if (away < 2) continue;
        const pos = { x, y: origin.y, z };
        const here = this._blockName(pos);
        const above = this._blockName({ x, y: origin.y + 1, z });
        const floor = this._blockName({ x, y: origin.y - 1, z });
        if (here !== 'air' && here !== 'cave_air') continue;
        if (above !== 'air' && above !== 'cave_air') continue;
        if (!floor || floor === 'air' || floor === 'cave_air' || /water|lava/.test(floor)) continue;
        sites.push({ ...pos, distance: away });
      }
    }
    return sites.sort((a, b) => a.distance - b.distance);
  }

  _chooseSitePair(home, reserved = []) {
    const sites = this._freeChestSites(home).filter((site) => !reserved.some((r) => r.x === site.x && r.y === site.y && r.z === site.z));
    for (const site of sites) {
      const neighbour = sites.find((other) => {
        if (other === site) return false;
        if (other.y !== site.y) return false;
        return (Math.abs(other.x - site.x) === 1 && other.z === site.z) || (Math.abs(other.z - site.z) === 1 && other.x === site.x);
      });
      if (neighbour) return [site, neighbour];
    }
    return null;
  }

  _adjacentFreeSite(chest, home, reserved = []) {
    const candidates = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: chest.x + dx, y: chest.y, z: chest.z + dz }));
    for (const pos of candidates) {
      if (reserved.some((r) => r.x === pos.x && r.y === pos.y && r.z === pos.z)) continue;
      const here = this._blockName(pos);
      const above = this._blockName({ x: pos.x, y: pos.y + 1, z: pos.z });
      const floor = this._blockName({ x: pos.x, y: pos.y - 1, z: pos.z });
      if ((here === 'air' || here === 'cave_air') && (above === 'air' || above === 'cave_air')
        && floor && floor !== 'air' && floor !== 'cave_air' && !/water|lava/.test(floor)) {
        return { ...pos, distance: distance(pos, home) };
      }
    }
    return null;
  }

  _countPlanks() {
    return Object.entries(this.bot.inventory || {}).reduce((sum, [name, count]) => sum + (PLANKS.has(name) ? count : 0), 0);
  }

  async _convertLogsToPlanks(needed) {
    for (const [log, count] of Object.entries(this.bot.inventory || {})) {
      if (!LOGS.has(log) || count <= 0) continue;
      const planks = log.replace(/_log$|_wood$|_stem$/, '_planks');
      if (!PLANKS.has(planks)) continue;
      const batches = Math.min(count, Math.ceil(needed / 4));
      const crafted = await this.bot.craft(planks, batches).catch((err) => ({ ok: false, error: err.message }));
      if (!crafted.ok) return { ok: false, error: `could not mill ${log} into planks: ${crafted.error}` };
      if (this._countPlanks() >= needed) return { ok: true, planks };
    }
    return { ok: this._countPlanks() >= needed, error: `need ${needed} planks, hold ${this._countPlanks()}` };
  }

  async _ensureCraftingTable(home, reserved = []) {
    const existing = findBlocks(this.bot, ['crafting_table'], { near: home, radius: 6, limit: 1 });
    if (existing.length) return { ok: true, existing: true, position: existing[0] };
    if (this._countPlanks() < 4) await this._convertLogsToPlanks(4);
    if (this._countPlanks() < 4) return { ok: false, error: 'need 4 planks for a crafting table' };
    const crafted = await this.bot.craft('crafting_table', 1).catch((err) => ({ ok: false, error: err.message }));
    if (!crafted.ok) return { ok: false, error: `cannot craft a crafting table: ${crafted.error}` };
    const site = this._freeChestSites(home, 3).find((pos) => !reserved.some((r) => r.x === pos.x && r.y === pos.y && r.z === pos.z));
    if (!site) return { ok: false, error: 'no free site for a crafting table' };
    const move = await this.bot.goTo(site, { range: 4, timeoutMs: 12000 });
    // A failed route must stop here. Calling placeBlock from an unknown
    // position either fails with a misleading "space occupied" or, worse,
    // relies on server reach from somewhere the bot never reached.
    if (move && move.ok === false) return { ok: false, error: `cannot reach the crafting-table site: ${move.error}` };
    const placed = await this.bot.placeBlock(site, 'crafting_table');
    if (!placed.ok) return placed;
    if (this._blockName(site) !== 'crafting_table') return { ok: false, error: 'crafting table placement was not visible' };
    return { ok: true, position: site, placed: true };
  }

  async _craftChests(count) {
    const before = this.bot.countItem('chest');
    let have = before;
    if (have >= count) return { ok: true, crafted: 0, have };
    const needed = count - have;
    if (this._countPlanks() < needed * 8) {
      const milled = await this._convertLogsToPlanks(needed * 8);
      if (!milled.ok) return { ok: false, error: milled.error };
    }
    for (let i = 0; i < needed; i++) {
      let result = await this.bot.craft('chest', 1).catch((err) => ({ ok: false, error: err.message }));
      if (!result.ok && /recipe|table|ingredient/i.test(String(result.error || '')) && this.home) {
        const table = await this._ensureCraftingTable(this.home);
        if (table.ok) {
          if (this._countPlanks() < 8) await this._convertLogsToPlanks(8);
          result = await this.bot.craft('chest', 1).catch((err) => ({ ok: false, error: err.message }));
        }
      }
      if (!result.ok) return { ok: false, error: `could not craft chest ${i + 1}/${needed}: ${result.error}` };
      this.stats.crafted++;
    }
    have = this.bot.countItem('chest');
    return { ok: have >= count, crafted: have - before, have, error: have >= count ? undefined : `crafted ${have}/${count} chests` };
  }

  /** A full inventory can have no slot for crafting output. Free exactly one
   * slot from surplus, never from tools/gear. This is the only lossy path and
   * it is reported in the result. */
  async _makeCraftingRoom({ plankCost = 0 } = {}) {
    if (this.slots().free > 0) return { ok: true };
    // A plank stack that is fully consumed by the recipe frees its slot, so
    // no lossy fallback is needed in the common "16 planks" case.
    const planks = this._countPlanks();
    if (plankCost > 0 && planks >= plankCost && Math.ceil(planks / 64) > Math.ceil((planks - plankCost) / 64)) {
      return { ok: true, freedBy: 'crafting' };
    }
    const candidates = Object.entries(this.bot.inventory || {})
      .filter(([name, count]) => count > 0 && !this.protectedItem(name) && !PLANKS.has(name) && !LOGS.has(name) && name !== 'chest')
      .sort((a, b) => b[1] - a[1]);
    const pick = candidates[0];
    if (!pick) return { ok: false, error: 'inventory is full of protected items; no slot to craft into' };
    const tossed = await this.bot.tossItem(pick[0], 1).catch((err) => ({ ok: false, error: err.message }));
    if (!tossed.ok) return { ok: false, error: `could not free a crafting slot: ${tossed.error}` };
    this.stats.overflowDropped++;
    return { ok: true, dropped: { item: pick[0], count: 1 } };
  }

  /** A bounded, dashboard-safe summary. The full report contains live item
   * maps and window contents; those must not be serialised on every poll. */
  _overflowSummary(report) {
    const deposit = report.deposit || null;
    return {
      at: Date.now(),
      reason: report.reason || null,
      ok: Boolean(report.ok),
      nearbyChest: Boolean(report.nearbyChest),
      doubleChest: Boolean(report.doubleChest),
      nearbyContainer: report.nearbyContainer ? {
        name: report.nearbyContainer.name,
        position: report.nearbyContainer.position ? { ...report.nearbyContainer.position } : null,
        capacity: report.nearbyContainer.capacity || null
      } : null,
      crafted: (report.crafted || []).length,
      placed: (report.placed || []).length,
      dropped: (report.dropped || []).length,
      moved: Number(deposit && deposit.moved) || 0,
      verifiedMoved: Number(deposit && deposit.verifiedMoved) || 0,
      verified: Boolean(deposit && deposit.verified),
      partial: Boolean(deposit && deposit.partial),
      code: report.code || (deposit && deposit.code) || null,
      resumed: Boolean(report.resumed),
      storage: report.storage ? {
        id: report.storage.id || null,
        position: report.storage.positions && report.storage.positions[0] ? { ...report.storage.positions[0] } : null,
        capacity: report.storage.capacity || null
      } : null,
      error: report.error ? String(report.error) : null
    };
  }

  _registerHomeStorage(positions, contents, { label = 'home overflow', idPrefix = 'warehouse:home' } = {}) {
    if (!this.ledger || !positions.length) return null;
    const canonical = [...positions].sort((a, b) => (a.x - b.x) || (a.z - b.z))[0];
    const id = `${idPrefix}:${canonical.x},${canonical.y},${canonical.z}`;
    const entry = { position: { ...canonical }, counts: { ...contents }, label };
    this.ledger.updateStorage(id, entry);
    this.homeStorage = { id, positions: positions.map((pos) => ({ ...pos })), capacity: positions.length * 27, counts: { ...contents } };
    if (this.memory) this.memory.setFact('home_storage', { ...this.homeStorage, verifiedAt: Date.now() });
    return this.homeStorage;
  }

  async _depositSurplusAt(position, { exclude = null } = {}) {
    const reach = await this._reachContainer(position);
    if (!reach.ok) return { ok: false, code: 'CONTAINER_UNREACHABLE', verified: false, error: reach.error };
    return this._withContainerLease(position, async () => {
      const window = await this.bot.openContainer(position);
      if (!window.ok) {
        return { ...window, ok: false, code: window.code || 'CONTAINER_UNAVAILABLE', verified: false };
      }
      const before = { ...(this.bot.inventory || {}) };
      let contentsBefore = {};
      try { contentsBefore = { ...(window.items ? window.items() : {}) }; }
      catch (_) { contentsBefore = {}; }
      const movedItems = {};
      const failed = [];
      let moved = 0;
      try {
        const entries = Object.entries(before)
          .filter(([name, count]) => count > 0 && !this.protectedItem(name) && !(exclude && exclude.has(name)))
          .sort((a, b) => b[1] - a[1]);
        for (const [name, count] of entries) {
          const result = await window.deposit(name, count);
          if (result && result.ok) {
            movedItems[name] = result.count;
            moved += result.count;
          } else {
            failed.push({ item: name, error: result && result.error ? result.error : 'deposit failed' });
          }
        }
        const contents = { ...window.items() };
        const after = { ...(this.bot.inventory || {}) };
        // Verify both sides independently. The old check only looked at the
        // chest count and treated an unchanged local inventory as success,
        // because `contents >= before - after` is 0 >= 0. A server that
        // acknowledged a deposit without moving it, or a client desync, was
        // therefore reported as a verified transfer.
        const verification = [];
        for (const [name, accepted] of Object.entries(movedItems)) {
          const inventoryLoss = Number(before[name] || 0) - Number(after[name] || 0);
          const chestGain = Number(contents[name] || 0) - Number(contentsBefore[name] || 0);
          if (inventoryLoss < accepted) {
            verification.push({ item: name, code: 'INVENTORY_NOT_REDUCED', accepted, inventoryLoss, chestGain });
          } else if (chestGain < accepted) {
            verification.push({ item: name, code: 'CHEST_NOT_INCREASED', accepted, inventoryLoss, chestGain });
          }
        }
        const verified = moved > 0 && verification.length === 0;
        const verifiedMoved = verified
          ? moved
          : Object.entries(movedItems).reduce((sum, [name, accepted]) => sum + (verification.every((row) => row.item !== name) ? accepted : 0), 0);
        return {
          ok: verified,
          moved, verifiedMoved, items: movedItems, failed, verified, verification, contents, contentsBefore, before, after,
          partial: moved > 0 && failed.length > 0,
          // A container-full rejection used to be reported as `ok:false` with
          // no reason at all, hiding why the next candidate was tried.
          error: verified ? undefined
            : (verification.length
              ? `deposit not verified: ${verification.map((row) => `${row.item} (${row.code})`).join(', ')}`
              : (failed[0] && failed[0].error) || 'no surplus item was accepted'),
          code: verified ? null : (verification.length ? 'DEPOSIT_UNVERIFIED' : 'DEPOSIT_REJECTED')
        };
      } finally {
        await window.close();
      }
    });
  }

  /** Pull construction materials back out of home storage before a build phase. */
  async ensureMaterials(required = {}, position = null) {
    const supplied = {};
    const missing = {};
    for (const [item, target] of Object.entries(required)) {
      const need = Math.max(0, Number(target) || 0) - this.bot.countItem(item);
      if (need <= 0) continue;
      const source = position || (this.homeStorage && this.homeStorage.positions && this.homeStorage.positions[0]) || null;
      const result = await this.withdraw(item, need, source);
      if (result.ok) supplied[item] = result.count;
      else missing[item] = { need, error: result.error };
    }
    return { ok: Object.keys(missing).length === 0, supplied, missing };
  }

  /**
   * The requested survival behaviour: when a resource task fills the bot, use a
   * real nearby double chest first; otherwise walk home and place one beside the
   * spawn point (crafting the chests
   * from logs/planks when necessary), deposit everything except tools/gear/
   * food/light, then return to the work site. The caller keeps its assignment;
   * this method never touches the task board.
   */
  async makeRoomAtHome(options = {}) {
    const report = await this._makeRoomAtHome(options);
    if (report && report.attempted) this.lastOverflow = this._overflowSummary(report);
    return report;
  }

  async _makeRoomAtHome({ home = this.home, resumeAt = null, reason = 'inventory pressure' } = {}) {
    const usage = this.slots();
    const pressure = this.pressure(usage);
    if (!pressure.pressure) {
      return { attempted: false, ok: true, reason: 'inventory below overflow threshold', slots: usage, pressure };
    }
    const origin = resumeAt || (this.bot.position ? { ...this.bot.position } : null);
    const report = {
      attempted: true, reason, home: home ? { ...home } : null, origin, slotsBefore: usage, pressure,
      crafted: [], placed: [], dropped: [], deposit: null, doubleChest: false, resumed: false
    };
    this.stats.overflowRuns++;
    try {
      // Work-site storage first: a full bot should not walk home past usable
      // storage that is standing next to it. Try every real nearby container
      // (chest pair, single chest, trapped chest, barrel, shulker box) in
      // distance order. A full or busy first candidate must not abort the run;
      // the next one is tried. This also works when no home is configured.
      const nearby = this.bot.position ? this._nearbyContainers(this.bot.position, this.nearbyStorageRadius) : [];
      const nearbyAttempts = [];
      for (const candidate of nearby) {
        const nearbyDeposit = await this._depositSurplusAt(candidate.position);
        nearbyAttempts.push({
          position: candidate.position, name: candidate.name, double: candidate.double,
          moved: nearbyDeposit && nearbyDeposit.moved || 0,
          error: nearbyDeposit && nearbyDeposit.error || null
        });
        if (nearbyDeposit && nearbyDeposit.moved > 0 && !nearbyDeposit.verified) {
          // The server accepted a transfer but the two inventories do not
          // agree. Never register storage or resume as if this succeeded;
          // leave the task pending so the next bounded attempt can reconcile.
          report.deposit = nearbyDeposit;
          report.nearbyContainer = { name: candidate.name, position: { ...candidate.position }, capacity: candidate.capacity };
          report.slotsAfter = this.slots();
          report.kept = this.protectedItems();
          report.nearbyAttempts = nearbyAttempts;
          report.code = 'DEPOSIT_UNVERIFIED';
          return { ...report, ok: false, error: nearbyDeposit.error || 'deposit could not be verified' };
        }
        if (nearbyDeposit && nearbyDeposit.moved > 0 && nearbyDeposit.verified) {
          report.nearbyChest = true;
          report.doubleChest = candidate.double;
          report.nearbyContainer = { name: candidate.name, position: { ...candidate.position }, capacity: candidate.capacity };
          report.deposit = nearbyDeposit;
          report.storage = this._registerHomeStorage(candidate.positions, nearbyDeposit.contents || {}, {
            label: 'nearby overflow', idPrefix: 'warehouse:nearby'
          });
          this.stats.deposited += nearbyDeposit.verifiedMoved === undefined
            ? Object.values(nearbyDeposit.items || {}).reduce((sum, count) => sum + count, 0)
            : nearbyDeposit.verifiedMoved;
          report.slotsAfter = this.slots();
          report.kept = this.protectedItems();
          if (report.slotsAfter.free > 0) {
            if (origin && this.bot.position && distance(origin, this.bot.position) > 4) {
              const back = await this.bot.goTo(origin, { range: 3, timeoutMs: 20000 });
              report.resumed = !(back && back.ok === false);
              report.resumeError = back && back.ok === false ? back.error : undefined;
            } else {
              report.resumed = true;
            }
            report.nearbyAttempts = nearbyAttempts;
            this.logger.info(`[${this.bot.name}] nearby ${candidate.name} at ${candidate.position.x},${candidate.position.y},${candidate.position.z}; deposited ${nearbyDeposit.moved} items, kept ${Object.keys(report.kept).length} protected stacks`);
            return { ...report, ok: true };
          }
        }
      }
      if (nearbyAttempts.length) report.nearbyAttempts = nearbyAttempts;
      if (!home) return { ...report, ok: false, error: 'no home position to build storage at' };
      let pair = this._findDoubleChest(home);
      if (!pair) {
        const existing = this._chestsNear(home);
        const anchor = existing[0] || null;
        const need = anchor ? 1 : 2;
        // A single existing chest can absorb enough surplus to free the slot
        // needed for crafting its second half. If not, fall back to dropping
        // one surplus item (never a tool) so the requested double chest can
        // still be built.
        if (anchor && this.slots().free === 0) {
          const pre = await this._depositSurplusAt(anchor, { exclude: new Set([...PLANKS, ...LOGS, 'chest']) });
          report.preDeposit = pre && pre.moved ? { moved: pre.moved, items: pre.items } : null;
        }
        if (this.slots().free === 0) {
          const room = await this._makeCraftingRoom({ plankCost: need * 8 });
          if (!room.ok) return { ...report, ok: false, error: room.error };
          if (room.dropped) report.dropped.push(room.dropped);
        }
        const crafted = await this._craftChests(need);
        if (!crafted.ok) return { ...report, ok: false, error: crafted.error };
        if (crafted.crafted > 0) report.crafted.push({ item: 'chest', count: crafted.crafted });

        if (anchor) {
          const site = this._adjacentFreeSite(anchor, home);
          if (!site) {
            // The spawn chest is boxed in (terrain, beds, the base). Failing
            // the whole overflow trip left six bots permanently full and
            // re-scanning every 15s. Place the crafted chest on any other
            // clear ground near home; the existing chest is already real,
            // verified storage if nothing can be placed at all.
            report.singleChestFallback = true;
            report.singleChestReason = 'no free block beside the existing home chest';
            const alternate = this._freeChestSites(home).find((candidate) => !(
              candidate.x === anchor.x && candidate.y === anchor.y && candidate.z === anchor.z
            ));
            if (alternate) {
              const move = await this.bot.goTo(alternate, { range: 4, timeoutMs: 15000 });
              if (!(move && move.ok === false)) {
                const placed = await this.bot.placeBlock(alternate, 'chest');
                if (placed.ok && this._blockName(alternate) === 'chest') {
                  report.placed.push({ ...alternate });
                  report.singleChestFallback = false;
                  report.singleChestAlternative = { ...alternate };
                }
              }
            }
          } else {
            const move = await this.bot.goTo(site, { range: 4, timeoutMs: 15000 });
            if (move && move.ok === false) return { ...report, ok: false, error: move.error };
            const placed = await this.bot.placeBlock(site, 'chest');
            if (!placed.ok) return { ...report, ok: false, error: placed.error };
            if (this._blockName(site) !== 'chest') return { ...report, ok: false, error: 'chest placement was not visible in the world' };
            report.placed.push({ ...site });
          }
        } else {
          const chosen = this._chooseSitePair(home);
          if (!chosen) return { ...report, ok: false, error: 'no clear ground beside home for a double chest' };
          for (const site of chosen) {
            const move = await this.bot.goTo(site, { range: 4, timeoutMs: 15000 });
            if (move && move.ok === false) return { ...report, ok: false, error: move.error };
            const placed = await this.bot.placeBlock(site, 'chest');
            if (!placed.ok) return { ...report, ok: false, error: placed.error };
            if (this._blockName(site) !== 'chest') return { ...report, ok: false, error: 'chest placement was not visible in the world' };
            report.placed.push({ ...site });
          }
        }
        pair = this._findDoubleChest(home);
        if (!pair) {
          // One half is still real storage; use it rather than losing the trip.
          // Prefer a newly placed empty chest, then the existing anchor.
          const chests = this._chestsNear(home);
          const single = chests.find((chest) => !(anchor && chest.x === anchor.x && chest.y === anchor.y && chest.z === anchor.z))
            || anchor
            || chests[0];
          if (!single) return { ...report, ok: false, error: 'placed chest was not found in the world' };
          pair = [single];
        }
      }
      report.doubleChest = pair.length === 2;
      const deposit = await this._depositSurplusAt(pair[0]);
      report.deposit = deposit;
      if (!deposit.verified) {
        return {
          ...report, ok: false, code: deposit.code || (deposit.moved > 0 ? 'DEPOSIT_UNVERIFIED' : 'DEPOSIT_REJECTED'),
          error: deposit.error || 'could not verify the home deposit'
        };
      }
      const storage = this._registerHomeStorage(pair, deposit.contents || {});
      if (deposit.items) this.stats.deposited += Object.values(deposit.items).reduce((sum, count) => sum + count, 0);
      report.storage = storage;
      report.slotsAfter = this.slots();
      report.kept = this.protectedItems();
      if (origin && this.bot.position && distance(origin, this.bot.position) > 4) {
        const back = await this.bot.goTo(origin, { range: 3, timeoutMs: 20000 });
        report.resumed = !(back && back.ok === false);
        report.resumeError = back && back.ok === false ? back.error : undefined;
      } else {
        report.resumed = true;
      }
      this.logger.info(`[${this.bot.name}] home storage: ${report.doubleChest ? 'double chest' : 'single chest'} at ${pair[0].x},${pair[0].y},${pair[0].z}; deposited ${deposit.moved} items, kept ${Object.keys(report.kept).length} protected stacks`);
      return { ...report, ok: true };
    } catch (err) {
      return { ...report, ok: false, error: err.message };
    }
  }

  status() {
    return { ...this.snapshot(), reserves: this.reserveStatus(), bestTools: { pickaxe: bestTool(this.bot.inventory, 'pickaxe'), axe: bestTool(this.bot.inventory, 'axe') }, stats: { ...this.stats } };
  }
}

module.exports = { InventoryManager, TOOL_MATERIALS };
