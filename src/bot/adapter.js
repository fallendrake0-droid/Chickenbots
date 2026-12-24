'use strict';

const { distance } = require('../util/vec');
const {
  bestTool, bestFood, PICKAXES, AXES, SHOVELS, SWORDS, HOES, armorPoints,
  BED_NAMES, categoryOf, sumCategory, inventorySlotUsage
} = require('../world/items');

/**
 * Contract every bot adapter implements. The gameplay controllers only touch
 * this interface, which is why they can be unit-tested against MockBot and run
 * unchanged against a real Mineflayer connection (RealBot).
 *
 * Required primitives: getBlock, digBlock, goTo, placeBlock, attack, consume,
 * equipBestTool, sleep, fish, openContainer, and the synchronous state fields.
 *
 * Combat adapters may also implement these optional V6 hooks; the controller
 * degrades safely when one is absent:
 *   itemMeta(item)                  -> { enchantments, durability, maxDurability }
 *   getOffhand()                    -> item name or null
 *   equipArmor(piece)               -> equip a specific armour piece
 *   combatEvents()/drainCombatEvents()-> real totem/attack events, never inferred
 *   strafe(direction, options)      -> dodge movement
 *   useShield()                     -> raise the offhand shield
 *   attack(entity, { authorizedPlayer }) -> melee or charged ranged attack
 */
class BotAdapter {
  constructor({ name, world = null, logger = null, speed = 1 }) {
    this.name = name;
    this.world = world;
    this.logger = logger;
    this.speed = speed;
    this.connected = true;
    this.spawned = true;
    this.authenticated = true;
    this.health = 20;
    this.food = 20;
    this.saturation = 5;
    this.oxygen = 20;
    this.onFire = false;
    this.inLava = false;
    this.inWater = false;
    this.fallDistance = 0;
    this.velocity = { x: 0, y: 0, z: 0 };
    this.position = { x: 0, y: 64, z: 0 };
    this.yaw = 0;
    this.pitch = 0;
    this.dimension = 'overworld';
    this.inventory = {};
    // Set while the bot is a passenger in a boat/minecart. Adapters that do
    // not support vehicles leave it null and the boat controller degrades.
    this.vehicle = null;
    // Base adapters expose honest no-op boat methods, so method presence is
    // not evidence of support. Concrete adapters opt in explicitly.
    this.boatSupport = false;
    this.equipment = { pickaxe: 0, axe: 0, shovel: 0, sword: 0, armor: 0, shield: false, bow: false };
    this.isSleeping = false;
    this.effects = {};
    this.capabilities = ['mine', 'chop', 'farm', 'build', 'excavate', 'explore', 'combat', 'fish'];
    // SafetyTick records its real assessment here. summary() used to rescan
    // every entity inside _syncBots, which cost ~1s per state sync on the live
    // server. The cache is short-lived and falls back to a scan only when no
    // safety pass has run recently.
    this._threatSummary = null;
    this.deaths = 0;
    this.currentTaskId = null;
    this.activity = 'idle';
    this.recentTaskTypes = [];
    this.shuttingDown = false;
  }

  // --- lifecycle -----------------------------------------------------------
  /**
   * Drop the logical connection. Simulated adapters own no socket, but their
   * state must still become offline so dashboards and supervisors do not keep
   * reporting a stopped runtime as healthy bots.
   */
  async disconnect(reason = 'shutdown') {
    if (typeof this.stopTicking === 'function') this.stopTicking();
    const wasConnected = Boolean(this.connected);
    this.connected = false;
    this.spawned = false;
    this.authenticated = false;
    this.activity = 'offline';
    return { ok: true, wasConnected, reason };
  }

  /**
   * Clear the offline marker once a session is live again.
   *
   * `disconnect()` writes `activity = 'offline'`, and nothing used to clear it:
   * after a dashboard disconnect/reconnect (or a supervised rejoin) the bot was
   * online, ready and moving while its summary still advertised "offline", so
   * the dashboard card showed a dead activity for a live bot until restart.
   * Only the stale marker is replaced; a real activity is never clobbered.
   */
  markOnline(activity = 'idle') {
    if (this.activity === 'offline' && activity !== 'offline') this.activity = activity;
    return this.activity;
  }

  // --- synchronous state helpers -------------------------------------------
  /** A bot may only act autonomously once the connection gate has passed. */
  get ready() { return this.connected && this.spawned && this.authenticated; }

  get time() { return { timeOfDay: this.world ? this.world.time : 0, day: 1 }; }
  get entities() { return this.world ? this.world.entities : []; }

  /**
   * Monotonic terrain revision. RealBot increments it on block updates, chunk
   * load/unload and dimension changes; MockWorld increments it on edits. A
   * viewer cache uses this instead of rescanning identical terrain.
   */
  get worldRevision() {
    if (this.world && Number.isFinite(Number(this.world.revision))) return Number(this.world.revision);
    return Number(this._worldRevision) || 0;
  }

  /**
   * Chunk availability for the world viewer. Adapters without a chunk API
   * report `assumed` rather than pretending an unloaded chunk was observed.
   */
  chunkStateAt(x, z) {
    const cx = Math.floor(Number(x) / 16);
    const cz = Math.floor(Number(z) / 16);
    if (!Number.isFinite(cx) || !Number.isFinite(cz)) return { x: 0, z: 0, loaded: false, source: 'invalid' };
    return { x: cx, z: cz, loaded: true, source: 'assumed', dimension: this.dimension || 'overworld', observedAt: Date.now() };
  }

  getBlock(pos) { throw new Error('getBlock not implemented'); }
  blockAt(pos) { return this.getBlock(pos); }

  surfaceAt(x, z) {
    if (!this.world || typeof this.world.surfaceY !== 'function') return this.position.y;
    return this.world.surfaceY(x, z);
  }

  countItem(name) {
    if (!name) return 0;
    if (name.startsWith('category:')) return sumCategory(this.inventory, name.slice(9));
    return this.inventory[name] || 0;
  }

  hasItem(name) { return this.countItem(name); }

  /** First usable boat stack in the inventory, or null. */
  boatItem() {
    return Object.keys(this.inventory || {})
      .filter((name) => /(^|_)boat$/.test(name) && Number(this.inventory[name]) > 0)
      .sort((a, b) => (a === 'oak_boat' ? -1 : b === 'oak_boat' ? 1 : a.localeCompare(b)))[0] || null;
  }

  inventoryCount() { return Object.values(this.inventory).reduce((s, n) => s + n, 0); }

  distinctItems() { return Object.keys(this.inventory).filter((k) => this.inventory[k] > 0).length; }

  /** Slots, not distinct item names: 36 slots of 64 cobblestone is full. */
  isInventoryFull(limit = 36) { return this.inventorySlots(limit).used >= limit; }

  inventorySlots(capacity = 36) { return inventorySlotUsage(this.inventory, capacity); }

  hostileNear(position = this.position, radius = 16) {
    return this.entitiesNear(radius, position).filter((e) => e.hostile);
  }

  threatsNear(position = this.position, radius = 8) {
    return this.hostileNear(position, radius).length;
  }

  nearestThreat(position = this.position) {
    const list = this.hostileNear(position, 24);
    if (!list.length) return null;
    return list.sort((a, b) => distance(a.position, position) - distance(b.position, position))[0];
  }

  entitiesNear(radius = 16, position = this.position) {
    if (!this.world || !Array.isArray(this.world.entities)) return [];
    return this.world.entities
      .filter((e) => e.alive !== false && e.position && distance(e.position, position) <= radius)
      .map((e) => ({
        id: e.id,
        type: e.type,
        kind: e.kind,
        name: e.name || e.username || e.type,
        username: e.username,
        position: { ...e.position },
        // Follow interception needs the raw motion vector. Dropping it here
        // made every entity snapshot look stationary to PlayerController.
        velocity: e.velocity ? { x: Number(e.velocity.x) || 0, y: Number(e.velocity.y) || 0, z: Number(e.velocity.z) || 0 } : null,
        vehicle: e.vehicle ? { id: e.vehicle.id, name: e.vehicle.name || e.vehicle.type || null, type: e.vehicle.type || null } : null,
        passengers: Array.isArray(e.passengers) ? e.passengers.map((passenger) => passenger && passenger.id).filter((id) => id !== undefined) : [],
        health: e.health,
        hostile: Boolean(e.hostile),
        alive: e.alive !== false
      }));
  }

  entitiesByName(name) {
    return this.entitiesNear(64).filter((e) => e.type === name || e.name === name);
  }

  distanceTo(pos) { return distance(this.position, pos); }

  /** Optional boat primitives; controllers degrade honestly without them. */
  async placeBoat() { return { ok: false, error: 'adapter does not support boat placement' }; }
  async mountVehicle() { return { ok: false, error: 'adapter does not support mounting vehicles' }; }
  async dismountVehicle() { return { ok: false, error: 'adapter does not support dismounting vehicles' }; }
  async pickupBoat() { return { ok: false, error: 'adapter does not support recovering boats' }; }
  async steerBoat() { return { ok: false, error: 'adapter does not support steering boats' }; }

  /**
   * Optional villager trading primitive. Resolves to a normalised trade
   * window: `{ ok, entity, trades, trade(index, count), close() }`.
   */
  async openVillager() { return { ok: false, error: 'adapter does not support villager trading', code: 'TRADE_UNSUPPORTED' }; }

  /** Optional farming primitives; controllers degrade honestly without them. */
  async tillSoil() { return { ok: false, error: 'adapter does not support tilling soil' }; }
  async feed() { return { ok: false, error: 'adapter does not support animal feeding' }; }

  bestToolFor(category) {
    const table = { pickaxe: PICKAXES, axe: AXES, shovel: SHOVELS, sword: SWORDS, hoe: HOES }[category];
    if (!table) return null;
    return bestTool(this.inventory, table);
  }

  bestFoodItem({ critical = false, allowSpecial = false } = {}) {
    return bestFood(this.inventory, { critical, health: this.health, food: this.food, allowSpecial });
  }

  armorPoints() { return armorPoints(this.inventory); }

  hasBed() {
    return Object.keys(this.inventory).find((n) => BED_NAMES.has(n) && this.inventory[n] > 0) || null;
  }

  /** Called by the safety pass with the assessment it just computed. */
  recordThreatSummary({ threats = 0, nearest = null, at = Date.now() } = {}) {
    this._threatSummary = {
      at,
      count: Math.max(0, Number(threats) || 0),
      nearestDistance: nearest === null || nearest === undefined || !Number.isFinite(Number(nearest))
        ? null
        : Number(Number(nearest).toFixed(1))
    };
    return this._threatSummary;
  }

  summary() {
    // One entity scan for both the threat count and the nearest distance.
    // Calling threatsNear() and then nearestThreat() twice repeated the same
    // O(entities) work on every state-sync tick and could print NaN when an
    // entity had a malformed position.
    const now = Date.now();
    const cached = this._threatSummary;
    let threats;
    let nearestThreatDistance;
    let evidenceAt = cached ? cached.at : null;
    if (cached && now - cached.at <= 5000) {
      threats = cached.count;
      nearestThreatDistance = cached.nearestDistance;
    } else {
      const nearbyHostiles = this.entitiesNear(12).filter((entity) => entity.hostile);
      const nearest = nearbyHostiles
        .filter((entity) => entity.position && Number.isFinite(Number(entity.position.x)) && Number.isFinite(Number(entity.position.y)) && Number.isFinite(Number(entity.position.z)))
        .map((entity) => ({ entity, distance: distance(entity.position, this.position) }))
        .filter((entry) => Number.isFinite(entry.distance))
        .sort((a, b) => a.distance - b.distance)[0] || null;
      threats = nearbyHostiles.length;
      nearestThreatDistance = nearest ? Number(nearest.distance.toFixed(1)) : undefined;
      evidenceAt = now;
    }
    return {
      name: this.name,
      connected: this.connected,
      spawned: this.spawned,
      authenticated: this.authenticated,
      ready: this.ready,
      health: this.health,
      food: this.food,
      saturation: this.saturation,
      oxygen: this.oxygen,
      onFire: this.onFire,
      inLava: this.inLava,
      inWater: this.inWater,
      fallDistance: this.fallDistance,
      velocity: { ...this.velocity },
      position: { ...this.position },
      yaw: this.yaw,
      dimension: this.dimension,
      worldRevision: this.worldRevision,
      inventory: { ...this.inventory },
      equipment: { ...this.equipment },
      vehicle: this.vehicle ? { id: this.vehicle.id, type: this.vehicle.type || null, name: this.vehicle.name || this.vehicle.type || null } : null,
      armor: this.armorPoints(),
      isSleeping: this.isSleeping,
      effects: { ...this.effects },
      capabilities: this.capabilities.slice(),
      threats,
      nearestThreatDistance,
      threatEvidenceAt: evidenceAt,
      deaths: this.deaths,
      currentTaskId: this.currentTaskId,
      // 'offline' activity on a connected bot is a contradiction: only
      // disconnect() writes that marker, so a live session reports the real
      // activity and a dead one keeps reporting offline.
      activity: this.connected ? (this.activity === 'offline' ? 'idle' : this.activity) : 'offline',
      time: this.time,
      uptimeMs: this.uptimeMs || 0,
      inventoryFull: this.isInventoryFull(),
      activityDetail: this.activityDetail || null
    };
  }

  describeItem(name) { return { name, category: categoryOf(name) }; }
}

module.exports = { BotAdapter };
