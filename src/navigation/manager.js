'use strict';

const { config } = require('../config');
const { distance } = require('../util/vec');
const { MotionArbiter, movePriority } = require('./arbiter');
const { NavigationTelemetry } = require('./telemetry');
const { StuckDetector } = require('./stuck');
const { recoveryGoal, describeRecovery } = require('./recovery');
const { goalPosition, finitePosition, floorPosition, nearestStandable, standableAt, standableCandidates } = require('./standability');
const { routeMode, routeModeNames } = require('./policy');
const { dimensionProfile } = require('./dimension');
const { FleetCongestion } = require('./congestion');

const sleep = (ms) => new Promise((resolve) => {
  // Do not unref this timer: an awaited recovery/validation delay must keep
  // the process (and the test runner) alive until it resolves.
  setTimeout(resolve, Math.max(0, ms));
});

function hasBlockReader(reader) {
  if (!reader) return false;
  // RealBot is a facade over a live Mineflayer bot. Before spawn (or in a
  // connection unit test) there is no bot.world; validation must be reported
  // as skipped rather than interpreting every read as an unloaded chunk.
  if (reader.bot !== undefined && (!reader.bot || !reader.bot.world)) return false;
  if (typeof reader.blockAt === 'function') return true;
  // BotAdapter defines getBlock as a throwing stub. Only an override with a
  // real body counts; otherwise destination validation must honestly report
  // that it was skipped.
  return typeof reader.getBlock === 'function' && reader.getBlock.constructor && reader.getBlock !== require('../bot/adapter').BotAdapter.prototype.getBlock;
}

/**
 * Central navigation state machine.
 *
 * Validation -> arbitration -> execution attempts -> stuck/recovery ->
 * verification -> telemetry. The actual pathfinder call is injected by the
 * adapter, so MockBot and RealBot share the same policy and observable state.
 */
class NavigationManager {
  constructor({
    bot = null,
    reader = null,
    now = Date.now,
    logger = null,
    arbiter = null,
    telemetry = null,
    stuck = null,
    fleet = null,
    settings = null,
    onMotion = null,
    onRecovery = null
  } = {}) {
    const nav = config.navigation || {};
    this.bot = bot;
    this.reader = reader;
    this.now = now;
    this.logger = logger;
    this.settings = {
      strict: nav.strictDestinations !== false,
      maxDrop: nav.maxDrop === undefined ? 3 : nav.maxDrop,
      allowWater: nav.allowWater !== false,
      maxAttempts: nav.maxAttempts === undefined ? 1 : nav.maxAttempts,
      operatorAttempts: nav.operatorAttempts === undefined ? 3 : nav.operatorAttempts,
      recoveryDelayMs: nav.recoveryDelayMs === undefined ? 250 : nav.recoveryDelayMs,
      stuckWindowMs: nav.stuckWindowMs === undefined ? 2500 : nav.stuckWindowMs,
      waitForWorldMs: nav.waitForWorldMs === undefined ? 750 : nav.waitForWorldMs,
      defaultTimeoutMs: nav.defaultTimeoutMs === undefined ? 20000 : nav.defaultTimeoutMs,
      openDoors: nav.openDoors === true,
      mode: settings && settings.mode ? settings.mode : (nav.routeMode || 'balanced'),
      ...(settings || {})
    };
    this.arbiter = arbiter || new MotionArbiter({ now });
    this.telemetry = telemetry || new NavigationTelemetry({ now, bot: bot && bot.name });
    this.stuck = stuck || new StuckDetector({ now, windowMs: this.settings.stuckWindowMs });
    this.fleet = fleet || null;
    this.onMotion = onMotion;
    this.onRecovery = onRecovery;
    this.sequence = 0;
    // Bounded failure memory: a route that just failed is not retried from the
    // same stance for ever, and recovery can avoid the cell that failed.
    this.failures = new Map();
    this.failureTtlMs = 45000;
    this.lastRecovery = null;
    this.recoveryCount = 0;
    this.dimension = dimensionProfile(this._readDimension());
  }

  _readDimension() {
    try {
      if (this.bot && this.bot.bot && this.bot.bot.game) return this.bot.bot.game.dimension;
      if (this.bot && this.bot.dimension) return this.bot.dimension;
      return config.navigation && config.navigation.dimension ? config.navigation.dimension : 'overworld';
    } catch (_) { return 'overworld'; }
  }

  _failureKey(position) {
    if (!finitePosition(position)) return null;
    const at = floorPosition(position);
    return `${at.x},${at.y},${at.z}`;
  }

  _sweepFailures() {
    const now = this.now();
    for (const [key, row] of this.failures) if (now - row.at > this.failureTtlMs) this.failures.delete(key);
  }

  _recordFailure(position, result = {}) {
    const key = this._failureKey(position);
    if (!key) return;
    const prior = this.failures.get(key);
    this.failures.set(key, {
      position: floorPosition(position),
      attempts: (prior ? prior.attempts : 0) + 1,
      code: result.code || null,
      reason: result.error || result.reason || null,
      at: this.now()
    });
    // Bounded memory: 64 cells is enough to break a local loop and cannot grow
    // with the number of failed long-distance operator requests.
    while (this.failures.size > 64) this.failures.delete(this.failures.keys().next().value);
  }

  _clearFailure(position) {
    const key = this._failureKey(position);
    if (key) this.failures.delete(key);
  }

  recentFailures() {
    this._sweepFailures();
    return [...this.failures.values()].sort((a, b) => b.at - a.at).slice(0, 8);
  }

  status() {
    return {
      enabled: true,
      owner: this.arbiter.current ? this.arbiter.current.owner : null,
      priority: this.arbiter.current ? this.arbiter.current.priority : null,
      active: Boolean(this.arbiter.current),
      settings: { ...this.settings },
      motion: this.arbiter.snapshot(),
      stuck: this.stuck.snapshot(),
      telemetry: this.telemetry.summary(),
      mode: this.lastMode || routeMode(this.settings.mode).name,
      modes: routeModeNames(),
      dimension: { ...this.dimension },
      recovery: {
        last: this.lastRecovery,
        count: this.recoveryCount,
        failures: this.recentFailures()
      },
      congestion: this.fleet ? (this.fleet.conflictsFor(this.bot && this.bot.name, this.bot && this.bot.position) || []) : []
    };
  }

  cancel(reason = 'cancelled', { token = null, dispatch = true } = {}) {
    const cancelled = this.arbiter.cancel(reason, { token });
    if (cancelled) {
      this.telemetry.event('cancelled', { reason });
      if (dispatch && typeof this.onMotion === 'function') this.onMotion(null, { cancelled: true, reason });
    }
    return cancelled;
  }

  /**
   * Why did this request stop being the movement owner?
   *
   * `isCurrent()` cannot distinguish "another controller took over" from "the
   * server teleported us and our own code cancelled the path". The latter is
   * recoverable: the entity was re-anchored, and the same destination can be
   * retried from the corrected position. Treating it as supersession made a
   * normal Paper `moved wrongly` correction surface as "movement request was
   * superseded" after 19 seconds of real movement.
   */
  _motionLoss(token) {
    const last = this.arbiter.lastCancel;
    if (last && last.token === token) {
      const reason = String(last.reason || 'cancelled');
      const correction = /teleport|correction|re-?anchor|stall|server/i.test(reason);
      // `MotionArbiter.claim()` cancels as "superseded by <owner>". Report the
      // owner itself so the operator sees who took movement, not the sentence.
      const supersededBy = /^superseded by (.+)$/i.exec(reason);
      return {
        reason,
        correction,
        released: last.released === true,
        owner: correction || last.released ? null : (supersededBy ? supersededBy[1] : reason),
        priority: null
      };
    }
    const active = this.arbiter.current;
    if (active) {
      return {
        reason: `movement is owned by ${active.owner} (priority ${active.priority})`,
        correction: false, owner: active.owner, priority: active.priority
      };
    }
    return { reason: 'movement ownership was released', correction: false, owner: null, priority: null };
  }

  /**
   * Re-claim movement after a recoverable loss (a server correction or a
   * client-stall re-anchor). Returns the new token, or null when someone else
   * legitimately owns movement now. This never fights a higher-priority
   * controller: it only re-claims when the arbiter is free.
   */
  _reclaimAfterCorrection({ priority, owner, timeoutMs, goal, generation }) {
    if (this.arbiter.current) return null;
    const claim = this.arbiter.claim({ priority, owner, timeoutMs, goal, generation });
    if (!claim.ok) return null;
    if (typeof this.onMotion === 'function') this.onMotion(claim.motion, { token: claim.token, reclaimed: true });
    this.telemetry.event('reclaimed', { owner, priority, goal, reason: 'server correction' });
    this.recoveryCount++;
    this.lastRecovery = { at: this.now(), attempt: 0, reason: 'server-correction', strategy: 'reclaim', error: null };
    return claim.token;
  }

  validate(pos, options = {}) {
    if (!finitePosition(pos)) {
      return { ok: false, code: 'INVALID_DESTINATION', reason: 'invalid-position', requested: pos || null };
    }
    if (!this.settings.strict || !hasBlockReader(this.reader)) {
      return {
        ok: true, code: null, reason: 'validation-skipped', requested: floorPosition(pos),
        goal: floorPosition(pos), position: floorPosition(pos), skipped: true
      };
    }
    const mode = routeMode(options.mode || this.settings.mode || 'balanced');
    const result = goalPosition(this.reader, pos, {
      range: options.range,
      adjustY: options.adjustY,
      allowUnknown: options.allowUnloaded === true,
      maxDrop: options.maxDrop === undefined ? Math.min(this.settings.maxDrop, mode.maxDrop) : Math.min(Number(options.maxDrop), mode.maxDrop),
      allowWater: options.allowWater === undefined ? (this.settings.allowWater && mode.allowWater) : options.allowWater,
      openDoors: options.openDoors === undefined ? this.settings.openDoors === true : options.openDoors === true,
      maxNearbyRadius: options.maxNearbyRadius,
      maxScanUp: options.maxScanUp,
      maxScanDown: options.maxScanDown
    });
    if (!result.ok) {
      return {
        ...result,
        requested: result.requested || floorPosition(pos),
        code: result.code || (result.unknown ? 'DESTINATION_UNLOADED' : 'NO_STANDABLE_DESTINATION')
      };
    }
    return {
      ...result,
      requested: result.requested || floorPosition(pos),
      goal: result.goal || result.position,
      code: null
    };
  }

  /**
   * Find a loaded stance that moves the bot toward an unloaded destination.
   *
   * Minecraft only reveals chunk data near the bot. A destination in an
   * unloaded chunk is therefore not "no such place": the bot must walk to the
   * loaded frontier, which makes the next chunk load, and repeat. This helper
   * samples points along the straight line toward the target and returns the
   * furthest loaded stance that is genuinely closer. It never invents terrain.
   */
  _stageToward(target, { mode = null } = {}) {
    if (!this.bot || !this.bot.position || !hasBlockReader(this.reader)) return null;
    if (!finitePosition(this.bot.position) || !finitePosition(target)) return null;
    const from = floorPosition(this.bot.position);
    const to = floorPosition(target);
    const dx = to.x - from.x;
    const dz = to.z - from.z;
    const horizontal = Math.hypot(dx, dz);
    if (horizontal < 0.75) return null;
    const settings = routeMode(mode || this.settings.mode || 'balanced');
    const maxDrop = Math.min(this.settings.maxDrop, settings.maxDrop);
    const allowWater = this.settings.allowWater && settings.allowWater;
    // Chunk loading is horizontal. Compare progress on the X/Z plane: a target
    // 200 blocks below the surface has a huge 3D distance that can hide a real
    // horizontal advance.
    const currentHorizontal = horizontal;
    const maxStep = Math.min(24, Math.max(2, Math.ceil(horizontal / 2)));
    const ux = dx / horizontal;
    const uz = dz / horizontal;
    for (let step = maxStep; step >= 1; step--) {
      const raw = {
        x: Math.round(from.x + ux * step),
        // Keep the probe near the bot's feet. A destination deep in a cave is
        // loaded by the horizontal chunk, not by probing its eventual Y.
        y: from.y,
        z: Math.round(from.z + uz * step)
      };
      const candidates = standableCandidates(this.reader, raw, {
        maxNearbyRadius: 2,
        maxDrop,
        allowWater,
        allowHazard: false,
        limit: 8,
        maxDistance: 4
      });
      const valid = candidates
        .filter((candidate) => candidate && candidate.position
          && Math.hypot(candidate.position.x - to.x, candidate.position.z - to.z) < currentHorizontal - 0.5)
        .sort((a, b) => Math.hypot(a.position.x - to.x, a.position.z - to.z)
          - Math.hypot(b.position.x - to.x, b.position.z - to.z));
      if (valid.length) return { position: { ...valid[0].position }, from, target: to };
    }
    return null;
  }

  /**
   * Walk toward an unloaded destination in bounded stages. Each stage is a real
   * loaded stance; reaching it reveals the next chunk area. The original
   * destination is still the only success condition.
   */
  async navigate(pos, options = {}, execute = null) {
    const startedAt = this.now();
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || this.settings.defaultTimeoutMs);
    const range = options.range === undefined ? 1 : Number(options.range);
    const maxStages = Math.max(1, Math.min(128, Number(this.settings.worldStageMax) || 64));
    let stages = 0;
    let last = null;
    while (stages < maxStages) {
      const remaining = startedAt + timeoutMs - this.now();
      if (remaining <= 100) {
        return {
          ...(last || {}), ok: false, timedOut: true, code: last && last.code ? last.code : 'PATH_PLAN_TIMEOUT',
          error: 'world-loading travel exhausted its timeout', target: pos, requested: floorPosition(pos),
          worldStages: stages, staged: stages > 0,
          position: this.bot && this.bot.position ? { ...this.bot.position } : null
        };
      }
      const validation = this.validate(pos, { ...options, range });
      if (validation.ok || validation.code !== 'DESTINATION_UNLOADED') {
        const final = await this._navigateOnce(pos, { ...options, timeoutMs: remaining }, execute);
        if (final.code === 'DESTINATION_UNLOADED' && stages + 1 < maxStages) {
          stages++;
          continue;
        }
        return { ...final, worldStages: stages, staged: stages > 0 };
      }
      const stageGoal = this._stageToward(pos, { mode: options.mode || this.settings.mode });
      if (!stageGoal) break;
      stages++;
      this.telemetry.recordCount('worldStages');
      const stageStart = this.bot && this.bot.position ? { ...this.bot.position } : null;
      const stageResult = await this._navigateOnce(stageGoal.position, {
        ...options,
        range: 0,
        timeoutMs: Math.max(1000, Math.min(remaining, timeoutMs)),
        __worldStage: stages
      }, execute);
      last = stageResult;
      if (!stageResult.ok) {
        return {
          ...stageResult,
          ok: false,
          target: pos,
          requested: floorPosition(pos),
          unloaded: true,
          worldStages: stages,
          staged: true,
          stageGoal: stageGoal.position,
          error: stageResult.error || `could not reach the loaded world frontier at ${stageGoal.position.x},${stageGoal.position.y},${stageGoal.position.z}`,
          code: stageResult.code || 'WORLD_NOT_LOADED'
        };
      }
      if (stageStart && this.bot && this.bot.position
        && Math.hypot(this.bot.position.x - stageStart.x, this.bot.position.y - stageStart.y, this.bot.position.z - stageStart.z) < 0.25) {
        return {
          ...stageResult, ok: false, target: pos, requested: floorPosition(pos),
          unloaded: true, worldStages: stages, staged: true, stageGoal: stageGoal.position,
          code: 'WORLD_NOT_LOADED',
          error: 'loaded-world staging made no progress; the next chunk did not load'
        };
      }
      // Loop: the next validate() sees whatever the server has now loaded.
    }
    // No stage could be found. Let the normal path validate/fail once so the
    // caller receives the existing DESTINATION_UNLOADED evidence.
    const fallback = await this._navigateOnce(pos, { ...options, timeoutMs: Math.max(1000, startedAt + timeoutMs - this.now()) }, execute);
    return {
      ...fallback,
      target: pos,
      requested: floorPosition(pos),
      unloaded: fallback.code === 'DESTINATION_UNLOADED',
      worldStages: stages,
      staged: stages > 0,
      code: fallback.code || (stages ? 'WORLD_NOT_LOADED' : null)
    };
  }

  /**
   * Execute one move against a destination that is already loaded.
   * `execute(goal, context)` must resolve to
   * `{ok, error?, timedOut?, pathRejected?, stuck?, cancelled?, superseded?}`.
   */
  async _navigateOnce(pos, options = {}, execute = null) {
    const startedAt = this.now();
    // Captured before any arbitration or planning so the result can report the
    // real distance travelled, not a prediction that already includes motion.
    const entryPosition = this.bot && this.bot.position ? { ...this.bot.position } : null;
    const priorityName = options.priority || 'task';
    const priority = movePriority(priorityName);
    const owner = options.owner || String(priorityName);
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || this.settings.defaultTimeoutMs);
    const range = options.range === undefined ? 1 : Number(options.range);
    const mode = routeMode(options.mode || this.settings.mode || 'balanced');
    this.lastMode = mode.name;
    const id = this.telemetry.begin({
      from: this.bot && this.bot.position, target: pos, priority, owner, range, mode: mode.name
    });
    const finish = (result) => {
      const live = this.bot && this.bot.position ? { ...this.bot.position } : null;
      const target = finitePosition(pos) ? floorPosition(pos) : null;
      const final = {
        ...result,
        owner,
        priority,
        target: pos ? { ...pos } : null,
        // Honest movement accounting: did the entity actually leave its entry
        // stance, and how much closer to the target is it?
        started: true,
        finalPosition: live,
        distanceBefore: entryPosition && target ? Number(distance(entryPosition, target).toFixed(2)) : null,
        distanceAfter: live && target ? Number(distance(live, target).toFixed(2)) : null,
        progressed: entryPosition && live ? distance(live, entryPosition) > 0.25 : null,
        arrivalTolerance: Math.max(0, Number(range) || 0) + 0.75,
        attempts: result.attempts || 1,
        durationMs: Math.max(0, this.now() - startedAt)
      };
      this.telemetry.finish(id, final);
      return final;
    };
    if (typeof execute !== 'function') return finish({ ok: false, error: 'navigation executor missing', code: 'NO_EXECUTOR' });
    if (this.bot && Number(this.bot.health) <= 0) return finish({ ok: false, error: 'bot is dead; movement refused', code: 'DEAD' });
    if (!finitePosition(pos)) {
      return finish({ ok: false, code: 'INVALID_DESTINATION', error: `invalid movement destination ${JSON.stringify(pos)}` });
    }
    if (!Number.isFinite(range) || range < 0 || range > 64) {
      return finish({
        ok: false, code: 'INVALID_RANGE',
        error: `invalid arrival range ${JSON.stringify(options.range)}; expected 0..64`,
        position: this.bot && this.bot.position ? { ...this.bot.position } : null
      });
    }

    let validation = this.validate(pos, { ...options, range, mode: mode.name });
    if (!validation.ok && validation.code === 'DESTINATION_UNLOADED' && options.waitForWorld !== false) {
      const deadline = this.now() + Math.max(0, Number(this.settings.waitForWorldMs) || 0);
      while (!validation.ok && validation.code === 'DESTINATION_UNLOADED' && this.now() < deadline) {
        await sleep(Math.min(250, Math.max(1, deadline - this.now())));
        if (this.arbiter.current && !this.arbiter.isCurrent(options.__token)) break;
        validation = this.validate(pos, { ...options, range });
      }
    }
    if (!validation.ok) {
      if (/door|gate/i.test(String(validation.reason || ''))) this.telemetry.recordCount('doorBlocked');
      return finish({
        ok: false,
        code: validation.code || 'INVALID_DESTINATION',
        error: validation.code === 'DESTINATION_UNLOADED'
          ? `destination ${floorPosition(pos).x},${floorPosition(pos).y},${floorPosition(pos).z} is in an unloaded chunk`
          : `no standable destination near ${floorPosition(pos).x},${floorPosition(pos).y},${floorPosition(pos).z}: ${validation.reason}`,
        reason: validation.reason,
        requested: validation.requested || floorPosition(pos),
        position: this.bot && this.bot.position ? { ...this.bot.position } : null,
        noPath: validation.code === 'NO_STANDABLE_DESTINATION',
        invalidDestination: validation.code === 'INVALID_DESTINATION'
      });
    }

    const mayRelocate = priority <= movePriority('task');
    let requestedGoal = validation.goal || floorPosition(pos);
    // Claim the single movement owner first. A second equal-priority request
    // used to overwrite this bot's fleet destination before the arbiter
    // rejected it, then delete that destination on the way out: the running
    // route kept moving with no congestion claim, so another bot could select
    // its stance.
    const claim = this.arbiter.claim({
      priority, owner, timeoutMs, goal: requestedGoal,
      generation: options.generation === undefined ? null : options.generation
    });
    if (!claim.ok) {
      return finish({
        ok: false, superseded: true, code: 'MOVEMENT_BUSY',
        error: claim.reason, owner: claim.owner, priority: claim.priority,
        position: this.bot && this.bot.position ? { ...this.bot.position } : null
      });
    }
    let token = claim.token;
    let fleetResult = { position: requestedGoal, conflicts: [], claim: null };
    if (this.fleet && this.bot && this.bot.name) {
      fleetResult = this.fleet.claim(this.bot.name, requestedGoal, {
        kind: owner, priority, mayRelocate, ttlMs: timeoutMs + 1000
      });
      if (fleetResult.relocated) {
        let settled = fleetResult.position;
        if (validation.skipped !== true && hasBlockReader(this.reader)) {
          // The fleet picked an integer cell, so test that cell before looking
          // for a neighbour. nearestStandable() deliberately skips its centre
          // (a target may be a block); calling it directly on a valid relocated
          // stance moved every fleet relocation a second time, and the claimed
          // cell no longer matched the goal the executor received.
          const direct = standableAt(this.reader, settled, {
            maxDrop: this.settings.maxDrop, allowWater: this.settings.allowWater
          });
          if (direct.ok) {
            settled = direct.position;
          } else {
            const relocated = nearestStandable(this.reader, settled, {
              maxNearbyRadius: 3, maxDrop: this.settings.maxDrop, allowWater: this.settings.allowWater
            });
            if (relocated.ok) settled = relocated.position;
          }
        }
        requestedGoal = settled;
        // Teammates read the fleet claim, not the executor's private goal. If
        // standability rejected the relocation and kept the original stance,
        // move the claim back too instead of advertising free space the bot is
        // not using (and leaving its real stance unclaimed).
        if (fleetResult.claim && finitePosition(requestedGoal)) {
          const before = fleetResult.claim.position || {};
          if (Number(before.x) !== requestedGoal.x || Number(before.y) !== requestedGoal.y || Number(before.z) !== requestedGoal.z) {
            fleetResult.claim.position = { ...requestedGoal };
            fleetResult.position = { ...requestedGoal };
          }
          const requested = fleetResult.claim.requested || {};
          fleetResult.relocated = Number(requested.x) !== requestedGoal.x
            || Number(requested.y) !== requestedGoal.y
            || Number(requested.z) !== requestedGoal.z;
        }
      }
      // Keep the arbiter snapshot honest: the destination shown on the
      // dashboard is the one actually handed to the executor after relocation.
      if (claim.motion) claim.motion.goal = { ...requestedGoal };
    }
    if (typeof this.onMotion === 'function') this.onMotion(claim.motion, { token });
    this.telemetry.event('begin', { id, goal: requestedGoal, owner, priority, range, relocated: Boolean(fleetResult.relocated) });
    const startPosition = this.bot && this.bot.position ? { ...this.bot.position } : null;
    const maxAttempts = Math.max(1, Math.min(5, Number(options.attempts)
      || (priority >= movePriority('operator')
        ? this.settings.operatorAttempts
        : options.replan === true ? Math.max(2, Number(this.settings.maxAttempts) || 2) : this.settings.maxAttempts)
      || 1));
    let last = null;
    let recovered = false;
    let attempts = 0;
    // The pathfinder can report success while the entity stops a block or two
    // short of the requested stance. A one-attempt task used to surface that
    // as ARRIVAL_UNVERIFIED and abandon the move (notably the walk to home
    // storage). Give that specific outcome one more attempt from where the bot
    // actually is; every other failure keeps its configured retry budget.
    let attemptLimit = maxAttempts;
    try {
      for (let attempt = 0; attempt < attemptLimit; attempt++) {
        if (!this.arbiter.isCurrent(token)) {
          const loss = this._motionLoss(token);
          if (loss.correction && attempt === 0) {
            const reclaimed = this._reclaimAfterCorrection({
              priority, owner, goal: requestedGoal, timeoutMs, generation: options.generation
            });
            if (reclaimed) {
              token = reclaimed;
              recovered = true;
              // A correction is not a route failure: give the same destination
              // at least one attempt from the server-corrected position.
              attemptLimit = Math.max(attemptLimit, attempt + 2);
              continue;
            }
          }
          return finish({
            ok: false, superseded: true, cancelled: true,
            code: loss.correction ? 'SERVER_CORRECTION' : 'MOVEMENT_SUPERSEDED',
            supersededBy: loss.owner || null,
            error: loss.correction
              ? `movement was cancelled by the server (${loss.reason})`
              : 'movement request was superseded',
            attempts,
            position: this.bot && this.bot.position ? { ...this.bot.position } : null
          });
        }
        const remaining = startedAt + timeoutMs - this.now();
        if (remaining <= 100) {
          last = { ok: false, timedOut: true, error: 'path timeout' };
          break;
        }
        const recovery = attempt === 0 ? null : recoveryGoal({
          attempt: attempt - 1,
          reader: this.reader,
          target: requestedGoal,
          start: startPosition,
          range,
          maxDrop: Math.min(this.settings.maxDrop, mode.maxDrop),
          allowWater: this.settings.allowWater && mode.allowWater,
          avoid: this.recentFailures().map((row) => row.position)
        });
        if (recovery && recovery.action === 'abort') {
          last = { ok: false, error: recovery.reason || 'recovery exhausted', recovery: true };
          break;
        }
        const goal = recovery && recovery.position ? recovery.position : requestedGoal;
        attempts++;
        this.stuck.reset(this.bot && this.bot.position);
        const attemptTimeout = Math.max(250, Math.min(remaining, Math.max(1500, Math.ceil(timeoutMs / maxAttempts))));
        let result;
        try {
          result = await execute(goal, {
            attempt, timeoutMs: attemptTimeout, token, motion: claim.motion,
            goal, requested: pos, range, priority, priorityName, owner,
            generation: options.generation,
            mode: mode.name, openDoors: this.settings.openDoors === true || options.openDoors === true,
            validateGoal: (candidate) => this.validate(candidate, { ...options, range, mode: mode.name })
          });
        } catch (err) {
          result = { ok: false, error: err && err.message ? err.message : String(err) };
        }
        if (!this.arbiter.isCurrent(token)) {
          const loss = this._motionLoss(token);
          if (loss.correction && attempt + 1 < attemptLimit) {
            const reclaimed = this._reclaimAfterCorrection({
              priority, owner, goal: requestedGoal, timeoutMs, generation: options.generation
            });
            if (reclaimed) {
              token = reclaimed;
              recovered = true;
              attempts++;
              continue;
            }
          }
          return finish({
            ok: false, superseded: true, cancelled: true,
            code: loss.correction ? 'SERVER_CORRECTION' : 'MOVEMENT_SUPERSEDED',
            supersededBy: loss.owner || null,
            error: loss.correction
              ? `movement was cancelled by the server (${loss.reason})`
              : 'movement request was superseded',
            attempts, recovered,
            position: this.bot && this.bot.position ? { ...this.bot.position } : null
          });
        }
        if (result && result.ok !== false) {
          const live = this.bot && this.bot.position ? { ...this.bot.position } : null;
          // The executor may legitimately resolve an exact request to a real
          // standable stance (in the air, on a block target) and reports that
          // `goal`. Judge arrival against the stance it actually reached, not
          // the raw coordinate it was asked to stand inside.
          const executedGoal = result.goal && finitePosition(result.goal) ? result.goal : goal;
          const arrived = this._arrived(live, pos, range, { ...validation, goal: executedGoal });
          const verified = validation.skipped ? null : arrived;
          // A live pathfinder can report goal_reached while the entity is still
          // several blocks away (a stale server correction, a closed door or a
          // goal node that was not standable). Treat a gross miss as a failed
          // attempt even when the caller did not request strict verification;
          // ordinary one-block corrections stay successful.
          const shortBy = Number(result.shortBy);
          const grossShort = Number.isFinite(shortBy) && shortBy > Math.max(3, range + 3) && !arrived;
          const final = {
            ok: true,
            arrived,
            verified,
            arrivalUnverified: (verificationRequired(options) || grossShort) && arrived === false,
            recovered,
            attempts,
            goal: executedGoal,
            position: live,
            relocated: Boolean(fleetResult.relocated),
            conflicts: fleetResult.conflicts,
            route: result.route || null,
            steps: result.steps,
            resumed: result.resumed,
            descended: result.descended,
            already: result.already,
            searchRadius: result.searchRadius === undefined ? null : Number(result.searchRadius),
            shortBy: Number.isFinite(shortBy) ? shortBy : null,
            timings: result.timings || null,
            code: result.code || null
          };
          if ((verificationRequired(options) || grossShort) && !arrived) {
            last = {
              ...final,
              ok: false,
              code: 'ARRIVAL_UNVERIFIED',
              error: grossShort
                ? `pathfinder reported success ${shortBy.toFixed(1)} blocks short of the destination`
                : `pathfinder reported success but the bot is not within ${range} blocks of the destination`
            };
            this.telemetry.recordCount('arrivalUnverified');
            if (attemptLimit === maxAttempts && maxAttempts < 2) attemptLimit = 2;
            if (attempt + 1 >= attemptLimit) break;
          } else {
            this._clearFailure(goal);
            if (executedGoal) this._clearFailure(executedGoal);
            if (requestedGoal) this._clearFailure(requestedGoal);
            if (recovered) this.telemetry.event('recovered', { attempts, goal: executedGoal, mode: mode.name });
            return finish({ ...final, recovered, mode: mode.name });
          }
        } else {
          last = result || { ok: false, error: 'movement failed' };
          if (!last.cancelled && !last.superseded) {
            // A no-path answer implicates the destination; a timeout or a short
            // arrival implicates where the bot actually got stuck. Remembering
            // the destination for both made recovery avoid the goal it was
            // supposed to reach.
            const failedAt = last.noPath ? goal : (last.position || (this.bot && this.bot.position) || goal);
            this._recordFailure(failedAt, last);
          }
          if (last.cancelled || last.superseded) break;
          // A deterministic no-path answer does not improve by planning the
          // same map again. The old operator ladder spent all three attempts
          // (and several seconds) on exactly the same search; fail now with the
          // pathfinder's reason and the measured planning time instead.
          if (last.noPath || last.code === 'PATH_NOT_FOUND' || last.code === 'NO_STANDABLE_GOAL') {
            // A coordinate with no standable stance is not a blocked route: no
            // amount of replanning can make it legal. Report it as its own code
            // with a message an operator can act on (pick another stance),
            // and do not burn the retry ladder proving it twice.
            const notStance = last.code === 'NO_STANDABLE_GOAL';
            last = {
              ...last,
              code: notStance ? 'NO_STANDABLE_GOAL' : (last.code || 'PATH_NOT_FOUND'),
              error: notStance
                ? `no standable stance at ${(requestedGoal && `${requestedGoal.x},${requestedGoal.y},${requestedGoal.z}`) || 'the destination'}: the target is inside terrain or foliage`
                : (last.error || 'pathfinder found no route to the destination')
            };
            break;
          }
        }
        if (attempt + 1 >= attemptLimit) break;
        const reason = last.stuck ? 'stuck' : last.timedOut ? 'timeout' : last.noPath ? 'no-path' : 'path-failed';
        this.recoveryCount++;
        this.lastRecovery = { at: this.now(), attempt, reason, strategy: recovery ? recovery.action : null, error: last.error || null };
        this.telemetry.event('replanned', { id, attempt, reason, strategy: recovery ? recovery.action : null, error: last.error || null });
        recovered = true;
        if (typeof this.onRecovery === 'function') {
          try { await this.onRecovery({ attempt, reason, result: last, goal: requestedGoal, recovery: describeRecovery(recovery) }); }
          catch (_) { /* recovery is best effort; the next attempt is still bounded */ }
        }
        if (this.settings.recoveryDelayMs > 0) await sleep(this.settings.recoveryDelayMs);
      }
    } finally {
      if (this.arbiter.isCurrent(token)) this.arbiter.release(token);
      if (this.fleet && fleetResult.claim) this.fleet.release(this.bot.name, fleetResult.claim);
      if (typeof this.onMotion === 'function') this.onMotion(null, { token });
    }
    return finish({
      ...(last || {}),
      ok: false,
      recovered,
      attempts,
      owner,
      priority,
      code: (last && last.code) || null,
      mode: mode.name,
      timings: (last && last.timings) || null,
      position: this.bot && this.bot.position ? { ...this.bot.position } : null,
      goal: requestedGoal
    });
  }

  _arrived(live, requested, range, validation) {
    if (!finitePosition(live)) return false;
    // Validation may have lifted the Y (block coordinate -> feet coordinate)
    // or found the nearest standable stance. Judge against that resolved goal;
    // comparing a feet position to the original ground-block Y would reject a
    // perfectly valid arrival by one block.
    const anchor = validation.goal || validation.position || requested;
    const tolerance = Math.max(0, Number(range) || 0) + 0.75;
    return distance(live, anchor) <= tolerance;
  }
}

function verificationRequired(options) {
  // MockBot always verifies; live pathfinder success is accepted unless the
  // caller explicitly opts into strict arrival because the server can correct
  // the final position for a tick after the goal event.
  return options.verifyArrival === true;
}

module.exports = { NavigationManager, hasBlockReader, verificationRequired, FleetCongestion };
