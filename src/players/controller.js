'use strict';

const { BOT_NAMES, config } = require('../config');
const { isHostile } = require('../actions/common');
const { cleanName } = require('./registry');
const { BoatController } = require('../navigation/boat');

const FOLLOW_DISTANCE = 3;
const GUARD_RADIUS = 8;
const LOOT_LIMIT = 12;
const PROTECTED = new Set([
  'shield', 'totem_of_undying', 'bow', 'crossbow', 'arrow', 'spectral_arrow', 'tipped_arrow',
  'golden_apple', 'enchanted_golden_apple', 'elytra', 'firework_rocket'
]);
const PROTECTED_PATTERN = /(_pickaxe|_axe|_sword|_shovel|_hoe|_helmet|_chestplate|_leggings|_boots)$/;
const LOOT_PATTERN = /(_log|_planks|_sapling|_propagule|raw_|_ingot|_nugget|coal|charcoal|diamond|emerald|redstone|lapis_lazuli|quartz|amethyst_shard|netherite_scrap|copper_ingot|gold_ingot|iron_ingot|wheat|carrot|potato|beetroot|_seeds|pumpkin|melon_slice|sugar_cane|string|bone|gunpowder|ender_pearl|slime_ball|leather|feather|_hide|_meat|beef|porkchop|chicken|mutton|rabbit|bread|cod|salmon|_wool|glow_ink_sac|ink_sac|nautilus_shell|heart_of_the_sea|honeycomb|honey_bottle)$/;

function textOnly(value, max = 200) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f§]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || text.length > max) return null;
  // Chat that starts with '/' would execute a server command, not a message.
  if (text.startsWith('/')) return null;
  return text;
}

/**
 * Operator-directed interaction with a real player. Nothing here grants PvP:
 * follow, guard, escort, give and loot only move, toss items or fight hostiles.
 * A player is never attacked by this controller.
 */
class PlayerController {
  constructor({ bot, registry = null, combat = null, logger = null, teamNames = BOT_NAMES } = {}) {
    if (!bot) throw new Error('PlayerController requires a bot');
    this.bot = bot;
    // Teammates are never valid targets. The shipped roster is one bot; a fleet
    // passes its own list so every teammate name is still refused.
    this.teamNames = Array.isArray(teamNames) && teamNames.length ? teamNames : BOT_NAMES;
    this.registry = registry;
    this.combat = combat;
    this.logger = logger;
    this.mode = null;
    this.target = null;
    this.followDistance = FOLLOW_DISTANCE;
    this.guardRadius = GUARD_RADIUS;
    this.lastAction = null;
    this.lastActionAt = 0;
    this.lastError = null;
    this.lastMoveAt = 0;
    this.lastMoveResult = null;
    this.lastTargetPosition = null;
    this.lastTargetAt = 0;
    this.followLead = 0;
    this.followCatchUp = false;
    this.lastDrop = null;
    this.lastMessage = null;
    this.offlineSince = null;
    this.observing = null;
    // Boat following is part of the player watch, not a separate task. It
    // engages only for FOLLOW/ESCORT while the target is on water and a boat
    // is available; otherwise the walking controller below stays authoritative.
    this.boat = new BoatController({ bot, logger });
    this.stats = { follows: 0, guards: 0, escorts: 0, observations: 0, drops: 0, delivered: 0, messages: 0, defences: 0, autoStops: 0, boatFollows: 0 };
  }

  _releaseBoat(reason) {
    if (!this.boat || typeof this.boat.release !== 'function') return null;
    if (!this.boat.isMounted() && this.boat.state === 'idle') {
      this._boatRelease = null;
      return null;
    }
    this._boatRelease = this.boat.release({ reason }).catch((err) => {
      this.lastError = err.message;
      return { ok: false, error: err.message };
    });
    return this._boatRelease;
  }

  isActive() { return Boolean(this.mode && this.target); }

  /**
   * With no argument this is the original discovery scan. With a name it starts
   * a passive OBSERVE watch: the bot keeps its distance and reports presence,
   * but never paths to a remembered coordinate or attacks the player.
   */
  observe(name = null) {
    if (name === null || name === undefined || name === '') {
      if (this.registry) this.registry.observeBot(this.bot);
      return this.registry ? this.registry.list({ limit: 200 }) : [];
    }
    const target = this._target(name);
    if (!target.ok) return target;
    this._releaseBoat('switching to observe');
    this.mode = 'OBSERVE';
    this.target = target.name;
    this.followDistance = Math.max(4, this.followDistance);
    this.observing = { since: Date.now(), lastPosition: null };
    this.stats.observations++;
    this._syncActivity();
    this._note(`observe ${target.name}`);
    return { ok: true, bot: this.bot.name, mode: this.mode, target: this.target, visible: Boolean(target.entity) };
  }

  watch(name) { return this.observe(name); }

  unwatch(name = null) {
    if (this.mode !== 'OBSERVE') return { ok: true, stopped: false, already: true, mode: this.mode };
    const wanted = name == null ? null : cleanName(name);
    if (wanted && wanted.toLowerCase() !== String(this.target || '').toLowerCase()) {
      return { ok: true, stopped: false, already: true, mode: this.mode, target: this.target };
    }
    const previous = this.target;
    this.mode = null;
    this.target = null;
    this.observing = null;
    this._syncActivity();
    this._note(`unwatch ${previous}`);
    return { ok: true, stopped: true, previousTarget: previous };
  }

  _syncActivity() {
    if (!this.registry || typeof this.registry.setActivity !== 'function') return;
    this.registry.setActivity(this.bot.name, this.isActive() ? { mode: this.mode, target: this.target } : null);
  }

  _note(action, error = null) {
    this.lastAction = action;
    this.lastActionAt = Date.now();
    this.lastError = error;
    if (error && this.logger) this.logger.warn(`[${this.bot.name}] player ${action}: ${error}`);
  }

  _entity(name) {
    const cleaned = cleanName(name);
    if (!cleaned) return null;
    let list = [];
    try {
      list = typeof this.bot.entitiesNear === 'function' ? this.bot.entitiesNear(64) : [];
    } catch (_) { return null; }
    const wanted = cleaned.toLowerCase();
    return list.find((entity) => String(entity.username || entity.name || '').toLowerCase() === wanted) || null;
  }

  _target(name) {
    // A command can arrive between entity updates; refresh this bot's sightings
    // before rejecting a player the fleet has in fact just seen.
    if (this.registry) this.registry.observeBot(this.bot);
    const raw = String(name || '').trim();
    if (this.teamNames.some((bot) => bot.toLowerCase() === raw.toLowerCase())) {
      return { ok: false, code: 'TEAMMATE', error: `${raw} is a team bot, not a player` };
    }
    const cleaned = cleanName(name);
    if (!cleaned) return { ok: false, code: 'INVALID_NAME', error: `invalid player name '${name}'` };
    const entry = this.registry ? this.registry.get(cleaned) : null;
    if (!entry) return { ok: false, code: 'PLAYER_NOT_SEEN', error: `${cleaned} has not been seen by the fleet` };
    const row = this.registry && typeof this.registry.getRow === 'function' ? this.registry.getRow(cleaned) : null;
    if (row && row.online === false) {
      return { ok: false, code: 'PLAYER_OFFLINE', error: `${entry.name} is offline` };
    }
    const entity = this._entity(cleaned);
    return { ok: true, name: cleaned, entry, entity };
  }

  /**
   * A moving player is not where they were when the tick began. Lead the
   * target by a fraction of the closing distance so a following bot walks
   * toward where the player is going, not into the block they left. Mineflayer
   * reports velocity per tick; MockBot and some proxies use blocks/second, so
   * normalise both. The lead is capped at four blocks to keep one bad packet
   * from sending a bot off a cliff.
   */
  _interceptPoint(entity, { previousPosition = null, previousAt = 0 } = {}) {
    const base = entity && entity.position ? { ...entity.position } : null;
    if (!base) return { position: null, leadMs: 0, speed: 0 };
    const now = Date.now();
    let vx = Number(entity.velocity && entity.velocity.x) || 0;
    let vz = Number(entity.velocity && entity.velocity.z) || 0;
    let bps = Math.hypot(vx, vz);
    const elapsed = previousAt ? now - previousAt : 0;
    if (previousPosition && elapsed >= 40 && elapsed <= 2500 && bps < 0.05) {
      // No usable velocity vector: derive it from the last two sightings.
      const dt = elapsed / 1000;
      vx = (base.x - previousPosition.x) / dt;
      vz = (base.z - previousPosition.z) / dt;
      bps = Math.hypot(vx, vz);
    } else if (bps > 0 && bps <= 4) {
      // Blocks per tick -> blocks per second.
      vx *= 20; vz *= 20; bps *= 20;
    }
    if (!Number.isFinite(bps) || bps < 0.6) return { position: base, leadMs: 0, speed: 0 };
    const gap = Math.hypot(base.x - this.bot.position.x, base.z - this.bot.position.z);
    const seconds = Math.max(0.12, Math.min(1.1, Math.max(0, gap - this.followDistance) / Math.max(1, bps) * 0.65));
    const lead = Math.min(4, bps * seconds);
    return {
      position: { x: base.x + (vx / bps) * lead, y: base.y, z: base.z + (vz / bps) * lead },
      leadMs: Math.round(seconds * 1000),
      speed: Number(bps.toFixed(2))
    };
  }

  follow(name, { distance = FOLLOW_DISTANCE } = {}) {
    const target = this._target(name);
    if (!target.ok) return target;
    // The top-level `follow` command supports 2-16; `players follow` keeps its
    // narrower 1-8 UI range. Do not silently clamp an explicit operator value.
    const dist = Math.max(1, Math.min(16, Number(distance) || FOLLOW_DISTANCE));
    if (this.mode !== 'FOLLOW' || String(this.target || '').toLowerCase() !== target.name.toLowerCase()) {
      this._releaseBoat('follow target changed');
    }
    this.mode = 'FOLLOW';
    this.target = target.name;
    this.followDistance = dist;
    // Two follow controllers chasing two goals would fight for the pathfinder.
    if (this.combat && this.combat.mode === 'FOLLOW' && typeof this.combat.stopFollow === 'function') this.combat.stopFollow();
    this.offlineSince = null;
    this.stats.follows++;
    this._syncActivity();
    this._note(`follow ${target.name}`);
    return { ok: true, bot: this.bot.name, mode: this.mode, target: this.target, distance: dist, visible: Boolean(target.entity) };
  }

  guard(name, { radius = GUARD_RADIUS, distance = FOLLOW_DISTANCE } = {}) {
    const target = this._target(name);
    if (!target.ok) return target;
    this._releaseBoat('switching to guard');
    this.mode = 'GUARD';
    this.target = target.name;
    if (this.combat && this.combat.mode === 'FOLLOW' && typeof this.combat.stopFollow === 'function') this.combat.stopFollow();
    this.guardRadius = Math.max(3, Math.min(16, Number(radius) || GUARD_RADIUS));
    this.followDistance = Math.max(1, Math.min(8, Number(distance) || FOLLOW_DISTANCE));
    this.offlineSince = null;
    this.stats.guards++;
    this._syncActivity();
    this._note(`guard ${target.name}`);
    return { ok: true, bot: this.bot.name, mode: this.mode, target: this.target, radius: this.guardRadius, distance: this.followDistance, visible: Boolean(target.entity) };
  }

  /**
   * Escort is deliberately more than a renamed guard: it follows a moving
   * player at a close distance and defends them on the way. The mode is kept
   * distinct in status so unfollow and stop can leave it intact.
   */
  escort(name, { distance = 2, radius = 10 } = {}) {
    const target = this._target(name);
    if (!target.ok) return target;
    if (this.mode !== 'ESCORT' || String(this.target || '').toLowerCase() !== target.name.toLowerCase()) {
      this._releaseBoat('escort target changed');
    }
    this.mode = 'ESCORT';
    this.target = target.name;
    this.followDistance = Math.max(1, Math.min(4, Number(distance) || 2));
    this.guardRadius = Math.max(4, Math.min(16, Number(radius) || 10));
    this.offlineSince = null;
    if (this.combat && this.combat.mode === 'FOLLOW' && typeof this.combat.stopFollow === 'function') this.combat.stopFollow();
    this.stats.escorts++;
    this._syncActivity();
    this._note(`escort ${target.name}`);
    return {
      ok: true, bot: this.bot.name, mode: this.mode, target: this.target,
      radius: this.guardRadius, distance: this.followDistance, visible: Boolean(target.entity)
    };
  }

  stop() {
    const previous = this.target ? `${this.mode}:${this.target}` : this.mode;
    this.mode = null;
    this.target = null;
    if (typeof this.bot.cancelMotion === 'function') {
      try { this.bot.cancelMotion('player watch stopped'); } catch (_) { /* optional */ }
    }
    this._releaseBoat('player watch stopped');
    this.observing = null;
    this.offlineSince = null;
    this._syncActivity();
    this._note('stop');
    return { ok: true, bot: this.bot.name, stopped: true, previous };
  }

  /**
   * Clear only a follow watch. Guard and escort are deliberate protection
   * modes and must not be removed by an "unfollow" button. A player name is
   * optional: when it is supplied, a follow for a different player is left
   * untouched and the result says so.
   */
  unfollow(name = null) {
    const wanted = name == null || name === '' ? null : cleanName(name);
    if (name != null && name !== '' && !wanted) {
      return { ok: false, code: 'INVALID_NAME', error: `invalid player name '${name}'` };
    }
    if (this.mode !== 'FOLLOW' || !this.target) {
      return {
        ok: true, bot: this.bot.name, active: false, stopped: false, already: true,
        mode: this.mode, target: this.target
      };
    }
    if (wanted && this.target.toLowerCase() !== wanted.toLowerCase()) {
      return {
        ok: true, bot: this.bot.name, active: false, stopped: false, already: true,
        mode: this.mode, target: this.target, skippedTarget: wanted
      };
    }
    const previousTarget = this.target;
    const previousMode = this.mode;
    this.mode = null;
    this.target = null;
    if (this.combat && this.combat.mode === 'FOLLOW' && typeof this.combat.stopFollow === 'function') this.combat.stopFollow();
    if (typeof this.bot.cancelMotion === 'function') {
      try { this.bot.cancelMotion('player unfollowed'); } catch (_) { /* optional */ }
    }
    this._releaseBoat('player unfollowed');
    this._syncActivity();
    this._note(`unfollow ${previousTarget}`);
    return {
      ok: true, bot: this.bot.name, active: false, stopped: true,
      previousMode, target: previousTarget, mode: null
    };
  }

  async come(name, { distance = 2, timeoutMs = 15000 } = {}) {
    const target = this._target(name);
    if (!target.ok) return target;
    if (!target.entity) return { ok: false, bot: this.bot.name, target: target.name, code: 'PLAYER_NOT_VISIBLE', error: `${target.name} is not in render distance` };
    const move = await this.bot.goNear(target.entity, Math.max(1, Number(distance) || 2), {
      timeoutMs, priority: 'operator', owner: `player-come:${target.name}`
    });
    const ok = Boolean(move && move.ok !== false);
    this._note(`come ${target.name}`, ok ? null : (move && move.error));
    return { ok, bot: this.bot.name, target: target.name, ...move };
  }

  async tick({ deadlineAt = 0 } = {}) {
    if (!this.isActive()) {
      if (this.boat && this.boat.isMounted()) this._releaseBoat('player watch cleared');
      return { ok: true, active: false, status: this.status() };
    }
    if (!this.bot.position) return { ok: true, active: true, visible: false, error: 'bot has no position', status: this.status() };
    // Snapshot the watch identity for this pass. stop()/unfollow() can run
    // while a movement await is in flight (the safety watchdog cancels the
    // action at its budget). Reading this.mode after that await produced the
    // live "safety tick failed: Cannot read properties of null (reading
    // 'toLowerCase')" and could also move a bot towards a target the operator
    // had already cleared.
    const mode = this.mode;
    const target = this.target;
    const stillActive = () => this.mode === mode && this.target === target;
    const cancelled = () => ({
      ok: true, active: false, cancelled: true, target, mode,
      reason: 'player watch cleared while movement was in flight', status: this.status()
    });
    const remainingMs = () => (deadlineAt ? deadlineAt - Date.now() : null);
    // Leave a small margin for bookkeeping after the adapter returns. A
    // 9s goNear inside a 6s safety pass was the whole player-watch budget in
    // the operator log, so the pass timed out and cancelled its own movement
    // on every lap.
    const budgetFor = (cap) => {
      const left = remainingMs();
      if (left === null) return cap;
      return Math.max(0, Math.min(cap, left - 250));
    };
    const seen = this.registry ? this.registry.getRow(target) : null;
    const entity = this._entity(target);
    if (!entity) {
      // The directory keeps a last-known position. A stale position is worse
      // than waiting, but a *fresh* one (the player just walked past render
      // distance) is worth closing: the watch should not freeze the instant the
      // entity disappears for a tick.
      const online = Boolean(seen && seen.online);
      if (!online) {
        if (!this.offlineSince) this.offlineSince = Date.now();
        // A real disconnect must cancel a watch, not leave a bot frozen in a
        // mode forever. One minute allows ordinary chunk unloads to recover.
        if (Date.now() - this.offlineSince >= 60000) {
          const previous = `${this.mode}:${this.target}`;
          this.mode = null;
          this.target = null;
          this.observing = null;
          this.offlineSince = null;
          this.stats.autoStops++;
          this._releaseBoat('target offline');
          this._syncActivity();
          this._note('auto-stop: target offline', `${previous} target was offline for 60s`);
          return { ok: true, active: false, visible: false, online: false, autoStopped: true, previous, status: this.status() };
        }
      } else {
        this.offlineSince = null;
      }
      // The directory can still hold a position fresher than the entity scan
      // (a player walking just past render distance). Keep closing that gap
      // instead of standing still until they reappear.
      const fresh = Boolean(seen && seen.online && seen.positionFresh && seen.position);
      const gap = fresh ? Math.hypot(seen.position.x - this.bot.position.x, seen.position.y - this.bot.position.y, seen.position.z - this.bot.position.z) : Infinity;
      // A mounted boat must keep its own controls while the entity is briefly
      // out of render distance. Calling the pathfinder here would fight the
      // hull and could leave the boat behind. A fresh last-known water position
      // may also start a boat phase; a stale one only holds or releases.
      if (this.boat && (this.boat.isMounted() || (fresh && gap > this.followDistance + 1.5))) {
        const pseudo = {
          name: target, username: target,
          position: fresh ? { ...seen.position } : { ...this.bot.position },
          velocity: null
        };
        const boat = await this.boat.tick({
          entity: pseudo,
          targetPosition: pseudo.position,
          distance: this.followDistance,
          deadlineAt,
          fresh
        });
        if (!stillActive()) {
          if (boat && boat.engaged) this._releaseBoat('watch cleared during a boat step');
          return cancelled();
        }
        if (boat && boat.engaged) {
          this.lastMoveAt = Date.now();
          this._note(`boat ${boat.phase || 'hold'} ${target}`, boat.error || null);
          return {
            ok: boat.ok !== false, active: true, visible: false, online,
            target, mode, movement: 'boat', boat,
            positionFresh: fresh, lastSeenPursuit: fresh,
            status: this.status()
          };
        }
        if (this.boat.isMounted()) {
          // The vehicle is still authoritative: never hand the bot to the
          // walker while it is sitting in a hull.
          this._note('boat hold while the target is unseen', boat ? boat.reason || null : null);
          return {
            ok: false, active: true, visible: false, online,
            target, mode, movement: 'boat', boat,
            positionFresh: fresh, lastSeenPursuit: false,
            status: this.status()
          };
        }
      }
      if (fresh && gap > this.followDistance + 1.5 && Date.now() >= this.lastMoveAt + 900) {
        const moveBudget = budgetFor(1800);
        if (moveBudget >= 500) {
          this.lastMoveAt = Date.now();
          const move = await this.bot.goNear({ name: target, position: seen.position }, this.followDistance, {
            timeoutMs: moveBudget, priority: 'operator', owner: `player-${mode.toLowerCase()}:${target}`
          });
          if (!stillActive()) return cancelled();
          this.lastMoveResult = move ? {
            ok: move.ok !== false, error: move.error || null, attempts: move.attempts || null,
            durationMs: move.durationMs || null, arrived: move.arrived === undefined ? null : move.arrived
          } : null;
          return {
            ok: Boolean(move && move.ok !== false), active: true, visible: false, online,
            target, mode, move, positionFresh: true, lastSeenPursuit: true, status: this.status()
          };
        }
      }
      return {
        ok: true, active: true, visible: false, online, target: this.target, mode: this.mode,
        positionFresh: Boolean(seen && seen.positionFresh), status: this.status()
      };
    }
    this.offlineSince = null;
    const observedAt = Date.now();
    // Keep the sighting we are about to replace: it is the positional fallback
    // when the adapter cannot supply a velocity vector.
    const previousPosition = this.lastTargetPosition ? { ...this.lastTargetPosition } : null;
    const previousAt = this.lastTargetAt || 0;
    if (!this.lastTargetPosition || observedAt - this.lastTargetAt >= 150) {
      this.lastTargetPosition = { ...entity.position };
      this.lastTargetAt = observedAt;
    }
    const dist = Math.hypot(entity.position.x - this.bot.position.x, entity.position.y - this.bot.position.y, entity.position.z - this.bot.position.z);
    if (mode === 'OBSERVE') {
      if (this.observing) this.observing.lastPosition = seen && seen.position ? { ...seen.position } : { ...entity.position };
      return { ok: true, active: true, visible: true, target, mode, distance: dist, observation: true, status: this.status() };
    }
    if ((mode === 'GUARD' || mode === 'ESCORT') && this.combat && !(this.boat && this.boat.isMounted())) {
      const threats = (typeof this.bot.entitiesNear === 'function' ? this.bot.entitiesNear(this.guardRadius, entity.position) : [])
        .filter((candidate) => isHostile(candidate)
          || (Boolean(candidate && (candidate.username || candidate.type === 'player'))
            && this.combat.pvp && this.combat.pvp.isAuthorized(candidate)))
        .sort((a, b) => Math.hypot(a.position.x - entity.position.x, a.position.z - entity.position.z)
          - Math.hypot(b.position.x - entity.position.x, b.position.z - entity.position.z));
      if (threats.length && Number(this.bot.health) > 6) {
        const threat = threats[0];
        const reach = Math.hypot(threat.position.x - this.bot.position.x, threat.position.y - this.bot.position.y, threat.position.z - this.bot.position.z);
        if (reach > 3.5) {
          const approachBudget = budgetFor(3000);
          if (approachBudget >= 500) {
            const approach = await this.bot.goNear(threat, 2, {
              timeoutMs: approachBudget, priority: 'operator', owner: `player-${mode.toLowerCase()}:${target}`
            });
            if (!stillActive()) return cancelled();
            if (approach && approach.ok === false) this.lastError = approach.error || 'could not reach a threat near the player';
          }
        }
        const attack = await this.combat.attackEntity(threat);
        if (!stillActive()) return cancelled();
        if (attack && attack.ok) {
          this.stats.defences++;
          this._note(`${mode.toLowerCase()} defence ${threats[0].name || threats[0].type}`);
          return { ok: true, active: true, visible: true, target, mode, defence: attack, distance: dist, status: this.status() };
        }
        if (attack && attack.ok === false) this.lastError = attack.error || 'guard attack refused';
      }
    }
    // A far target gets a faster cadence and a longer move budget; a target
    // already in range does not spend the safety pass pathfinding again.
    this.followCatchUp = dist > this.followDistance + 6;
    const cooldown = this.followCatchUp ? 500 : 800;
    const intercept = this._interceptPoint(entity, { previousPosition, previousAt });
    // Boats steer more slowly than a sprinting player, so lead by at most half
    // the walking intercept. A full 4-block lead made the hull orbit the player.
    const boatTarget = {
      x: entity.position.x + ((intercept.position ? intercept.position.x : entity.position.x) - entity.position.x) * 0.5,
      y: entity.position.y,
      z: entity.position.z + ((intercept.position ? intercept.position.z : entity.position.z) - entity.position.z) * 0.5
    };
    if ((mode === 'FOLLOW' || mode === 'ESCORT') && this.boat
      && (dist > this.followDistance + 1.5 || this.boat.isMounted())) {
      const beforeDistance = dist;
      const boat = await this.boat.tick({
        entity,
        targetPosition: boatTarget,
        distance: this.followDistance,
        deadlineAt,
        fresh: true
      });
      if (!stillActive()) {
        if (boat && boat.engaged) this._releaseBoat('watch cleared during a boat step');
        return cancelled();
      }
      if (boat && boat.engaged) {
        this.followLead = intercept.leadMs;
        this.lastMoveAt = Date.now();
        if (boat.move) {
          this.lastMoveResult = {
            ok: boat.move.ok !== false,
            error: boat.move.error || null,
            durationMs: boat.move.durationMs || null,
            arrived: null
          };
        }
        if (boat.error) this.lastError = boat.error;
        else if (boat.phase === 'boating') this.lastError = null;
        if (boat.phase === 'boating' && !this._boatWasBoating) this.stats.boatFollows++;
        this._boatWasBoating = boat.phase === 'boating';
        this._note(`boat ${boat.phase || 'follow'} ${target}`, boat.error || null);
        const afterDistance = Math.hypot(
          entity.position.x - this.bot.position.x,
          entity.position.y - this.bot.position.y,
          entity.position.z - this.bot.position.z
        );
        return {
          ok: boat.ok !== false, active: true, visible: true, target, mode,
          movement: 'boat', boat, distance: afterDistance,
          closedTo: afterDistance < beforeDistance,
          status: this.status()
        };
      }
      if (this.boat.isMounted()) {
        this._note('boat hold while the target is out of reach', boat ? boat.reason || null : null);
        return {
          ok: false, active: true, visible: true, target, mode,
          movement: 'boat', boat, distance: dist,
          closedTo: false, status: this.status()
        };
      }
      this._boatWasBoating = false;
    }
    if (dist > this.followDistance + 1.5 && Date.now() >= this.lastMoveAt + cooldown) {
      const moveBudget = budgetFor(this.followCatchUp ? 3200 : 2400);
      if (moveBudget < 600) {
        return {
          ok: true, active: true, visible: true, target, mode, distance: dist,
          deferred: true, budgetExhausted: true,
          error: 'safety budget too low for another player-watch move', status: this.status()
        };
      }
      this.followLead = intercept.leadMs;
      const goal = { ...entity, position: intercept.position || entity.position };
      this.lastMoveAt = Date.now();
      const move = await this.bot.goNear(goal, this.followDistance, {
        timeoutMs: moveBudget, priority: 'operator', owner: `player-${mode.toLowerCase()}:${target}`
      });
      if (!stillActive()) return cancelled();
      this.lastMoveResult = move ? {
        ok: move.ok !== false, error: move.error || null, attempts: move.attempts || null,
        durationMs: move.durationMs || null, arrived: move.arrived === undefined ? null : move.arrived
      } : null;
      if (move && move.ok === false) {
        this.lastError = move.error || 'could not reach player';
        // The safety pass may have stopped this path at its own budget. Do not
        // immediately re-issue the same goal on the next lap; that churn was
        // logged as "movement request was superseded" for every follow.
        this.lastMoveAt = Date.now() + 800;
      }
      this._note(`${mode.toLowerCase()} ${target}`, move && move.ok === false ? (move.error || 'move failed') : null);
      return {
        ok: Boolean(move && move.ok !== false), active: true, visible: true, target, mode, move,
        distance: dist, intercept: { leadMs: intercept.leadMs, speed: intercept.speed }, catchUp: this.followCatchUp,
        status: this.status()
      };
    }
    return {
      ok: true, active: true, visible: true, target, mode, distance: dist,
      inRange: dist <= this.followDistance + 1.5, catchUp: this.followCatchUp, status: this.status()
    };
  }

  /**
   * Toss in stack-sized calls. A real inventory stack cannot exceed 64, so one
   * `tossItem(item, 200)` would only drop 64 and silently under-deliver.
   */
  async _toss(item, amount, { maxCalls = 8 } = {}) {
    let requested = Math.max(0, Number(amount) || 0);
    let delivered = 0;
    let calls = 0;
    while (requested > 0 && calls < maxCalls) {
      const before = Number(this.bot.countItem(item)) || 0;
      if (!before) break;
      const toss = await this.bot.tossItem(item, Math.min(64, requested, before));
      const after = Number(this.bot.countItem(item)) || 0;
      const moved = Math.max(0, before - after);
      if (!toss || toss.ok === false || moved <= 0) break;
      delivered += moved;
      requested -= moved;
      calls++;
    }
    return { delivered, remaining: Math.max(0, Number(this.bot.countItem(item)) || 0), calls, short: requested > 0 };
  }

  async _deliver(name, item, count) {
    const target = this._target(name);
    if (!target.ok) return target;
    if (!target.entity) return { ok: false, bot: this.bot.name, target: target.name, code: 'PLAYER_NOT_VISIBLE', error: `${target.name} is not in render distance` };
    const held = Math.max(0, Number(this.bot.countItem(item)) || 0);
    if (!held) return { ok: false, bot: this.bot.name, target: target.name, item, code: 'NOT_HELD', error: `not holding ${item}` };
    const move = await this.bot.goNear(target.entity, 2, { timeoutMs: 12000, priority: 'operator', owner: `player-give:${target.name}` });
    if (move && move.ok === false) return { ok: false, bot: this.bot.name, target: target.name, item, error: `cannot reach ${target.name}: ${move.error}` };
    // Mineflayer throws in the look direction; face the player so the stack
    // lands at their feet instead of behind the bot.
    if (typeof this.bot.lookAt === 'function') await this.bot.lookAt(target.entity.position);
    const amount = Math.max(1, Math.min(held, Number(count) || held));
    const toss = await this._toss(item, amount);
    const delivered = toss.delivered;
    if (delivered <= 0) {
      return { ok: false, bot: this.bot.name, target: target.name, item, error: 'toss failed', held };
    }
    this.stats.drops++;
    this.stats.delivered += delivered;
    this.lastDrop = { target: target.name, item, count: delivered, at: Date.now() };
    this._note(`gave ${delivered} ${item} to ${target.name}`);
    return {
      ok: true, bot: this.bot.name, target: target.name, item, count: delivered,
      requested: amount, remaining: toss.remaining, partial: delivered < amount, atDistance: 2
    };
  }

  async give(name, item, count = 1) {
    const cleaned = String(item || '').trim().toLowerCase();
    if (!cleaned) return { ok: false, code: 'INVALID_ITEM', error: 'give requires an item name' };
    const target = this._target(name);
    if (!target.ok) return target;
    return this._deliver(target.name, cleaned, Number(count) || 1);
  }

  /**
   * Excess loot only. The configured reserves (logs, ingots, torches, food,
   * building blocks, water) are the team's working stock; dropping them to a
   * player would silently disable crafting, lighting and the next build.
   */
  _lootItems() {
    const equipment = new Set(Object.values(this.bot.equipment || {}).map((value) => (value && value.name) || value).filter(Boolean));
    const reserves = config.reserves || {};
    const food = new Set(['bread', 'cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton', 'cooked_rabbit', 'cooked_cod', 'cooked_salmon', 'apple', 'carrot', 'potato', 'beetroot', 'melon_slice', 'sweet_berries', 'glow_berries']);
    const building = new Set(['cobblestone', 'stone', 'dirt', 'sand', 'gravel', 'andesite', 'diorite', 'granite', 'tuff', 'deepslate', 'oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'cherry_planks', 'mangrove_planks']);
    let foodReserve = Number(reserves.food) || 0;
    let buildingReserve = Number(reserves.building_blocks) || 0;
    const keep = {
      oak_log: Number(reserves.oak_log) || 0,
      iron_ingot: Number(reserves.iron_ingot) || 0,
      torch: Number(reserves.torch) || 0,
      water_bucket: Number(reserves.water_bucket) || 0
    };
    const candidates = [];
    for (const [name, raw] of Object.entries(this.bot.inventory || {})) {
      const count = Number(raw) || 0;
      if (count <= 0 || !LOOT_PATTERN.test(name) || PROTECTED.has(name)
        || PROTECTED_PATTERN.test(name) || equipment.has(name)) continue;
      let available = count;
      if (keep[name] !== undefined) available = Math.max(0, available - keep[name]);
      if (food.has(name)) {
        const held = Math.min(available, foodReserve);
        foodReserve -= held;
        available -= held;
      }
      if (building.has(name) || /_planks$/.test(name)) {
        const held = Math.min(available, buildingReserve);
        buildingReserve -= held;
        available -= held;
      }
      if (available > 0) candidates.push({ name, count: available });
    }
    return candidates.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Drop loot (or one named item) at a player's feet; gear and totems stay. */
  async dropLoot(name, { item = 'loot', count = null, limit = LOOT_LIMIT } = {}) {
    const target = this._target(name);
    if (!target.ok) return target;
    if (!target.entity) return { ok: false, bot: this.bot.name, target: target.name, code: 'PLAYER_NOT_VISIBLE', error: `${target.name} is not in render distance` };
    const explicit = item && String(item).toLowerCase() !== 'loot' && String(item).toLowerCase() !== 'all';
    const candidates = explicit
      ? [{ name: String(item).trim().toLowerCase(), count: Number(count) || Number(this.bot.countItem(item)) || 0 }]
      : this._lootItems();
    const wanted = candidates.filter((entry) => entry.count > 0 && this.bot.countItem(entry.name) > 0);
    if (!wanted.length) return { ok: false, bot: this.bot.name, target: target.name, code: 'NOTHING_TO_DROP', error: 'no loot is held (gear, tools, armour, totems and food reserves are protected)' };
    const move = await this.bot.goNear(target.entity, 2, { timeoutMs: 12000, priority: 'operator', owner: `player-drop:${target.name}` });
    if (move && move.ok === false) return { ok: false, bot: this.bot.name, target: target.name, error: `cannot reach ${target.name}: ${move.error}` };
    if (typeof this.bot.lookAt === 'function') await this.bot.lookAt(target.entity.position);
    const dropped = [];
    const failures = [];
    const selected = wanted.slice(0, Math.max(1, Math.min(24, Number(limit) || LOOT_LIMIT)));
    const skipped = Math.max(0, wanted.length - selected.length);
    for (const entry of selected) {
      const before = Number(this.bot.countItem(entry.name)) || 0;
      if (!before) continue;
      const allowed = Math.min(before, Number(entry.count) || before);
      const amount = Math.min(allowed, Number(count) || allowed);
      const toss = await this._toss(entry.name, amount);
      if (toss.delivered > 0) {
        dropped.push({ item: entry.name, count: toss.delivered, remaining: toss.remaining, partial: toss.short });
        this.stats.drops++;
        this.stats.delivered += toss.delivered;
      } else {
        failures.push({ item: entry.name, error: 'toss failed' });
      }
    }
    if (!dropped.length) {
      return { ok: false, bot: this.bot.name, target: target.name, dropped, failures, skipped, error: failures[0] ? failures[0].error : 'nothing was dropped' };
    }
    const total = dropped.reduce((sum, entry) => sum + entry.count, 0);
    this.lastDrop = { target: target.name, items: dropped, total, at: Date.now() };
    this._note(`dropped ${total} item(s) for ${target.name}`);
    return {
      ok: true, bot: this.bot.name, target: target.name, dropped, failures, skipped,
      total, protectedEquipment: true, itemCount: dropped.length
    };
  }

  async message(name, text) {
    const target = this._target(name);
    if (!target.ok) return target;
    const message = textOnly(text);
    if (!message) return { ok: false, code: 'INVALID_MESSAGE', error: 'message must be 1-200 printable characters and must not start with /' };
    const greeted = message.includes(target.name) ? message : `${target.name}: ${message}`;
    const sent = await this.bot.say(greeted);
    if (!sent || sent.ok === false) return { ok: false, bot: this.bot.name, target: target.name, error: (sent && sent.error) || 'chat send failed' };
    this.stats.messages++;
    this.lastMessage = { target: target.name, text: greeted, at: Date.now() };
    this._note(`messaged ${target.name}`);
    return { ok: true, bot: this.bot.name, target: target.name, message: greeted };
  }

  async greet(name) {
    const target = this._target(name);
    if (!target.ok) return target;
    const waved = typeof this.bot.swingArm === 'function' ? await this.bot.swingArm() : { ok: true, unsupported: true };
    const said = await this.message(target.name, `Hello ${target.name}!`);
    return { ok: Boolean(said.ok), bot: this.bot.name, target: target.name, wave: waved, message: said.message || null, error: said.error };
  }

  status() {
    const seen = this.target && this.registry && typeof this.registry.getRow === 'function'
      ? this.registry.getRow(this.target)
      : (this.target && this.registry ? this.registry.get(this.target) : null);
    return {
      bot: this.bot.name,
      mode: this.mode,
      target: this.target,
      active: this.isActive(),
      distance: this.followDistance,
      guardRadius: this.guardRadius,
      visible: Boolean(this.target && this._entity(this.target)),
      targetOnline: Boolean(seen && seen.online !== undefined ? seen.online : seen && Date.now() - seen.lastSeen <= 15000),
      presence: seen ? seen.presence || null : null,
      positionFresh: seen ? Boolean(seen.positionFresh) : false,
      dimension: seen ? seen.dimension || null : null,
      targetPosition: seen && seen.position ? { ...seen.position } : null,
      offlineSince: this.offlineSince,
      watching: Boolean(this.observing),
      lastAction: this.lastAction,
      lastActionAt: this.lastActionAt,
      lastMoveAt: this.lastMoveAt || null,
      lastMoveResult: this.lastMoveResult,
      followLeadMs: this.followLead,
      followCatchUp: this.followCatchUp,
      targetVelocityAgeMs: this.lastTargetAt ? Math.max(0, Date.now() - this.lastTargetAt) : null,
      lastError: this.lastError,
      lastDrop: this.lastDrop,
      lastMessage: this.lastMessage,
      boat: this.boat ? this.boat.status() : null,
      stats: { ...this.stats }
    };
  }
}

module.exports = { PlayerController, LOOT_PATTERN, PROTECTED, textOnly };
