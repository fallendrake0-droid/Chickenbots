'use strict';

const { config } = require('../config');
const { distance } = require('../util/vec');
const { findBlocks } = require('../actions/common');

const CONTAINER_BLOCKS = Object.freeze(['chest', 'trapped_chest', 'barrel', 'shulker_box']);
const VILLAGER_TYPES = new Set(['villager', 'wandering_trader']);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

/**
 * Failures that say "not now", not "not possible": emergency recovery, a client
 * stall that paused movement, a walk that was interrupted, a dead socket. These
 * retry on a short backoff instead of the full 65 s interval.
 */
const TRANSIENT_CODES = new Set(['BOT_RECOVERING', 'BOT_NOT_READY', 'TRADE_UNREACHABLE', 'MOVE_PAUSED']);

/** How many times this offer can still be used; Infinity for a maxed-but-open offer. */
function tradeUsesLeft(trade) {
  if (!trade) return 0;
  const maxUses = Number(trade.maxUses) || 0;
  const uses = Number(trade.uses) || 0;
  // Some protocol versions and ViaVersion translations never set `disabled`,
  // so an offer with uses === maxUses arrives looking usable. It is not: the
  // server rejects it, and 0 || maxTradesPerCycle used to turn that into a
  // full 16-trade burst against a locked offer.
  if (maxUses > 0) return Math.max(0, maxUses - uses);
  return Infinity;
}

function isTradeUsable(trade) {
  if (!trade || trade.disabled) return false;
  return tradeUsesLeft(trade) > 0;
}

/** A movement failure caused by a stall/resync pause rather than the world. */
function isTransientMove(move) {
  if (!move) return false;
  if (move.stalled === true) return true;
  if (move.code && TRANSIENT_CODES.has(move.code)) return true;
  const text = String(move.error || '');
  return /stall|resync|paused movement|movement paused|superseded|not ready|tick loop/i.test(text);
}

/**
 * Auto trading loop.
 *
 * One pass is:
 *   1. bank anything left over from a previous pass (idempotent),
 *   2. ask the server for string by typing the configured command (`/strings`),
 *   3. wait until the items are really in the inventory,
 *   4. sell them to the nearest villager whose trade table buys string for
 *      emeralds (a fisherman),
 *   5. deposit the emeralds in the nearest chest,
 *   6. wait `intervalMs` (65 s by default) and start again.
 *
 * Nothing is counted until the world agrees: the string must have arrived, the
 * emerald count must have risen, and the deposit must have left the inventory.
 * A failed pass is not a wedge — it schedules the same 65 s wait and reports
 * the reason.
 *
 * The controller is deliberately adapter-agnostic: `openVillager()` returns a
 * normalised trade window on both RealBot (mineflayer) and MockBot.
 */
class AutoTrader {
  constructor({
    bot,
    inventory = null,
    memory = null,
    logger = null,
    now = () => Date.now(),
    sleep = defaultSleep,
    recovery = null,
    settings = {}
  } = {}) {
    if (!bot) throw new Error('AutoTrader requires a bot');
    const cfg = { ...(config.trading || {}), ...(settings || {}) };
    this.bot = bot;
    this.inventory = inventory;
    this.memory = memory;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.sleep = typeof sleep === 'function' ? sleep : defaultSleep;
    this.command = String(cfg.command || '/strings');
    this.stringItem = String(cfg.stringItem || 'string');
    this.currencyItem = String(cfg.currencyItem || 'emerald');
    this.intervalMs = Math.max(1000, Number(cfg.intervalMs) || 65000);
    // A pass that failed for a transient reason (the bot was recovering, a
    // client stall paused movement, the walk was interrupted) must not sit out
    // the full interval: retry soon instead of waiting 65 s for a 1.5 s pause.
    this.retryMs = Math.max(2000, Math.min(this.intervalMs, Number(cfg.retryMs) || 10000));
    this.recovery = recovery;
    this.stringWaitMs = Math.max(250, Number(cfg.stringWaitMs) || 6000);
    this.stringPollMs = Math.max(50, Number(cfg.stringPollMs) || 250);
    this.villagerRadius = Math.max(2, Number(cfg.villagerRadius) || 32);
    // Wider than the trade radius: used only to explain a failure ("nearest
    // villager is 41 blocks away") instead of claiming there is no villager.
    this.searchRadius = Math.max(this.villagerRadius, Number(cfg.searchRadius) || 64);
    this.chestRadius = Math.max(2, Number(cfg.chestRadius) || 16);
    this.approachRange = Math.max(1, Number(cfg.approachRange) || 3);
    this.maxTradesPerCycle = Math.max(1, Number(cfg.maxTradesPerCycle) || 16);
    // One fisherman price is often larger than one `/strings` grant, so a pass
    // may repeat the command a bounded number of times to afford a trade.
    this.maxStringCommandsPerCycle = Math.max(1, Number(cfg.maxStringCommandsPerCycle) || 4);

    this.enabled = Boolean(cfg.enabled);
    this.running = false;
    this.stopRequested = false;
    this.state = this.enabled ? 'idle' : 'disabled';
    this.nextRunAt = null;
    this.lastCycle = null;
    this.lastError = null;
    this.lastCode = null;
    this.stats = {
      cycles: 0,
      completed: 0,
      failed: 0,
      stringsRequested: 0,
      stringsReceived: 0,
      trades: 0,
      emeraldsEarned: 0,
      emeraldsDeposited: 0,
      // Emeralds that were banked at the start of a pass rather than earned in
      // it. Kept separate so `emeraldsDeposited` never inflates the trade yield.
      backlogDeposited: 0
    };
    // Emeralds earned by earlier passes that have not reached a chest yet.
    // Only this amount is ever banked; a stack the operator handed the bot is
    // not trading income and must not be reported as such.
    this.pendingBank = 0;
    // Consecutive passes that failed to receive the string grant.
    this.stringFailStreak = 0;
    // Cap for the /strings back-off: a public server should not see the
    // command every 65s forever.
    this.stringBackoffMaxMs = Math.max(this.intervalMs, Number(cfg.stringBackoffMaxMs) || 15 * 60 * 1000);
    this._startedAt = this.now();
    // Set by the action layer so the cached dashboard status is refreshed the
    // moment trading changes, instead of waiting for the round-robin cursor.
    this.onChange = null;
  }

  setEnabled(on, { reason = 'operator' } = {}) {
    const enabled = Boolean(on);
    if (enabled === this.enabled) return { ok: true, enabled: this.enabled, unchanged: true, state: this.state };
    this.enabled = enabled;
    this.lastError = null;
    this.lastCode = null;
    if (enabled) {
      // Arm immediately: the operator just asked for a pass.
      this.stopRequested = false;
      this.nextRunAt = this.now();
      this.state = 'idle';
      this.logger && this.logger.info(`[${this.bot.name}] auto trading enabled (${reason}); first pass now, then every ${(this.intervalMs / 1000).toFixed(0)}s`);
    } else {
      this.stopRequested = true;
      this.nextRunAt = null;
      this.state = 'disabled';
      this.logger && this.logger.info(`[${this.bot.name}] auto trading disabled (${reason})`);
    }
    this._changed();
    return { ok: true, enabled: this.enabled, state: this.state, nextRunAt: this.nextRunAt };
  }

  enable(options = {}) { return this.setEnabled(true, options); }

  disable(options = {}) { return this.setEnabled(false, options); }

  /**
   * Operator stop: cancel the pass in flight on its next checkpoint.
   *
   * An idle stop cancels nothing. Reporting it as an error left the dashboard
   * showing "lastError: operator" for a bot that was never running.
   */
  stop(reason = 'operator') {
    if (!this.running) {
      this._changed();
      return { ok: true, stopped: false, reason: 'not running', state: this.state };
    }
    this.stopRequested = true;
    this.lastError = reason;
    this._changed();
    return { ok: true, stopped: true, state: this.state };
  }

  _changed() {
    if (typeof this.onChange === 'function') {
      try { this.onChange(); } catch (_) { /* status cache is advisory */ }
    }
  }

  strings() { return Number(this.bot.countItem ? this.bot.countItem(this.stringItem) : 0) || 0; }

  emeralds() { return Number(this.bot.countItem ? this.bot.countItem(this.currencyItem) : 0) || 0; }

  isDue() {
    if (!this.enabled) return false;
    if (this.running) return false;
    if (this.nextRunAt === null || this.nextRunAt === undefined) return true;
    return this.now() >= this.nextRunAt;
  }

  status() {
    const now = this.now();
    return {
      bot: this.bot.name,
      enabled: this.enabled,
      state: this.state,
      running: this.running,
      intervalMs: this.intervalMs,
      command: this.command,
      stringItem: this.stringItem,
      currencyItem: this.currencyItem,
      strings: this.strings(),
      emeralds: this.emeralds(),
      villagerRadius: this.villagerRadius,
      chestRadius: this.chestRadius,
      searchRadius: this.searchRadius,
      retryMs: this.retryMs,
      recovery: (this.recovery && this.recovery.state) || null,
      scan: this.lastScan || null,
      nextRunAt: this.nextRunAt,
      waitMs: this.nextRunAt ? Math.max(0, this.nextRunAt - now) : 0,
      lastCycle: this.lastCycle,
      lastError: this.lastError,
      lastCode: this.lastCode,
      stats: { ...this.stats }
    };
  }

  /**
   * Run one pass. Returns immediately when the bot is disabled, busy, or still
   * inside its 65 s wait; those are not failures.
   */
  async runCycle({ force = false } = {}) {
    if (!this.enabled && !force) return { ok: true, skipped: 'disabled' };
    if (this.running) return { ok: false, skipped: 'busy', code: 'TRADE_BUSY', error: 'a trade pass is already running' };
    if (!force && !this.isDue()) {
      return { ok: true, skipped: 'cooldown', nextRunAt: this.nextRunAt, waitMs: Math.max(0, (this.nextRunAt || 0) - this.now()) };
    }
    this.running = true;
    this.stopRequested = false;
    const startedAt = this.now();
    const cycle = {
      at: startedAt, force: Boolean(force), ok: false, code: null, error: null,
      steps: [], stringsRequested: 0, stringsReceived: 0, stringsCommands: 0, trades: 0,
      emeraldsEarned: 0, emeraldsDeposited: 0, backlogDeposited: 0,
      villager: null, chest: null
    };
    this.stats.cycles++;
    try {
      if (this.bot.ready === false || this.bot.health <= 0) {
        return this._finishCycle(cycle, {
          ok: false, code: 'BOT_NOT_READY',
          error: this.bot.ready === false ? 'bot is not ready' : 'bot is dead'
        });
      }
      // Emergency survival owns the bot while it is recovering: a path to the
      // villager would be refused or, worse, would fight the retreat. Defer the
      // pass and try again shortly instead of reporting a trading failure.
      const recoveryState = this.recovery && this.recovery.state;
      if (recoveryState && recoveryState !== 'ACTIVE') {
        return this._finishCycle(cycle, {
          ok: false, code: 'BOT_RECOVERING',
          error: `emergency recovery is ${recoveryState}; trading waits for it to finish`
        });
      }
      // 1. Anything left from an earlier pass is banked first; a crash between
      //    trading and depositing must not strand emeralds in the inventory.
      if (this.pendingBank > 0 && this.emeralds() > 0) {
        const banked = await this._deposit(cycle, { backlog: true });
        if (!banked.ok) this._step(cycle, 'deposit-pending', banked.code || 'DEPOSIT_FAILED');
      }
      if (this.stopRequested) return this._finishCycle(cycle, { ok: false, code: 'TRADE_STOPPED', error: 'trade pass stopped' });
      // 2. Look before asking. Typing the command with nothing to trade with
      //    only piles up string, and the scan is what makes a failure honest:
      //    "no villager", "no entities at all" and "nearest villager is 41
      //    blocks away" are three different problems.
      const scan = this.scan(this.villagerRadius);
      this.lastScan = {
        at: this.now(),
        radius: scan.radius,
        entities: scan.entities,
        villagers: scan.villagers.length,
        nearest: scan.nearest ? { id: scan.nearest.id, distance: Math.round(scan.nearest.distance) } : null
      };
      this._step(cycle, 'villagers', scan.villagers.length);
      if (!scan.villagers.length) {
        const reason = this._diagnose(cycle);
        if (reason) return this._finishCycle(cycle, reason);
      }
      // 3. Ask for string unless a previous command already paid out.
      let strings = this.strings();
      if (strings < 1) {
        const asked = await this._requestStrings(cycle);
        if (!asked.ok) return this._finishCycle(cycle, asked);
        strings = this.strings();
        if (strings < 1) {
          return this._finishCycle(cycle, {
            ok: false, code: 'STRINGS_NOT_DELIVERED',
            error: `${this.command} did not deliver ${this.stringItem} within ${this.stringWaitMs}ms`
          });
        }
      }
      if (this.stopRequested) return this._finishCycle(cycle, { ok: false, code: 'TRADE_STOPPED', error: 'trade pass stopped' });
      // 4. Sell to a nearby fisherman.
      const traded = await this._trade(cycle);
      if (!traded.ok) return this._finishCycle(cycle, traded);
      // 5. Bank the emeralds.
      const banked = await this._deposit(cycle);
      if (!banked.ok) {
        return this._finishCycle(cycle, {
          ok: true, partial: true, code: banked.code || 'DEPOSIT_FAILED',
          error: banked.error || 'emeralds could not be deposited'
        });
      }
      return this._finishCycle(cycle, { ok: true, code: 'TRADED' });
    } catch (err) {
      return this._finishCycle(cycle, { ok: false, code: 'TRADE_ERROR', error: err && err.message ? err.message : String(err) });
    }
  }

  _step(cycle, name, detail = null) {
    cycle.steps.push({ at: this.now(), name, detail });
  }

  _finishCycle(cycle, outcome) {
    const finishedAt = this.now();
    const transient = TRANSIENT_CODES.has(outcome.code);
    const result = {
      ...outcome,
      retry: transient || undefined,
      bot: this.bot.name,
      at: cycle.at,
      durationMs: Math.max(0, finishedAt - cycle.at),
      steps: cycle.steps,
      stringsRequested: cycle.stringsRequested,
      stringsReceived: cycle.stringsReceived,
      trades: cycle.trades,
      emeraldsEarned: cycle.emeraldsEarned,
      emeraldsDeposited: cycle.emeraldsDeposited,
      backlogDeposited: cycle.backlogDeposited,
      villager: cycle.villager,
      chest: cycle.chest,
      nextRunAt: this.enabled ? finishedAt + (transient ? this.retryMs : this.intervalMs) : null
    };
    this.running = false;
    this.stopRequested = false;
    this.nextRunAt = result.nextRunAt;
    this.lastCycle = {
      at: result.at, finishedAt, ok: result.ok === true, partial: Boolean(result.partial),
      code: result.code || null, error: result.error || null,
      stringsReceived: result.stringsReceived, trades: result.trades,
      emeraldsEarned: result.emeraldsEarned, emeraldsDeposited: result.emeraldsDeposited,
      backlogDeposited: result.backlogDeposited,
      durationMs: result.durationMs, villager: result.villager, chest: result.chest,
      retry: Boolean(result.retry)
    };
    // Back off the string command after repeated "nothing arrived" passes:
    // 65s, 130s, 260s ... capped at 15 minutes. Any other outcome resets it.
    if (result.code === 'STRINGS_NOT_DELIVERED') {
      this.stringFailStreak += 1;
      if (this.enabled) {
        const wait = Math.min(this.stringBackoffMaxMs, this.intervalMs * (2 ** (this.stringFailStreak - 1)));
        result.waitMs = wait;
        result.nextRunAt = finishedAt + wait;
        this.nextRunAt = result.nextRunAt;
        result.backoff = { streak: this.stringFailStreak, waitMs: wait };
      }
    } else {
      this.stringFailStreak = 0;
    }
    if (result.ok === true) {
      this.stats.completed++;
      this.stats.stringsReceived += result.stringsReceived;
      this.stats.trades += result.trades;
      this.stats.emeraldsEarned += result.emeraldsEarned;
      this.stats.emeraldsDeposited += result.emeraldsDeposited;
      this.lastCode = result.code;
      this.lastError = result.partial ? (result.error || 'partial pass') : null;
      this.state = this.enabled ? 'cooldown' : 'disabled';
      this._remember(result);
    } else {
      this.stats.failed++;
      this.lastCode = result.code || 'TRADE_FAILED';
      this.lastError = result.error || 'trade pass failed';
      this.state = this.enabled ? 'cooldown' : 'disabled';
      if (result.code !== 'TRADE_STOPPED' && this.logger) {
        this.logger.warn(`[${this.bot.name}] auto trading pass failed: ${this.lastCode} — ${this.lastError}`);
      }
    }
    this._changed();
    if (this.enabled && this.logger && result.ok === true) {
      const waitMs = transient ? this.retryMs : this.intervalMs;
      this.logger.info(`[${this.bot.name}] auto trading: ${result.trades} trade(s), ${result.emeraldsEarned} ${this.currencyItem} earned, ${result.emeraldsDeposited} banked; next pass in ${(waitMs / 1000).toFixed(0)}s`);
    }
    return result;
  }

  /** Record the last successful pass as a shared observation (best effort). */
  _remember(result) {
    if (!this.memory || typeof this.memory.observe !== 'function') return;
    if (!result.chest || !result.emeraldsDeposited) return;
    try {
      this.memory.observe({
        type: 'STORAGE',
        resource: this.currencyItem,
        reportedBy: this.bot.name,
        position: result.chest,
        confidence: 1,
        status: 'TRADE_BANK',
        data: { emeralds: result.emeraldsDeposited, at: result.tradedAt || this.now() }
      });
    } catch (_) { /* memory is advisory */ }
  }

  async _requestStrings(cycle) {
    if ((cycle.stringsCommands || 0) >= this.maxStringCommandsPerCycle) {
      return {
        ok: false, code: 'STRINGS_NOT_DELIVERED', received: 0,
        error: `${this.command} already ran ${this.maxStringCommandsPerCycle}x this pass without enough ${this.stringItem}`
      };
    }
    cycle.stringsCommands = (cycle.stringsCommands || 0) + 1;
    const before = this.strings();
    this.state = 'requesting-strings';
    this._step(cycle, 'command', this.command);
    cycle.stringsRequested += 1;
    this.stats.stringsRequested++;
    let sent = { ok: true };
    try {
      sent = await this.bot.chat(this.command);
    } catch (err) {
      return { ok: false, code: 'COMMAND_FAILED', error: err && err.message ? err.message : String(err) };
    }
    if (sent && sent.ok === false) {
      return { ok: false, code: 'COMMAND_FAILED', error: sent.error || `${this.command} was rejected` };
    }
    this.state = 'waiting-for-strings';
    const deadline = this.now() + this.stringWaitMs;
    // The command's items arrive on a later server tick. Poll the inventory
    // rather than trusting the command response.
    while (this.now() < deadline) {
      if (this.stopRequested) break;
      if (this.strings() > before) break;
      await this.sleep(this.stringPollMs);
    }
    const received = Math.max(0, this.strings() - before);
    cycle.stringsReceived += received;
    this._step(cycle, 'strings', received);
    return { ok: true, received };
  }

  /**
   * Every entity the client currently tracks within `radius`, with distance.
   *
   * This is the only place the trader looks at the world, so a failed pass can
   * say what the bot actually saw instead of guessing. `villager` is true for
   * both `villager` and `wandering_trader`, with or without the
   * `minecraft:` namespace, whichever field (`name`, `type`, `kind`) carries it.
   */
  scan(radius = this.searchRadius) {
    const limit = Math.max(2, Number(radius) || this.searchRadius);
    let list = [];
    try {
      list = typeof this.bot.entitiesNear === 'function' ? this.bot.entitiesNear(limit) : [];
    } catch (_) {
      list = [];
    }
    if (!Array.isArray(list)) list = [];
    const origin = this.bot.position || { x: 0, y: 0, z: 0 };
    const seen = new Set();
    const entities = [];
    for (const entity of list) {
      if (!entity || !entity.position) continue;
      const key = entity.id === undefined
        ? `${entity.position.x},${entity.position.y},${entity.position.z}`
        : `id:${entity.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entities.push({
        ...entity,
        distance: distance(origin, entity.position),
        villager: this._isVillager(entity)
      });
    }
    entities.sort((a, b) => a.distance - b.distance);
    const villagers = entities.filter((entity) => entity.villager);
    const types = {};
    for (const entity of entities) {
      const name = String(entity.name || entity.type || 'unknown');
      types[name] = (types[name] || 0) + 1;
    }
    return {
      radius: limit,
      entities: entities.length,
      villagers,
      nearest: villagers[0] || null,
      types
    };
  }

  _isVillager(entity) {
    const normalize = (value) => String(value || '').toLowerCase().replace(/^minecraft:/, '').trim();
    for (const field of ['name', 'type', 'kind']) {
      if (VILLAGER_TYPES.has(normalize(entity[field]))) return true;
    }
    return false;
  }

  /** Villagers inside the trade radius, closest first. */
  _villagerCandidates() {
    return this.scan(this.villagerRadius).villagers;
  }

  /**
   * Why a pass cannot trade, from what the client can actually see. Never says
   * "no villager" when the truth is "the bot sees no entities at all".
   */
  _diagnose(cycle) {
    const wide = this.scan(this.searchRadius);
    const near = wide.villagers.filter((villager) => villager.distance <= this.villagerRadius);
    const detail = {
      radius: this.villagerRadius,
      searched: wide.radius,
      entities: wide.entities,
      villagers: wide.villagers.length,
      nearestVillager: wide.nearest ? { id: wide.nearest.id, distance: Math.round(wide.nearest.distance) } : null,
      types: wide.types
    };
    cycle.scan = detail;
    // The dashboard shows what the wider search saw, not just the trade radius:
    // that is what makes "nearest villager is 41 blocks away" visible.
    this.lastScan = {
      at: this.now(),
      radius: wide.radius,
      entities: wide.entities,
      villagers: wide.villagers.length,
      nearest: detail.nearestVillager
    };
    this._step(cycle, 'scan', detail);
    if (!wide.entities) {
      return {
        ok: false, code: 'NO_ENTITIES', scan: detail,
        error: `the bot sees no entities within ${wide.radius} blocks, so it cannot look for a fisherman (entity tracking or chunk view may be off)`
      };
    }
    if (!wide.villagers.length) {
      const summary = Object.entries(wide.types).map(([name, count]) => `${count}x ${name}`).join(', ');
      return {
        ok: false, code: 'NO_VILLAGERS', scan: detail,
        error: `the bot sees ${wide.entities} entities within ${wide.radius} blocks (${summary}) but no villager`
      };
    }
    if (!near.length) {
      const away = Math.round(wide.nearest.distance);
      return {
        ok: false, code: 'NO_FISHERMAN', scan: detail,
        error: `the nearest villager is ${away} blocks away, outside the ${this.villagerRadius}-block trade radius (raise MC_TRADE_VILLAGER_RADIUS)`
      };
    }
    return null;
  }

  /** Every trade that buys our string and pays our currency, usable or not. */
  _matchingTrades(trades) {
    const rows = Array.isArray(trades) ? trades : [];
    return rows.filter((trade) => {
      if (!trade) return false;
      const input = trade.input || (Array.isArray(trade.inputs) ? trade.inputs[0] : null);
      const output = trade.output || (Array.isArray(trade.outputs) ? trade.outputs[0] : null);
      if (!input || !output) return false;
      return String(input.name) === this.stringItem && String(output.name) === this.currencyItem;
    });
  }

  /**
   * The first usable trade that buys our string and pays our currency.
   * Exhausted offers count as unusable even when `disabled` is absent.
   */
  _matchingTrade(trades) {
    return this._matchingTrades(trades).find((trade) => isTradeUsable(trade)) || null;
  }

  async _trade(cycle) {
    this.state = 'searching-villager';
    const candidates = this._villagerCandidates();
    this._step(cycle, 'villagers', candidates.length);
    if (!candidates.length) {
      return this._diagnose(cycle) || {
        ok: false, code: 'NO_FISHERMAN',
        error: `no villager within ${this.villagerRadius} blocks buys ${this.stringItem} for ${this.currencyItem}`
      };
    }
    let lastError = null;
    let lastCode = null;
    for (const villager of candidates.slice(0, 6)) {
      if (this.stopRequested) break;
      const label = villager.profession || villager.name || `entity ${villager.id}`;
      if (typeof this.bot.goTo === 'function' && villager.position) {
        let move = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          move = await this.bot.goTo(villager.position, { range: this.approachRange, timeoutMs: 15000, priority: 'task', owner: 'auto-trading' });
          if (!move || move.ok !== false) break;
          if (this.stopRequested || !isTransientMove(move)) break;
          // A client stall pauses movement for ~1.5 s; walking away from that
          // would report "no trade" for a villager standing three blocks away.
          this._step(cycle, 'approach-retry', { attempt, error: move.error || null });
          await this.sleep(700 * attempt);
        }
        if (move && move.ok === false) {
          // "Not now" (a stall pause) retries on the short backoff; "not
          // reachable" is a world problem and waits the full interval.
          lastCode = isTransientMove(move) ? 'MOVE_PAUSED' : 'TRADE_UNREACHABLE';
          lastError = `could not reach the ${label} at ${Math.round(villager.position.x)},${Math.round(villager.position.y)},${Math.round(villager.position.z)}: ${move.error || 'movement failed'}`;
          this._step(cycle, 'approach-failed', lastError);
          continue;
        }
      }
      this.state = 'trading';
      const window = await this.bot.openVillager(villager);
      if (!window || window.ok === false) {
        lastError = (window && window.error) || 'could not open the villager';
        this._step(cycle, 'open-failed', lastError);
        continue;
      }
      try {
        const trade = this._matchingTrade(window.trades);
        if (!trade) {
          const matches = this._matchingTrades(window.trades);
          if (matches.length) {
            // A villager restocks over time; an exhausted trade is not a
            // "wrong villager", and saying so would send the operator looking
            // for another fisherman that does not exist.
            lastCode = 'TRADE_EXHAUSTED';
            const used = matches.map((row) => `${Number(row.uses) || 0}/${Number(row.maxUses) || 0}`).join(', ');
            lastError = `${label} is out of ${this.stringItem}→${this.currencyItem} trades (used ${used}); villagers restock over time`;
            this._step(cycle, 'trade-exhausted', lastError);
            continue;
          }
          lastError = `${label} does not buy ${this.stringItem} for ${this.currencyItem}`;
          this._step(cycle, 'no-trade', lastError);
          continue;
        }
        const price = Math.max(1, Number(trade.input.count) || 1);
        // Infinite when the offer has no use cap; `usesLeft || cap` turned an
        // exhausted offer (0 left) into a full burst.
        const usesLeft = tradeUsesLeft(trade);
        const cap = Number.isFinite(usesLeft) ? usesLeft : this.maxTradesPerCycle;
        let affordable = Math.floor(this.strings() / price);
        let count = Math.min(this.maxTradesPerCycle, cap, affordable);
        if (count < 1 && this.strings() > 0) {
          // A fisherman asks for more string than one `/strings` grant. Ask the
          // server again (bounded) instead of failing the pass.
          const topUp = await this._requestStrings(cycle);
          if (!topUp.ok) {
            lastError = topUp.error;
            this._step(cycle, 'top-up-failed', lastError);
            continue;
          }
          affordable = Math.floor(this.strings() / price);
          count = Math.min(this.maxTradesPerCycle, cap, affordable);
        }
        if (count < 1) {
          lastError = `not enough ${this.stringItem} for ${label} (price ${price})`;
          this._step(cycle, 'unaffordable', lastError);
          continue;
        }
        const beforeCurrency = this.emeralds();
        const beforeStrings = this.strings();
        const result = await window.trade(trade.index, count);
        if (!result || result.ok === false) {
          lastError = (result && result.error) || 'the trade was rejected';
          this._step(cycle, 'trade-failed', lastError);
          continue;
        }
        // Verify the world, not the request. The trade response and the
        // slot updates carrying the emeralds are different packets, so the
        // inventory can still read pre-trade for a moment after a trade the
        // server accepted. Poll briefly before calling it a lie.
        let gained = 0;
        for (let attempt = 0; attempt < 10; attempt++) {
          gained = Math.max(0, this.emeralds() - beforeCurrency);
          if (gained >= 1) break;
          await this.sleep(60);
        }
        const spent = Math.max(0, beforeStrings - this.strings());
        // Count the trades the inventory proves: string actually spent, and
        // never more than the emeralds that arrived.
        const performed = Math.max(0, Math.min(count, Math.floor(spent / price)));
        cycle.trades += performed || Math.max(0, Math.min(count, gained));
        cycle.emeraldsEarned += gained;
        this.pendingBank += gained;
        cycle.villager = {
          id: villager.id === undefined ? null : villager.id,
          name: (window.entity && window.entity.name) || villager.name || 'villager',
          profession: (window.entity && window.entity.profession) || villager.profession || null,
          position: villager.position ? { ...villager.position } : null
        };
        this._step(cycle, 'traded', { count: cycle.trades, emeralds: gained });
        if (gained < 1) {
          return {
            ok: false, code: 'TRADE_UNVERIFIED',
            error: `the villager accepted ${count} trade(s) but no ${this.currencyItem} reached the inventory`
              + (spent > 0 ? ` (${spent} ${this.stringItem} was taken)` : '')
          };
        }
        return { ok: true };
      } finally {
        try { await window.close(); } catch (_) { /* window already gone */ }
      }
    }
    return {
      ok: false, code: lastCode || 'NO_TRADE',
      error: lastError || `no villager within ${this.villagerRadius} blocks buys ${this.stringItem} for ${this.currencyItem}`
    };
  }

  _chestCandidates() {
    if (!this.bot || this.bot.ready === false) return [];
    try {
      const blocks = findBlocks(this.bot, CONTAINER_BLOCKS, { radius: this.chestRadius, limit: 8, near: this.bot.position });
      return blocks
        .map((block) => ({ position: { x: block.x, y: block.y, z: block.z }, name: block.name }))
        .map((row) => ({ ...row, distance: distance(this.bot.position, row.position) }))
        .sort((a, b) => a.distance - b.distance);
    } catch (_) {
      return [];
    }
  }

  /**
   * Bank the emeralds this bot actually earned.
   *
   * `backlog: true` means "these were earned by an earlier pass": the amount
   * is counted under stats.backlogDeposited, not as this pass's yield.
   *
   * A chest can take only part of the stack (it fills up mid-transfer), so the
   * loop keeps going with the next chest while anything is left - that was the
   * documented behaviour and is now the implemented one.
   */
  async _deposit(cycle, { backlog = false } = {}) {
    this.state = 'banking';
    const owed = Math.max(0, Math.floor(this.pendingBank));
    if (owed < 1) return { ok: true, skipped: 'empty' };
    const held = Math.min(this.emeralds(), owed);
    if (held < 1) return { ok: true, skipped: 'empty' };
    const chests = this._chestCandidates();
    if (!chests.length) {
      return {
        ok: false, code: 'NO_CHEST',
        error: `holding ${held} ${this.currencyItem}; no chest within ${this.chestRadius} blocks`
      };
    }
    if (!this.inventory || typeof this.inventory.deposit !== 'function') {
      return { ok: false, code: 'DEPOSIT_UNSUPPORTED', error: 'no inventory manager is attached' };
    }
    let lastError = null;
    let lastCode = null;
    let total = 0;
    for (const chest of chests.slice(0, 3)) {
      if (this.stopRequested) break;
      // A previous chest may have taken only part of the stack; never ask the
      // next chest for emeralds the bot no longer holds - or for more than it
      // earned.
      // Ask for no more than was earned, but measure the drop from the real
      // inventory: clamping the baseline too made `gone` under-count, so a
      // 3-emerald deposit out of 5 read as 1 and the loop retried forever.
      const inventoryBefore = this.emeralds();
      const ask = Math.min(inventoryBefore, Math.max(0, this.pendingBank));
      if (ask < 1) break;
      const result = await this.inventory.deposit(this.currencyItem, ask, chest.position);
      if (!result || result.ok === false) {
        lastError = (result && result.error) || 'deposit rejected';
        this._step(cycle, 'deposit-failed', lastError);
        continue;
      }
      // The inventory drop is the evidence, not the reported count. A window
      // that answers "deposited 1" without moving an item must not be banked.
      const gone = Math.min(ask, Math.max(0, inventoryBefore - this.emeralds()));
      if (gone < 1) {
        lastCode = 'DEPOSIT_UNVERIFIED';
        lastError = `the chest at ${chest.position.x},${chest.position.y},${chest.position.z} accepted the deposit but no ${this.currencyItem} left the inventory`;
        this._step(cycle, 'deposit-unverified', lastError);
        continue;
      }
      total += gone;
      this.pendingBank = Math.max(0, this.pendingBank - gone);
      if (backlog) {
        cycle.backlogDeposited += gone;
        this.stats.backlogDeposited += gone;
      } else {
        cycle.emeraldsDeposited += gone;
      }
      cycle.chest = { ...chest.position };
      const leftover = Math.max(0, Math.min(this.emeralds(), this.pendingBank));
      this._step(cycle, 'deposited', { count: gone, chest: cycle.chest, leftover, backlog });
      // Keep going while there is something left to bank and another chest to
      // try; a full chest must not strand the rest for a whole pass.
      if (leftover > 0) this._step(cycle, 'deposit-partial', leftover);
      if (leftover < 1) break;
    }
    if (total > 0) {
      return { ok: true, count: total, chest: cycle.chest, leftover: Math.max(0, Math.min(this.emeralds(), this.pendingBank)), backlog };
    }
    return { ok: false, code: lastCode || 'DEPOSIT_FAILED', error: lastError || 'no deposit succeeded' };
  }
}

module.exports = { AutoTrader, CONTAINER_BLOCKS, VILLAGER_TYPES };
