'use strict';

const dns = require('dns');
const { BotAdapter } = require('./adapter');
const { config, BOT_NAMES } = require('../config');
const { redactString } = require('../util/redact');
const { classifyKick, sleep, movementRetryVerdict, MOVEMENT_KICK_PAUSE_THRESHOLD } = require('./connection');
const { resolveAuthProfile, classifyAuthText, buildAuthCommand } = require('./authProfiles');
const { detectCapabilities } = require('../plugins/capabilities');
const { ConnectionStateMachine, STATES, TERMINAL } = require('./connectionState');
const { ClientTickScheduler, MOVEMENT_PACKETS } = require('./clientTicker');
const { installAsyncDecompression } = require('../protocol/asyncDecompress');
const { Logger } = require('../logger');
const { distance } = require('../util/vec');
const { FOODS, BED_NAMES, toolTier, armorPoints } = require('../world/items');
const { TILLABLE } = require('../world/crops');
const { NavigationManager } = require('../navigation/manager');
const { resolveStandableY } = require('../navigation/standability');
const { configureMovements, movementPolicy } = require('../navigation/movements');
const { navigationPolicy, adaptiveSearchRadius, pathfinderBudgets, routeMode } = require('../navigation/policy');

const HOSTILE = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'creeper', 'spider', 'cave_spider',
  'witch', 'pillager', 'vindicator', 'evoker', 'ravager', 'phantom', 'slime', 'magma_cube',
  'enderman', 'blaze', 'ghast', 'hoglin', 'zoglin', 'piglin_brute', 'warden', 'silverfish',
  'endermite', 'guardian', 'elder_guardian', 'shulker', 'vex', 'breeze'
]);

const FLUID_BLOCKS = new Set(['water', 'lava', 'flowing_water', 'flowing_lava']);
const EMPTY_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
// Blocks that fall when the block below them is removed. Digging one opens a
// column: the cell refills from above and the caller must keep going.
const GRAVITY_BLOCKS = new Set([
  'gravel', 'sand', 'red_sand', 'suspicious_sand', 'suspicious_gravel',
  'anvil', 'chipped_anvil', 'damaged_anvil', 'pointed_dripstone'
]);
const GRAVITY_SUFFIX = /_concrete_powder$/;
const SHOVEL_BLOCKS = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'farmland',
  'dirt_path', 'soul_sand', 'soul_soil', 'sand', 'red_sand', 'gravel', 'clay', 'mud',
  'snow', 'snow_layer', 'moss_block', 'sculk', 'sculk_vein', 'clay_ball'
]);
const NO_TOOL_BLOCKS = /(_leaves$|^.*_wool$|^cobweb$|^vine$|^glow_lichen$|_sapling$|_propagule$|^short_grass$|^tall_grass$|^fern$|^large_fern$|_kelp$|_seagrass$|^lily_pad$)/;
// Standing in these to pick up a drop is never worth it.
const UNEASY_BLOCKS = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'campfire', 'sweet_berry_bush', 'cactus', 'powder_snow']);

function isGravityBlock(name) {
  return GRAVITY_BLOCKS.has(name) || GRAVITY_SUFFIX.test(name);
}

// One movement owner per bot lives in navigation/arbiter.js. This module only
// forwards named priorities; it must not keep a second priority table.
const POSITION_PACKET_NAMES = new Set(['position', 'position_look']);
const MAX_WORLD_COORDINATE = 30000000;

function finitePosition(pos) {
  return Boolean(pos)
    && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y)) && Number.isFinite(Number(pos.z))
    && Math.abs(Number(pos.x)) <= MAX_WORLD_COORDINATE
    && Math.abs(Number(pos.z)) <= MAX_WORLD_COORDINATE
    && Number(pos.y) >= -512 && Number(pos.y) <= 2048;
}

/**
 * Live Mineflayer bot.
 *
 * Autonomy is gated on a verified connection + successful login + spawn. Until
 * `ready` is true, every gameplay primitive refuses to act. No AI service is
 * involved: the same deterministic controllers that run against MockBot drive
 * this adapter.
 */
class RealBot extends BotAdapter {
  constructor({
    name, host = config.server.host, port = config.server.port, version = config.server.version,
    auth = config.server.auth, logger = null, mineflayer = null, createBot = null,
    loginPassword = config.server.loginPassword, registerPassword = config.server.registerPassword,
    connectTimeoutMs = config.server.connectTimeoutMs,
    dnsTimeoutMs = config.server.dnsTimeoutMs,
    configurationTimeoutMs = config.server.configurationTimeoutMs,
    now = Date.now,
    authDelayMs = config.server.authDelayMs, authTimeoutMs = config.server.authTimeoutMs,
    authEnabled = undefined, registerOnFirstJoin = config.server.registerOnFirstJoin,
    authCommandsEnabled = config.server.authCommandsEnabled,
    authProfile = config.server.authProfile,
    credentials = null,
    authRegistrationEnabled = config.server.authRegistrationEnabled,
    authMaxAttempts = config.server.authMaxAttempts,
    authRetryDelayMs = config.server.authRetryDelayMs,
    authLoginTemplate = config.server.authLoginTemplate,
    authRegisterTemplate = config.server.authRegisterTemplate,
    roster = BOT_NAMES
  } = {}) {
    super({ name, logger: logger || new Logger({ level: config.logging.level }), speed: 1 });
    // The shipped roster is one name. A caller that owns a different roster
    // (a multi-bot test fleet, or an experimental deployment) must pass it
    // explicitly; an unnamed extra account is still refused.
    const allowed = Array.isArray(roster) && roster.length ? roster : BOT_NAMES;
    if (!allowed.includes(name)) throw new Error(`refusing to create a bot outside the fixed team roster: ${name}`);
    this.host = host;
    this.port = port;
    this.version = version;
    this.auth = auth;
    this.loginPassword = loginPassword;
    this.registerPassword = registerPassword;
    this.connectTimeoutMs = connectTimeoutMs;
    this.dnsTimeoutMs = dnsTimeoutMs;
    this.configurationTimeoutMs = configurationTimeoutMs;
    this.loginTimeoutMs = config.server.loginTimeoutMs;
    this.spawnTimeoutMs = config.server.spawnTimeoutMs;
    // A profile is the authority. `authCommandsEnabled:true` is retained for
    // the historical parser tests and selects the generic profile; the runtime
    // passes MC_AUTH_PROFILE instead. No profile and no legacy flag means the
    // server's spawn is accepted without sending a single chat command.
    const selectedProfile = authProfile && authProfile !== 'none'
      ? authProfile
      : authCommandsEnabled === true ? 'generic' : 'none';
    const credentialSource = credentials && typeof credentials === 'object' ? credentials : {};
    if (typeof credentialSource.password === 'string' && credentialSource.password) {
      loginPassword = credentialSource.password;
      registerPassword = credentialSource.registerPassword || credentialSource.password;
    }
    this.loginPassword = loginPassword;
    this.registerPassword = registerPassword;
    // Only pass an override when the operator explicitly configured one.
    // Passing the legacy `/login` default for every profile silently erased
    // AuthMe's confirmation form and made SimpleAuth a renamed AuthMe.
    const profileOverrides = {
      maxAttempts: selectedProfile === 'generic' && authCommandsEnabled === true ? 3 : authMaxAttempts,
      retryDelayMs: authRetryDelayMs,
      registrationEnabled: authRegistrationEnabled === true || registerOnFirstJoin === true
    };
    if (authLoginTemplate) profileOverrides.loginTemplate = authLoginTemplate;
    if (authRegisterTemplate) profileOverrides.registerTemplate = authRegisterTemplate;
    this.authProfile = resolveAuthProfile(selectedProfile, profileOverrides);
    const profileWantsAuth = selectedProfile !== 'none' && this.authProfile.pluginAuth;
    this.authCommandsEnabled = authEnabled === false ? false : (authCommandsEnabled === true || profileWantsAuth);
    this.authEnabled = this.authCommandsEnabled
      && (authEnabled === true || profileWantsAuth || Boolean(loginPassword || registerPassword));
    this.authMode = this.authCommandsEnabled ? this.authProfile.id : 'disabled';
    this.connectionAuth = this.authProfile.connectionAuth || auth;
    // An explicit offline/microsoft profile is the connection authority; do not
    // advertise a mode that the actual mineflayer socket is not using.
    this.auth = this.connectionAuth;
    this.registerOnFirstJoin = this.authCommandsEnabled && registerOnFirstJoin === true;
    // Registration is a separate, explicit opt-in. `registerOnFirstJoin` is the
    // legacy pre-register switch; auto-create after a "not registered" reply is
    // allowed only when the operator enabled registration.
    this.authRegistrationEnabled = this.authProfile.registrationEnabled === true
      || authRegistrationEnabled === true
      || registerOnFirstJoin === true;
    this.hasRegistered = false;
    this.authRequiredManual = this.authProfile.id === 'manual';
    this.authPrompt = null;
    this.authPromptAt = 0;
    this.authPromptSeen = false;
    this.authPendingChallenge = false;
    this.authAttempts = 0;
    this.authChallengeWaiters = new Set();
    this.authDelayMs = authDelayMs;
    this.authTimeoutMs = authTimeoutMs;
    this._mineflayer = mineflayer;
    this._createBot = createBot;
    this.bot = null;
    this.boatSupport = true;
    this.connected = false;
    this.spawned = false;
    this.authenticated = false;
    this.passwordRequired = this.authEnabled && this.authProfile.pluginAuth === true;
    this.authConfirmed = false;
    this.lastError = null;
    // Updated by every inbound packet. The dashboard uses it to distinguish a
    // live socket from one that died without emitting 'end'.
    this.lastEventAt = 0;
    // Set only when a spawned session ends, never for a failed connect attempt.
    this.lastSessionEndedAt = 0;
    this.lastDeath = null;
    this.lastDeathMessage = null;
    this.lastDamageAt = 0;
    this.lastDamageAmount = 0;
    this.lastAttacker = null;
    this.deathHistory = [];
    this.lastSpawn = null;
    this.respawnAttempts = 0;
    this.lastRespawnAt = 0;
    this._respawnTimer = null;
    this._loginWaiters = new Set();
    this._tcpWaiters = new Set();
    this._stageTimers = new Map();
    this._pendingConnectionError = null;
    this.loginAt = 0;
    this.spawnAt = 0;
    this.connectStartedAt = 0;
    this.now = typeof now === 'function' ? now : Date.now;
    this.stageTimings = {
      dnsMs: null, tcpMs: null, handshakeMs: null, configurationMs: null,
      connectMs: null, loginMs: null, spawnMs: null, authMs: null, totalMs: null
    };
    this.stageStartedAt = { dns: 0, tcp: 0, handshake: 0, configuration: 0, spawn: 0, auth: 0 };
    this.spawnPosition = null;
    this.worldView = null;
    this._chatLog = [];
    this._chatListeners = new Set();
    // 26.1 can deliver the same system chat through mineflayer's `message`
    // event and the raw `system_chat` packet. Keep the last ingested line so
    // the synchronous duplicate is dropped without hiding a later repeat.
    this._lastChatIngest = null;
    this._ChatMessage = null;
    this._authChatSeen = 0;
    this._spawnWaiters = new Set();
    this._movementLock = false;
    this._clientWriteOriginal = null;
    this._suppressedMovement = 0;
    this._traceLog = [];
    this.lastServerPosition = null;
    this._authWaiters = new Set();
    this._connectPromise = null;
    this._clientGeneration = 0;
    this._connectionGeneration = 0;
    this._tcpConnected = false;
    this._tcpAt = 0;
    this._loginReceivedAt = 0;
    this._configurationAt = 0;
    this._spawnedThisSession = false;
    this._respawnPacketSeen = false;
    this._joinSkinSent = false;
    this._joinSkinAt = null;
    this._joinSkinResult = null;
    this._joinSkinTimer = null;
    this.lastDisconnectDumped = null;
    this._clientTicker = null;
    this._serverTickingState = null;
    this._tickEndSent = false;
    this._lastTickEndAt = 0;
    this._lastInboundPacketAt = 0;
    this._lastGapWarnAt = 0;
    this._lastValidState = null;
    this._cleanupGeneration = null;
    this._transportDead = false;
    this._keepAlive = { received: 0, replies: 0, lastReceivedAt: 0, lastReplyAt: 0, maxGapMs: 0, warnings: 0, lastWarningAt: 0 };
    this.lastDisconnect = null;
    this._antiAfkTimer = null;
    this._antiAfkJumpTimer = null;
    this._antiAfkPulses = 0;
    // A frozen event loop (or a suspended host) makes the first movement
    // packet after wake an impossible jump. Paper's answer is
    // invalid_player_movement, so movement is held until the ticker is fresh.
    this._movementBlockedUntil = 0;
    this._forcedReanchors = 0;
    this._stallRecoveries = 0;
    this._lastStallWarnAt = 0;
    this._stallDroppedMovements = 0;
    this._motion = null;
    this._motionToken = 0;
    // Assigned by the runtime so all five bots share one congestion registry.
    this.navigationFleet = null;
    this._navigation = null;
    this._invalidMovementDrops = 0;
    this._lastInvalidMovementWarnAt = 0;
    this.kickKind = null;
    this.retryPaused = false;
    this.movementKickStrikes = 0;
    this._blockCache = new Map();
    // Live-world bookkeeping. This is intentionally separate from _blockCache:
    // the viewer needs a cheap monotonic terrain revision plus per-chunk load
    // truth, not thousands of cached block objects.
    this._worldRevision = 0;
    this._chunkStates = new Map();
    this._worldEvents = [];
    this._inventoryDirty = false;
    this._lastHealth = undefined;
    this._lastTotemCount = 0;
    this.itemMeta = {};
    this._itemAliases = new Map();
    this.combatEvents = [];
    this.uptimeMs = 0;
    this.startedAt = 0;
    this.stats = { dug: 0, placed: 0, attacked: 0, eaten: 0, crafted: 0, deaths: 0, connections: 0 };
    this._deathCount = 0;
    this.connection = new ConnectionStateMachine({
      now: this.now,
      onChange: (snapshot) => this._onConnectionChange(snapshot)
    });
  }

  get ready() { return Boolean(this.connected && this.authenticated && this.spawned && this.bot && this.bot.entity); }

  /** Runtime resolves 'auto' once and pushes the explicit version to each bot. */
  setVersion(version) {
    if (version) this.version = version;
  }

  /**
   * Drop every position/look/flying packet while the password is unconfirmed.
   * mineflayer's physics loop keeps calling updatePosition() even when
   * physicsEnabled is false, and an early movement packet makes AuthMe/Paper
   * kick the bot with "Invalid move player packet received" before /register
   * can complete.
   */
  /**
   * Give timers a turn between kernel reads. A single inbound burst can hold
   * thousands of compressed chunk packets; decompression happens synchronously
   * in minecraft-protocol, so without this pause the whole fleet misses its
   * tick_end/keepalive deadlines while the protocol stream drains.
   */
  _installInboundYield(client) {
    const socket = client && client.socket;
    if (!socket || typeof socket.on !== 'function' || typeof socket.pause !== 'function') return false;
    if (!config.server.inboundYield || socket.__cbInboundYield) return false;
    socket.__cbInboundYield = true;
    let paused = false;
    const onData = () => {
      if (paused || socket.destroyed) return;
      paused = true;
      try { socket.pause(); } catch (_) { paused = false; return; }
      setImmediate(() => {
        paused = false;
        if (!socket.destroyed && this.bot && this.bot._client === client) {
          try { socket.resume(); } catch (_) { /* socket ended */ }
        }
      });
    };
    socket.on('data', onData);
    const remove = () => { try { socket.removeListener('data', onData); } catch (_) { /* ended */ } };
    if (typeof client.once === 'function') client.once('end', remove);
    client.once('close', remove);
    return true;
  }

  _installClientTrace() {
    const client = this.bot && this.bot._client;
    if (!client || typeof client.write !== 'function' || this._clientWriteOriginal) return;
    const original = client.write.bind(client);
    const owner = this.bot;
    const generation = this.connection.generation;
    this._clientWriteOriginal = original;
    const movement = MOVEMENT_PACKETS;
    client.write = (name, packet) => {
      // A queued Mineflayer physics callback from an old socket must never
      // write into the replacement socket after a reconnect. The generation is
      // owned by the lifecycle state machine, not by this closure.
      if (this.bot !== owner || !this.connection.isCurrent(generation) || this._transportDead) return true;
      const socket = client.socket;
      if (socket && (socket.destroyed || socket.readyState === 'closed')) return true;
      if (movement.has(name)) {
        try { this._trace(this._movementLock ? 'held-out' : 'out', name, packet); } catch (_) { /* tracing must never break movement */ }
        if (this._movementLock) {
          this._suppressedMovement++;
          return true;
        }
        // The free/held decision above is per-session auth state. This one is
        // per-freeze: drop movement while the client tick loop is stale or
        // during the short resync window after a freeze. Dropping is safe; a
        // position packet generated from a 20s-old physics delta is not.
        const nowMs = this.now();
        const tickerStale = Boolean(this._clientTicker
          && this._clientTicker.lastTickAt
          && nowMs - this._clientTicker.lastTickAt >= config.autonomy.stallGuardMs);
        if (tickerStale || nowMs < this._movementBlockedUntil) {
          this._stallDroppedMovements++;
          return true;
        }
        // Never put NaN, Infinity or an out-of-world coordinate on the wire.
        // A rejected packet at this layer is recoverable; Paper's anti-cheat
        // answer to a malformed one is not.
        if (!this._movementPayloadValid(name, packet)) {
          this._invalidMovementDrops++;
          this._reanchorAfterInvalidPacket();
          if (nowMs - this._lastInvalidMovementWarnAt >= 10000) {
            this._lastInvalidMovementWarnAt = nowMs;
            this.logger.warn(`[${this.name}] dropped a malformed ${name} packet (invalid coordinates/angles); re-anchored to the last server position`);
          }
          return true;
        }
        // The client tick scheduler owns packet ordering: at most one
        // position-bearing packet per tick, then a single tick_end. It passes
        // non-position movement (look/flying) straight through.
        if (this._clientTicker && this._clientTicker.enabled) {
          this._clientTicker.writeMovement(name, packet);
          return true;
        }
      }
      this.lastClientPacket = { name, at: Date.now() };
      let result;
      try {
        result = original(name, packet);
      } catch (err) {
        // A synchronous EPIPE/EBADF must not escape a timer and crash the
        // process. Mark the transport dead so no later callback writes again.
        this._handleSocketWriteFailure(err, 'socket write');
        return true;
      }
      // Count the library's own automatic reply only after its write call
      // returns, so a failed write cannot look like a verified keep-alive.
      if (name === 'keep_alive') this._noteKeepAliveReply();
      return result;
    };
  }

  /**
   * A second spawn/respawn packet can arrive after AuthMe confirmation (the
   * respawn screen issues one). This used to recompute `authenticated` from
   * `passwordRequired`, wiping a confirmed login and making a healthy session
   * look unready. Confirmation is monotonic for the lifetime of one session.
   */
  _applySpawnAuth() {
    if (this.authConfirmed) {
      this.authenticated = true;
      if (this.connection.state === STATES.AUTHENTICATING) this.connection.transition(STATES.READY, { detail: 'password authentication already confirmed' });
      return true;
    }
    if (!this.passwordRequired) {
      this.authenticated = true;
      if (this.connection.state === STATES.AUTHENTICATING) this.connection.transition(STATES.READY, { detail: 'no password required' });
      return true;
    }
    this.authenticated = false;
    return false;
  }

  _lockMovement() {
    const client = this.bot && this.bot._client;
    if (!client || typeof client.write !== 'function') return;
    this._installClientTrace();
    this._movementLock = true;
  }

  _unlockMovement() {
    if (!this._movementLock) return;
    this._movementLock = false;
    if (this._suppressedMovement > 0) {
      const outcome = this.authenticated ? 'released movement after auth' : 'discarded movement while unauthenticated';
      this.logger.info(`[${this.name}] ${outcome} (${this._suppressedMovement} packet(s) held)`);
    }
  }

  _handleSocketWriteFailure(err, context = 'socket write') {
    this._transportDead = true;
    this.lastError = this._redact((err && err.message) || 'socket write failed');
    this.logger.warn(`[${this.name}] ${context} failed (${(err && (err.code || err.name)) || 'error'}): ${this.lastError}`);
    const generation = this.connection.generation;
    // Do not tear down another generation if a queued callback from an old
    // client fires after a reconnect. Cleanup itself is idempotent.
    setImmediate(() => {
      if (this.connection.generation !== generation || this.connection.terminal) return;
      this.disconnect(`${context} failed: ${this.lastError}`, { generation }).catch(() => {});
    });
  }

  _restoreClientTrace() {
    this._stopClientTicker('client trace restored');
    const client = this.bot && this.bot._client;
    if (client && this._clientWriteOriginal) client.write = this._clientWriteOriginal;
    this._clientWriteOriginal = null;
    this._movementLock = false;
  }

  _onConnectionChange(snapshot) {
    this.connected = Boolean(snapshot.open);
    this.spawned = Boolean(snapshot.spawned);
    this.authenticated = Boolean(snapshot.authenticated);
    // Awaiting spawn with no password is already authenticated in the only
    // sense that matters: no credential exchange is pending.
    if (snapshot.state === STATES.AWAITING_SPAWN && !this.passwordRequired) this.authenticated = true;
    if (TERMINAL.has(snapshot.state)) this.authenticated = false;
    // Remember the last state in which the server had actually accepted this
    // session. Error/end handlers can fire after another callback has already
    // projected the terminal booleans; the diagnostic must retain the evidence.
    if (!TERMINAL.has(snapshot.state) && snapshot.open && snapshot.spawned) {
      this._lastValidState = {
        generation: snapshot.generation,
        at: this.now(),
        state: snapshot.state,
        stage: snapshot.stage,
        connected: true,
        spawned: true,
        authenticated: Boolean(this.authenticated),
        ready: snapshot.state === STATES.READY || snapshot.state === STATES.RESPAWNING
      };
    }
    if (snapshot.generation !== this._connectionGeneration) {
      this._connectionGeneration = snapshot.generation;
      this._clientGeneration = snapshot.generation;
    }
  }

  _transition(state, detail = '', options = {}) {
    const ok = this.connection.transition(state, { detail, ...options });
    if (!ok) {
      this.logger.debug(`[${this.name}] refused lifecycle transition ${this.connection.state} -> ${state}: ${detail}`);
    }
    // Reaching READY means the session is usable again. A rejoin after a kick,
    // a dropped socket or a dashboard reconnect left activity at 'offline', and
    // that marker used to survive for the rest of the process.
    if (ok && state === STATES.READY) this.markOnline();
    return ok;
  }

  _supportFeature(name) {
    try {
      if (this.bot && typeof this.bot.supportFeature === 'function') return Boolean(this.bot.supportFeature(name));
      const version = (this.bot && this.bot.version) || this.version;
      if (!version || version === 'auto') return false;
      return Boolean(require('minecraft-data')(version).supportFeature(name));
    } catch (_) {
      return false;
    }
  }

  _startClientTicker() {
    this._stopClientTicker('restarting client tick loop');
    const client = this.bot && this.bot._client;
    const original = this._clientWriteOriginal;
    if (!client || !original || !this._supportFeature('sendsClientTickEndPacket')) return false;
    const owner = this.bot;
    const generation = this.connection.generation;
    this._clientTicker = new ClientTickScheduler({
      name: this.name,
      logger: this.logger,
      now: this.now,
      stallMs: config.autonomy.stallGuardMs,
      onStall: (lateMs) => this._onClientStall(lateMs),
      write: (name, packet) => {
        if (this.bot !== owner || !this.connection.isCurrent(generation) || this._transportDead) return;
        const socket = client.socket;
        if (socket && (socket.destroyed || socket.readyState === 'closed')) return;
        if (name === 'tick_end') {
          this._lastTickEndAt = this.now();
          if (!this._tickEndSent) {
            this._tickEndSent = true;
            this.logger.info(`[${this.name}] client_tick_end loop active at ${this._clientTicker ? this._clientTicker.tickRate : 20} tps (1.21.2+ requirement)`);
          }
        }
        this.lastClientPacket = { name, at: Date.now() };
        try {
          original(name, packet);
        } catch (err) {
          // A timer callback must not throw EPIPE into the process. Stop the
          // loop and let the ordinary end/kick path own the reconnect.
          this._stopClientTicker('client write failed');
          this._handleSocketWriteFailure(err, 'client tick write');
        }
      }
    });
    this._clientTicker.start();
    if (this._serverTickingState) this._clientTicker.setTickingState(this._serverTickingState);
    this.connection.event('client_ticker_started', `${this._clientTicker.tickRate} tps`);
    return true;
  }

  /** Recover after a frozen event loop or a suspended host. */
  _movementPayloadValid(name, packet) {
    if (!packet) return false;
    if (POSITION_PACKET_NAMES.has(name)) {
      for (const axis of ['x', 'y', 'z']) {
        const value = Number(packet[axis]);
        if (!Number.isFinite(value)) return false;
        if (axis === 'y' && (value < -512 || value > 2048)) return false;
        if (axis !== 'y' && Math.abs(value) > MAX_WORLD_COORDINATE) return false;
      }
    }
    if (name === 'position_look' || name === 'look') {
      if (!Number.isFinite(Number(packet.yaw)) || !Number.isFinite(Number(packet.pitch))) return false;
    }
    return true;
  }

  /**
   * Store the server-authoritative position after mineflayer has applied a
   * position packet. The raw packet contains deltas when its relative flags are
   * set, so the post-physics entity is the only safe anchor. Session code calls
   * this only from the current client's packet handler.
   */
  /**
   * Settle or fail a mineflayer promise; a hung placement must not own a slot.
   * `onTimeout` cancels the underlying action (stopDigging, deactivateItem…):
   * racing a promise does not stop the server-side action, so without it the
   * bot keeps swinging at a block after the caller has given up.
   */
  async _withTimeout(promise, timeoutMs, message, onTimeout = null) {
    let timer = null;
    let timedOut = false;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(message || 'operation timed out'));
          }, Math.max(250, Number(timeoutMs) || 5000));
          if (timer.unref) timer.unref();
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (timedOut && typeof onTimeout === 'function') {
        try { onTimeout(); } catch (_) { /* best effort */ }
      }
    }
  }

  _captureServerPosition(packet) {
    const previous = this.lastServerPosition || {};
    const entity = this.bot && this.bot.entity ? this.bot.entity : null;
    const live = entity ? entity.position : null;
    const pick = (axis) => {
      if (live && Number.isFinite(Number(live[axis]))) return Number(Number(live[axis]).toFixed(3));
      if (packet && Number.isFinite(Number(packet[axis]))) return Number(Number(packet[axis]).toFixed(3));
      return previous[axis];
    };
    const authoritative = {
      x: pick('x'), y: pick('y'), z: pick('z'),
      yaw: entity && Number.isFinite(Number(entity.yaw)) ? Number(entity.yaw) : previous.yaw,
      pitch: entity && Number.isFinite(Number(entity.pitch)) ? Number(entity.pitch) : previous.pitch,
      flags: packet ? packet.flags : null,
      teleportId: packet ? packet.teleportId : null
    };
    if (Number.isFinite(authoritative.x) && Number.isFinite(authoritative.y) && Number.isFinite(authoritative.z)) {
      this.lastServerPosition = authoritative;
    }
    return this.lastServerPosition;
  }

  _reanchorAfterInvalidPacket() {
    const server = this.lastServerPosition;
    if (!this.bot?.entity?.position || !finitePosition(server)) return false;
    try {
      this.bot.entity.position.set(server.x, server.y, server.z);
      if (this.bot.entity.velocity && typeof this.bot.entity.velocity.set === 'function') this.bot.entity.velocity.set(0, 0, 0);
      if (Number.isFinite(server.yaw)) this.bot.entity.yaw = server.yaw;
      if (Number.isFinite(server.pitch)) this.bot.entity.pitch = server.pitch;
      this.position = this._vec(this.bot.entity.position);
      return true;
    } catch (_) {
      return false;
    }
  }

  _onClientStall(lateMs) {
    if (!this.bot || this._transportDead) return false;
    // Stop the stale path, but KEEP the movement claim. Cancelling the
    // navigation arbiter here made every in-flight `come`/`follow` return
    // "movement request was superseded"; the operator then reissued the same
    // goal, the next stall cancelled that too, and the command could never
    // finish. The manager now retries the same token after the resync pause.
    const recoveryAt = this.now();
    // A stalled tick and a goTo() called from the same frozen callback both
    // reach this method. Coalesce them: dozens of recoveries per bot were
    // counted for a single freeze.
    if (recoveryAt - (this._lastStallRecoveryAt || 0) < 750) return false;
    this._lastStallRecoveryAt = recoveryAt;
    this._stallRecoveries += 1;
    this._movementBlockedUntil = this.now() + Math.max(0, config.autonomy.stallResumeMs);
    // The pathfinder's plan was computed against a world/entity that is now
    // stale, and its next step may try to cover the whole frozen interval at
    // once. Stop it; the action layer returns a path error and retries.
    try { this.bot.pathfinder?.stop?.(); } catch (_) { /* optional */ }
    try { this.bot.clearControlStates?.(); } catch (_) { /* optional */ }
    try { this.bot.stopDigging?.(); } catch (_) { /* optional */ }
    // Mineflayer keeps the authoritative server position in the last position
    // packet. Re-anchor the local entity before any new movement is sent so a
    // post-freeze packet is a small correction, not a teleport.
    const server = this.lastServerPosition;
    if (this.bot.entity && server && Number.isFinite(server.x) && Number.isFinite(server.y) && Number.isFinite(server.z)) {
      try {
        this.bot.entity.position.set(server.x, server.y, server.z);
        this.bot.entity.velocity.set(0, 0, 0);
        if (Number.isFinite(server.yaw)) this.bot.entity.yaw = server.yaw;
        if (Number.isFinite(server.pitch)) this.bot.entity.pitch = server.pitch;
        this.position = this._vec(this.bot.entity.position);
      } catch (_) { /* entity shape changed; the write guard still holds movement */ }
    }
    const at = this.now();
    if (at - this._lastStallWarnAt >= 15000) {
      this._lastStallWarnAt = at;
      this.logger.warn(`[${this.name}] client tick loop was ${Math.round(lateMs)}ms late; paused movement for ${Math.max(0, config.autonomy.stallResumeMs)}ms, re-anchored to the server position and stopped the stale path (recoveries ${this._stallRecoveries})`);
    }
    // Probe the socket with a real animation write. If the freeze outlived the
    // server's session timeout, this is where EPIPE surfaces; the normal write
    // failure path then requests a fresh connection instead of leaving a
    // zombie "online" flag on the dashboard.
    if (lateMs >= 5000) {
      setImmediate(() => {
        if (!this.ready || !this.bot || this._transportDead) return;
        try { this.bot.swingArm?.(); } catch (_) { /* write path reports the failure */ }
      });
    }
    return true;
  }

  _stopClientTicker(reason = 'stopped') {
    if (!this._clientTicker) return false;
    const stopped = this._clientTicker.stop(reason);
    this._clientTicker = null;
    return stopped;
  }

  _noteKeepAliveReply() {
    const at = this.now();
    this._keepAlive.replies += 1;
    this._keepAlive.lastReplyAt = at;
    this.connection.event('keep_alive_reply', 'automatic reply written by minecraft-protocol', at);
  }

  _checkKeepAlive() {
    if (!this.ready || !this._keepAlive.lastReceivedAt) return;
    const age = this.now() - this._keepAlive.lastReceivedAt;
    if (age > config.server.keepAliveMs && this.now() - this._keepAlive.lastWarningAt > config.server.keepAliveMs) {
      this._keepAlive.warnings += 1;
      this._keepAlive.lastWarningAt = this.now();
      this.logger.warn(`[${this.name}] no keep-alive from the server for ${Math.round(age / 1000)}s; minecraft-protocol will close the socket at ${Math.round(config.server.keepAliveMs / 1000)}s`);
    }
  }

  _connectionSnapshot(extra = {}) {
    const snapshot = this.connection.snapshot();
    return {
      ...snapshot,
      name: this.name,
      version: this.version,
      connected: this.connected,
      spawned: this.spawned,
      authenticated: this.authenticated,
      joinSkin: {
        enabled: false,
        retired: true,
        command: null,
        sent: false,
        at: null,
        result: this._joinSkinResult
      },
      ready: this.ready,
      stageTimings: { ...this.stageTimings },
      keepAlive: { ...this._keepAlive },
      ticker: this._clientTicker ? this._clientTicker.snapshot() : null,
      lastEventAt: this.lastEventAt || null,
      lastEventAgeMs: this.lastEventAt ? Math.max(0, this.now() - this.lastEventAt) : null,
      loginAt: this.loginAt || null,
      spawnAt: this.spawnAt || null,
      clientState: this.bot && this.bot._client ? this.bot._client.state : null,
      serverTickingState: this._serverTickingState,
      lastError: this.lastError || snapshot.lastError || null,
      lastDisconnect: this.lastDisconnect,
      ...extra
    };
  }

  _captureDisconnectSnapshot(reason) {
    const at = this.now();
    const generation = this.connection.generation;
    // If cleanup has already projected the terminal booleans, keep the last
    // state the lifecycle actually reached. Without this a READY session can
    // be reported as authenticated=false/spawned=false and hide the evidence.
    const lastValid = this._lastValidState && this._lastValidState.generation === generation
      ? this._lastValidState
      : null;
    const recover = Boolean(lastValid && (!this.connected || !this.spawned || !this.authenticated || !this.ready));
    const snapshot = {
      at,
      reason: this._redact(String(reason || 'connection ended')),
      generation,
      state: this.connection.state,
      label: this.connection.label,
      stage: this.connection.stage,
      connected: Boolean(this.connected || (recover && lastValid.connected)),
      spawned: Boolean(this.spawned || (recover && lastValid.spawned)),
      authenticated: Boolean(this.authenticated || (recover && lastValid.authenticated)),
      ready: Boolean(this.ready || (recover && lastValid.ready)),
      lastValidState: lastValid,
      stateSource: recover ? 'last-valid' : 'live',
      lastError: this.lastError,
      kickKind: this.kickKind,
      position: this.position ? { ...this.position } : null,
      serverPosition: this.lastServerPosition ? { ...this.lastServerPosition } : null,
      lastSpawn: this.lastSpawn,
      stageTimings: { ...this.stageTimings },
      keepAlive: { ...this._keepAlive },
      ticker: this._clientTicker ? this._clientTicker.snapshot() : null,
      lastEventAt: this.lastEventAt || null,
      lastEventAgeMs: this.lastEventAt ? Math.max(0, at - this.lastEventAt) : null,
      lastInboundPacket: this.lastInboundPacket,
      lastClientPacket: this.lastClientPacket,
      pendingBytes: this.bot && this.bot._client && this.bot._client.socket ? this.bot._client.socket.writableLength : null,
      loginAt: this.loginAt || null,
      spawnAt: this.spawnAt || null,
      clientState: this.bot && this.bot._client ? this.bot._client.state : null,
      serverTickingState: this._serverTickingState,
      timeline: this.connection.snapshot(at).timeline
    };
    // The kicked/end pair must not overwrite the pre-cleanup evidence with the
    // already-reset booleans of the second event.
    if (this.lastDisconnect && this.lastDisconnect.generation === snapshot.generation) {
      return this.lastDisconnect;
    }
    this.lastDisconnect = snapshot;
    return snapshot;
  }

  _redact(value) {
    return redactString(value == null ? '' : value);
  }

  _trace(direction, name, packet = {}) {
    packet = packet || {};
    const n3 = (value) => (Number.isFinite(Number(value)) ? Number(Number(value).toFixed(3)) : value);
    const entity = this.bot && this.bot.entity && this.bot.entity.position;
    const entry = {
      at: new Date().toISOString(),
      direction,
      packet: name,
      x: Number.isFinite(packet.x) ? n3(packet.x) : undefined,
      y: Number.isFinite(packet.y) ? n3(packet.y) : undefined,
      z: Number.isFinite(packet.z) ? n3(packet.z) : undefined,
      yaw: Number.isFinite(packet.yaw) ? n3(packet.yaw) : undefined,
      pitch: Number.isFinite(packet.pitch) ? n3(packet.pitch) : undefined,
      onGround: packet.onGround,
      flags: packet.flags,
      auth: this.authenticated,
      locked: this._movementLock,
      entity: entity ? { x: n3(entity.x), y: n3(entity.y), z: n3(entity.z) } : null
    };
    this._traceLog.push(entry);
    if (this._traceLog.length > 120) this._traceLog.shift();
    const pos = `${entry.x ?? '-'},${entry.y ?? '-'},${entry.z ?? '-'}`;
    const line = `[${this.name}] TRACE ${direction} ${name} pos=${pos} yaw=${entry.yaw ?? '-'} pitch=${entry.pitch ?? '-'} ground=${entry.onGround} flags=${JSON.stringify(entry.flags)} auth=${entry.auth} locked=${entry.locked}`;
    // Per-packet lines are debug-only, and the logger keeps TRACE lines off
    // unless MC_TRACE_PACKETS=true because a flooded terminal can stall the
    // socket keepalive.
    this.logger.debug(line);
  }

  _dumpTrace(reason, captured = null) {
    const snapshot = captured || this._captureDisconnectSnapshot(reason);
    const at = snapshot.at ? new Date(snapshot.at).toISOString() : new Date().toISOString();
    const summaryLevel = (snapshot.spawned || snapshot.ready) ? 'error' : 'warn';
    this.logger[summaryLevel](`[${this.name}] DISCONNECT SNAPSHOT ${at} (${snapshot.reason}) generation=${snapshot.generation} state=${snapshot.state} stage=${snapshot.stage} spawned=${snapshot.spawned} authenticated=${snapshot.authenticated} connected=${snapshot.connected} ready=${snapshot.ready} held=${this._suppressedMovement} entity=${JSON.stringify(snapshot.position)} serverPosition=${JSON.stringify(snapshot.serverPosition)} timings=${JSON.stringify(snapshot.stageTimings)} keepAlive=${JSON.stringify(snapshot.keepAlive)} ticker=${JSON.stringify(snapshot.ticker)}`);
    const entryLevel = (snapshot.spawned || snapshot.ready) ? 'error' : 'debug';
    for (const entry of (snapshot.timeline || []).slice(-16)) {
      this.logger[entryLevel](`[${this.name}] LIFECYCLE ${new Date(entry.at).toISOString()} ${entry.kind} ${entry.from ? `${entry.from}->` : ''}${entry.to || entry.event || entry.stage} ${entry.detail || ''}`);
    }
    // Packet traces are forensic detail, not errors. Dumping 20 ERROR lines per
    // disconnect was both misleading and enough synchronous console I/O to
    // delay the reconnect path. They are opt-in with MC_TRACE_PACKETS.
    const traceOn = String(process.env.MC_TRACE_PACKETS || '').toLowerCase() === 'true';
    for (const entry of this._traceLog.slice(traceOn ? -40 : -8)) {
      this.logger[traceOn ? 'error' : 'debug'](`[${this.name}] TRACE ${entry.at} ${entry.direction} ${entry.packet} pos=${entry.x ?? '-'},${entry.y ?? '-'},${entry.z ?? '-'} yaw=${entry.yaw ?? '-'} pitch=${entry.pitch ?? '-'} ground=${entry.onGround} flags=${JSON.stringify(entry.flags)} auth=${entry.auth} locked=${entry.locked}`);
    }
  }

  _abortAuth(error) {
    const failure = { ok: false, code: 'AUTH_ABORTED', error: error || 'connection lost during password authentication', kind: 'connection' };
    for (const finish of [...this._authWaiters]) finish(failure);
    this._authWaiters.clear();
    for (const waiter of [...this.authChallengeWaiters]) waiter.abort(failure);
    this.authChallengeWaiters.clear();
  }

  _failTcpWaiters(error, code = 'CONNECTION_CLOSED') {
    for (const waiter of [...this._tcpWaiters]) {
      waiter.resolve({ ok: false, code, error: error || 'connection closed before TCP establishment', stage: 'tcp' });
    }
    this._tcpWaiters.clear();
  }

  _failLoginWaiters(error, code = 'CONNECTION_CLOSED') {
    for (const waiter of [...this._loginWaiters]) {
      waiter.resolve({ ok: false, code, error: error || 'connection closed before login', stage: waiter.stage || 'handshake' });
    }
    this._loginWaiters.clear();
  }

  _failSpawnWaiters(error, code = 'CONNECTION_CLOSED') {
    if (!this._spawnWaiters.size) return;
    for (const waiter of [...this._spawnWaiters]) {
      waiter.resolve({
        ok: false,
        code,
        error: error || this.lastError || 'connection closed before spawn',
        stage: 'spawn',
        spawned: this.spawned,
        authenticated: this.authenticated
      });
    }
    this._spawnWaiters.clear();
  }

  _armLoginWaiters(stage, timeoutMs) {
    for (const waiter of this._loginWaiters) {
      if (typeof waiter.arm === 'function') waiter.arm(stage, timeoutMs);
    }
  }

  _loadMineflayer() {
    if (this._createBot) return this._createBot;
    // Inflate inbound packets off the event loop before mineflayer builds its
    // client pipeline. Without this a chunk burst blocks tick_end/keepalive.
    installAsyncDecompression();
    // Lazily require so the deterministic simulator/tests never need a socket.
    const mineflayer = this._mineflayer || require('mineflayer');
    this._mineflayer = mineflayer;
    return mineflayer.createBot.bind(mineflayer);
  }

  async connect(options = {}) {
    if (this.shuttingDown) return { ok: false, error: 'shutting down', code: 'SHUTDOWN' };
    // One socket per bot. A dashboard reconnect and the supervisor must never
    // race into two simultaneous logins for the same username.
    if (this._connectPromise) return this._connectPromise;
    // A terminal kick can leave connected=true because the lifecycle machine
    // rejects a transition out of FAILED. Only a live transport may short-
    // circuit; otherwise the reconnect supervisor could never open a socket.
    if (this.connected && !this._transportDead) return { ok: true, already: true };
    if (this._transportDead && this.bot) {
      // Close the zombie socket before opening a new session. Two live sockets
      // for one username make Paper kick the newcomer with "logged in from
      // another location", which looks exactly like another random leave.
      try { this.bot._client?.end?.('reconnect'); } catch (_) { /* already closed */ }
    }
    this._connectPromise = this._connectOnce(options).finally(() => { this._connectPromise = null; });
    return this._connectPromise;
  }

  _beginSession(startedAt = null) {
    this._restoreClientTrace();
    this._stopClientTicker('new session');
    this.connected = false;
    this.spawned = false;
    this.authenticated = false;
    this.kickKind = null;
    this.retryPaused = false;
    this.passwordRequired = this.authEnabled && this.authProfile.pluginAuth === true;
    this.authConfirmed = false;
    this.authRequiredManual = this.authProfile.id === 'manual';
    this.authPrompt = null;
    this.authPromptAt = 0;
    this.authPromptSeen = false;
    this.authAttempts = 0;
    this.lastError = null;
    this.lastEventAt = 0;
    this._movementLock = false;
    this._clientWriteOriginal = null;
    this._suppressedMovement = 0;
    this._traceLog = [];
    this.lastServerPosition = null;
    this._authWaiters = new Set();
    this._lastChatIngest = null;
    this._ChatMessage = null;
    this._authChatSeen = 0;
    this._loginWaiters = new Set();
    this._tcpWaiters = new Set();
    this._pendingConnectionError = null;
    this._tickEndSent = false;
    this._lastTickEndAt = 0;
    this._lastInboundPacketAt = 0;
    this._lastValidState = null;
    this._cleanupGeneration = null;
    this.lastInboundPacket = null;
    this.lastClientPacket = null;
    this._transportDead = false;
    this._serverTickingState = null;
    // A reconnect can land in a different world/seed. Keeping block objects
    // from the previous session let terrain, containers and build audits read
    // blocks that no longer exist.
    this._blockCache.clear();
    this._itemAliases.clear();
    this._tcpConnected = false;
    this._tcpAt = 0;
    this._loginReceivedAt = 0;
    this._configurationAt = 0;
    this._spawnedThisSession = false;
    this._respawnPacketSeen = false;
    if (this._joinSkinTimer) { clearTimeout(this._joinSkinTimer); this._joinSkinTimer = null; }
    this._joinSkinSent = false;
    this._joinSkinAt = null;
    this._joinSkinResult = null;
    this._joinSkinTimer = null;
    this.lastDisconnectDumped = null;
    this._keepAlive = { received: 0, replies: 0, lastReceivedAt: 0, lastReplyAt: 0, maxGapMs: 0, warnings: 0, lastWarningAt: 0 };
    this.stageTimings = {
      dnsMs: null, tcpMs: null, handshakeMs: null, configurationMs: null,
      connectMs: null, loginMs: null, spawnMs: null, authMs: null, totalMs: null
    };
    this.stageStartedAt = { dns: 0, tcp: 0, handshake: 0, configuration: 0, spawn: 0, auth: 0 };
    this.connection.begin({ host: this.host, port: this.port, version: this.version, username: this.name });
    this._connectionGeneration = this.connection.generation;
    this._clientGeneration = this.connection.generation;
    this.connectStartedAt = startedAt === null ? this.now() : startedAt;
    this.stageStartedAt.dns = this.now();
    this.loginAt = 0;
    this.spawnAt = 0;
  }

  async _preflightDns(timeoutMs) {
    // The minecraft-protocol socket performs its own DNS (and SRV) lookup.
    // Resolve once here so a DNS hang is a distinct, timed stage instead of
    // being reported as a protocol-login timeout. Injected test adapters have
    // no hostname to resolve.
    if (this._createBot) {
      const skipped = { ok: true, skipped: true, ms: 0, address: null };
      this.stageTimings.dnsMs = 0;
      this.connection.event('dns_skipped', 'injected createBot');
      return skipped;
    }
    const budget = Math.max(1, Math.min(this.dnsTimeoutMs, timeoutMs));
    const started = this.now();
    this.connection.setStage('dns', { detail: `resolving ${this.host}`, timeoutMs: budget });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.stageTimings.dnsMs = this.now() - started;
        if (result.ok) {
          this.stageStartedAt.tcp = this.now();
          this.connection.event('dns_resolved', `${result.address || this.host} (${this.stageTimings.dnsMs}ms)`);
        } else {
          this.connection.event('dns_failed', result.error);
        }
        resolve({ ...result, ms: this.stageTimings.dnsMs });
      };
      const timer = setTimeout(() => finish({ ok: false, code: 'DNS_TIMEOUT', error: `DNS lookup for ${this.host} timed out after ${budget}ms` }), budget);
      try {
        dns.lookup(this.host, (err, address, family) => {
          if (err) return finish({ ok: false, code: 'DNS_FAILED', error: `DNS lookup failed for ${this.host}: ${err.message}` });
          finish({ ok: true, address, family });
        });
      } catch (err) {
        finish({ ok: false, code: 'DNS_FAILED', error: `DNS lookup failed for ${this.host}: ${err.message}` });
      }
    });
  }

  async _connectOnce({ timeoutMs = this.connectTimeoutMs } = {}) {
    if (this.connected) return { ok: true, already: true };
    if (!this._createBot && this.version === 'auto') {
      return { ok: false, code: 'VERSION_UNRESOLVED', error: 'server version has not been resolved; the runtime must probe it before connecting' };
    }
    // The attempt clock starts before mineflayer's lazy module/version load:
    // otherwise a 30s login deadline appears as a 31.1s attempt and the extra
    // second is misattributed to the server.
    const attemptStartedAt = this.now();
    const createBot = this._loadMineflayer();
    this._beginSession(attemptStartedAt);
    // Keep the injected-adapter path synchronous: tests and the simulator
    // emit events immediately after connect() is called. A real connection
    // has no socket yet, so awaiting DNS cannot miss an event.
    let dnsResult;
    if (this._createBot) {
      this.stageTimings.dnsMs = 0;
      this.connection.event('dns_skipped', 'injected createBot');
      dnsResult = { ok: true, skipped: true, ms: 0, address: null };
    } else {
      dnsResult = await this._preflightDns(Math.min(this.dnsTimeoutMs, timeoutMs));
    }
    if (!dnsResult.ok) {
      return this._failConnect(dnsResult.code || 'DNS_FAILED', dnsResult.error, 'dns', { dnsMs: this.stageTimings.dnsMs });
    }
    this._transition(STATES.TCP_CONNECTING, `connecting to ${this.host}:${this.port}`, { stage: 'tcp', timeoutMs: this.connectTimeoutMs });
    try {
      this.bot = createBot({
        username: this.name,
        host: this.host,
        port: this.port,
        auth: this.auth,
        version: this.version === 'auto' ? undefined : this.version,
        // Bounds the inbound chunk burst at spawn and reconnect. Mineflayer's
        // default is 'far' (12), which is expensive for five bots at once.
        viewDistance: config.server.viewDistance,
        checkTimeoutInterval: config.server.keepAliveMs,
        hideErrors: false,
        // Mineflayer's default logErrors handler console.log()s the raw Error
        // object before our structured logger sees it. Keep the event, drop
        // the duplicate raw dump.
        logErrors: false,
        // Never let mineflayer's own physics fight the deterministic controller loop.
        physicsEnabled: true
      });
    } catch (err) {
      return this._failConnect('CREATE_BOT_FAILED', err.message, 'tcp', { errorName: err.name });
    }
    // A shutdown can land between the loop's last check and createBot(); close
    // the socket immediately rather than letting it outlive the runtime.
    if (this.shuttingDown) {
      await this.disconnect('shutdown');
      return { ok: false, error: 'shutting down', code: 'SHUTDOWN' };
    }
    this.stats.connections++;
    this._attachEvents();
    const tcp = await this.waitForTcp({ timeoutMs: Math.min(this.connectTimeoutMs, timeoutMs) });
    if (!tcp.ok) {
      return this._failConnect(tcp.code || 'TCP_TIMEOUT', tcp.error, 'tcp', { skipped: Boolean(tcp.skipped) });
    }
    const login = await this.waitForLogin({
      timeoutMs: Math.min(this.loginTimeoutMs, timeoutMs),
      configurationTimeoutMs: Math.min(this.configurationTimeoutMs, timeoutMs)
    });
    this.stageTimings.connectMs = this.now() - this.connectStartedAt;
    if (!login.ok) {
      return this._failConnect(login.code || 'LOGIN_TIMEOUT', login.error, login.stage || 'handshake');
    }
    this.stageTimings.loginMs = this.loginAt - this.connectStartedAt;
    if (!this._spawnedThisSession) {
      if (this.connection.state === STATES.AWAITING_SPAWN) {
        this.connection.setStage('spawn', { detail: 'waiting for the first spawn packet', timeoutMs: this.spawnTimeoutMs });
      }
      this.stageStartedAt.spawn = this.stageStartedAt.spawn || this.now();
    }
    const result = await this.waitForSpawn({ timeoutMs: Math.min(this.spawnTimeoutMs, timeoutMs) });
    if (this.stageTimings.spawnMs == null && this.stageStartedAt.spawn) {
      this.stageTimings.spawnMs = this.now() - this.stageStartedAt.spawn;
    }
    if (!result.ok) {
      return this._failConnect(result.code || 'SPAWN_TIMEOUT', result.error, 'spawn', { spawned: result.spawned, authenticated: result.authenticated });
    }
    this.startedAt = this.now();
    this.uptimeMs = 0;
    this.stageStartedAt.auth = this.now();
    this.stageTimings.authMs = 0;
    const auth = await this._handleLoginCommands();
    this.stageTimings.authMs = this.now() - this.stageStartedAt.auth;
    if (auth.ok === false) {
      return this._failConnect(auth.code || 'AUTH_FAILED', auth.error, 'auth', { authFailed: true });
    }
    if (auth.pending) {
      // A manual profile keeps a healthy spawned socket open without claiming
      // gameplay readiness. The caller must not turn this into a reconnect
      // loop; status reports AUTH_REQUIRED_MANUAL until an operator acts.
      this.authenticated = false;
      this.authRequiredManual = true;
      this.connection.setStage('auth', { detail: 'waiting for manual authentication' });
      return {
        ...result,
        ok: true,
        ready: false,
        authenticated: false,
        authPending: true,
        manual: Boolean(auth.manual),
        mode: this.authProfile.id
      };
    }
    // Authentication success is monotonic for this session. A respawn packet
    // that arrives later may not undo it.
    this._applySpawnAuth();
    if (!this.ready) {
      return this._failConnect('NOT_READY', this.lastError || 'connection closed before the bot became ready', this.connection.stage);
    }
    this._transition(STATES.READY, 'ready: socket, spawn and authentication verified', { stage: 'ready' });
    this.movementKickStrikes = 0;
    result.authenticated = this.authenticated;
    this.lastSessionEndedAt = 0;
    this.stageTimings.totalMs = this.now() - this.connectStartedAt;
    this._startAntiAfk();
    this._scheduleJoinSkin();
    return result;
  }

  /**
   * Send the configured cosmetic join command once per ready session. It is
   * scheduled after authentication so an auth plugin cannot mistake /skin for
   * a login attempt, and it never delays the connection pipeline.
   */
  _scheduleJoinSkin() {
    if (this._joinSkinTimer) { clearTimeout(this._joinSkinTimer); this._joinSkinTimer = null; }
    this._joinSkinSent = false;
    this._joinSkinAt = null;
    this._joinSkinResult = null;
    // RETIRED. The server gives the bot its own skin, and typing /skin on join
    // announced the bot in chat after every reconnect. Nothing is scheduled and
    // no configuration can turn it back on; the method stays so diagnostics and
    // callers keep a stable shape.
    return { ok: true, skipped: 'retired' };
  }

  async _sendJoinSkin() {
    return { ok: true, skipped: 'retired' };
  }

  /**
   * Resolve a connection failure exactly once. The pre-cleanup snapshot is
   * captured before any boolean is reset and is what the log dump prints.
   */
  async _failConnect(code, error, stage, details = {}) {
    // A kick/error handler can win the race against the pending waiter. Keep
    // the first terminal explanation instead of overwriting it with a
    // downstream timeout.
    if (this.connection.terminal && this.lastDisconnectDumped === this.connection.generation) {
      const failure = this.connection.failure || {};
      return {
        ok: false,
        code: failure.code || code,
        error: failure.error || String(error || 'connection failed'),
        stage: failure.stage || stage,
        sessionId: this.connection.generation,
        elapsedMs: this.connection.elapsedMs(),
        stageTimings: { ...this.stageTimings },
        lastStage: this.connection.stage
      };
    }
    const message = String(error || 'connection failed');
    this.lastError = this._redact(message);
    this.stageTimings.totalMs = this.connectStartedAt ? this.now() - this.connectStartedAt : null;
    const snapshot = this._captureDisconnectSnapshot(`${code}: ${message}`);
    this.connection.fail(code, this.lastError, { stage, details: { ...details, snapshotAt: snapshot.at } });
    this._keepAlive = this._keepAlive || {};
    this._dumpTrace(`${code}: ${message}`, snapshot);
    await this.disconnect(`${code}: ${message}`, { generation: snapshot.generation });
    return {
      ok: false,
      code,
      error: this.lastError,
      stage,
      sessionId: snapshot.generation,
      elapsedMs: this.now() - this.connectStartedAt,
      stageTimings: { ...this.stageTimings },
      lastStage: this.connection.stage,
      spawned: snapshot.spawned,
      authenticated: snapshot.authenticated
    };
  }

  waitForTcp({ timeoutMs = this.connectTimeoutMs } = {}) {
    if (!this.bot || !this.bot._client) {
      // Injected test adapters have no protocol client; the login waiter
      // remains the authoritative timeout for them.
      return Promise.resolve({ ok: true, skipped: true, at: this.now() });
    }
    if (this._pendingConnectionError) {
      return Promise.resolve({ ok: false, code: this._pendingConnectionError.code, error: this._pendingConnectionError.error, stage: 'tcp' });
    }
    if (this._tcpConnected) return Promise.resolve({ ok: true, at: this._tcpAt || this.now() });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._tcpWaiters.delete(waiter);
        resolve(value);
      };
      const waiter = { finish, resolve: finish };
      const timer = setTimeout(() => {
        finish({
          ok: false,
          code: 'TCP_TIMEOUT',
          error: `timed out after ${timeoutMs}ms establishing TCP to ${this.host}:${this.port}`,
          stage: 'tcp'
        });
      }, timeoutMs);
      this._tcpWaiters.add(waiter);
    });
  }

  _markEvent() {
    this.lastEventAt = this.now();
  }

  _attachEvents() {
    const bot = this.bot;
    if (!bot) return;
    const generation = this.connection.generation;
    const owns = () => this.bot === bot && this.connection.isCurrent(generation);
    this._ownsEvent = owns;
    const syncVehicle = () => {
      if (!owns()) return;
      this.vehicle = this._vehicleInfo(bot.vehicle);
      if (this.vehicle && this.vehicle.position) this.position = { ...this.vehicle.position };
    };
    bot.on('mount', syncVehicle);
    bot.on('dismount', syncVehicle);
    bot.on('spawn', syncVehicle);
    bot.on('end', () => { if (this.bot === bot) this.vehicle = null; });
    this._installChatCompat(bot);
    bot.on('login', () => {
      if (!owns()) return;
      this._markEvent();
      this.loginAt = this.now();
      this._loginReceivedAt = this.loginAt;
      this.stageStartedAt.spawn = this.loginAt;
      this.stageTimings.configurationMs = this._configurationAt ? this.loginAt - this._configurationAt : null;
      this.stageTimings.loginMs = this.loginAt - this.connectStartedAt;
      this.stageTimings.connectMs = this.stageTimings.loginMs;
      this.stageStartedAt.handshake = this.stageStartedAt.handshake || this._tcpAt || this.connectStartedAt;
      if (!this._configurationAt) this.stageTimings.handshakeMs = this.loginAt - this.stageStartedAt.handshake;
      if (this.connection.state === STATES.TCP_CONNECTING) {
        this._transition(STATES.HANDSHAKING, 'socket connected; protocol handshake sent', { stage: 'handshake', timeoutMs: this.loginTimeoutMs });
      }
      if (this.connection.state === STATES.HANDSHAKING) {
        this._transition(STATES.CONFIGURATION, 'login success; configuration exchange complete', { stage: 'configuration' });
      }
      this._transition(STATES.AWAITING_SPAWN, 'protocol login accepted; waiting for spawn', { stage: 'spawn', timeoutMs: this.spawnTimeoutMs });
      this.connection.event('login', `protocol=${bot.protocolVersion} version=${bot.version} passwordRequired=${this.passwordRequired}`);
      this.logger.info(`[${this.name}] TRACE login event (protocol=${bot.protocolVersion}, version=${bot.version}, physics=${bot.physicsEnabled}, passwordRequired=${this.passwordRequired}, generation=${generation})`);
      this._installClientTrace();
      if (this.passwordRequired) this._lockMovement();
      this._startClientTicker();
      this.authenticated = !this.passwordRequired;
      for (const waiter of [...this._loginWaiters]) waiter.resolve({ ok: true, at: this.loginAt, stage: 'spawn' });
      this._loginWaiters.clear();
      this.logger.info(`[${this.name}] protocol login accepted with ${this.host}${this.passwordRequired ? '; waiting for password authentication' : ''}`);
    });
    bot.on('spawn', () => {
      if (!owns()) return;
      this._markEvent();
      this.logger.debug(`[${this.name}] TRACE spawn event (position=${bot.entity?.position ? `${bot.entity.position.x.toFixed(3)},${bot.entity.position.y.toFixed(3)},${bot.entity.position.z.toFixed(3)}` : 'none'}, onGround=${bot.entity?.onGround}, locked=${this._movementLock}, state=${this.connection.state})`);
      const manuallySpawned = !this._spawnedThisSession && Boolean(this.spawned);
      const firstSpawn = !this._spawnedThisSession && !this.spawned;
      const respawned = manuallySpawned || this.connection.state === STATES.RESPAWNING || (!firstSpawn && this._respawnPacketSeen);
      if (!firstSpawn && !respawned) {
        // Mineflayer's health plugin can emit a second `spawn` when a positive
        // update_health arrives shortly after the first one. Without a
        // serverbound respawn packet this is a duplicate spawn event, not a
        // death/respawn cycle, and must not reset the session clock or be
        // reported as "respawned".
        this.connection.event('spawn_duplicate', 'spawn event without a respawn packet; not treated as a respawn');
        this.logger.info(`[${this.name}] duplicate spawn event at ${this._vec(bot.entity?.position).x},${this._vec(bot.entity?.position).y},${this._vec(bot.entity?.position).z} (not a respawn: no respawn packet for this session)`);
        this.position = this._vec(bot.entity?.position);
        return;
      }
      this._spawnedThisSession = true;
      this._respawnPacketSeen = false;
      this.spawnAt = this.now();
      this.respawnAttempts = 0;
      if (this._respawnTimer) { clearTimeout(this._respawnTimer); this._respawnTimer = null; }
      this.lastSpawn = {
        at: this.spawnAt,
        respawned,
        position: this._vec(bot.entity?.position),
        health: bot.health,
        food: bot.food,
        dimension: bot.game?.dimension || 'overworld'
      };
      // First spawn: awaiting_spawn -> authenticating/ready. A later spawn
      // after a death comes from respawning. A duplicate spawn while already
      // ready is acknowledged but does not rewrite the lifecycle.
      const target = (this.passwordRequired && !this.authConfirmed) ? STATES.AUTHENTICATING : STATES.READY;
      if (firstSpawn && this.connection.state !== STATES.AWAITING_SPAWN) {
        // Be tolerant of a proxy that omitted the configuration events, but
        // keep the transitions valid by walking through the missing states.
        if (this.connection.state === STATES.HANDSHAKING) this._transition(STATES.AWAITING_SPAWN, 'spawn arrived before login event');
        else if (this.connection.state === STATES.TCP_CONNECTING) {
          this._transition(STATES.HANDSHAKING, 'spawn arrived before connect event');
          this._transition(STATES.AWAITING_SPAWN, 'spawn arrived before login event');
        }
      }
      this._transition(target, firstSpawn ? 'first spawn packet' : 'respawn packet', { stage: target === STATES.READY ? 'ready' : 'auth' });
      this._applySpawnAuth();
      if (!this._clientTicker && this._supportFeature('sendsClientTickEndPacket')) this._startClientTicker();
      this.position = this._vec(bot.entity?.position);
      this.spawnPosition = { ...this.position };
      this.dimension = bot.game?.dimension || 'overworld';
      // A first spawn or respawn can change dimension / load a fresh set of
      // columns. Nothing cached from the previous spawn is safe to reuse.
      this._blockCache.clear();
      this._chunkStates.clear();
      this._recordWorldChange('spawn', { respawned, dimension: this.dimension });
      this._syncInventory();
      this.stageTimings.spawnMs = this.loginAt ? this.spawnAt - this.loginAt : this.spawnAt - this.connectStartedAt;
      this.connection.event('spawn', `position=${this.position.x},${this.position.y},${this.position.z} respawned=${respawned}`);
      // Some proxies emit a second spawn packet after the initial teleport.
      // Keep the event useful without logging two identical "spawned" lines.
      this.logger.info(`[${this.name}] ${firstSpawn ? 'spawned' : 'respawned'} at ${this.position.x},${this.position.y},${this.position.z}`);
      for (const waiter of [...this._spawnWaiters]) waiter.resolve({ ok: true, spawned: true, authenticated: this.authenticated });
      this._spawnWaiters.clear();
    });
    // Mineflayer emits blockUpdate(oldBlock, newBlock) for every server-side
    // block change, including other players' placements, explosions and fluid
    // flow. Invalidate the cached coordinate immediately instead of serving a
    // stale block for the rest of the session.
    bot.on('blockUpdate', (oldBlock, newBlock) => {
      if (!owns()) return;
      const position = (newBlock && newBlock.position) || (oldBlock && oldBlock.position);
      if (position) this._invalidateBlock(position);
      else this._blockCache.clear();
      this._recordWorldChange('block', position ? { x: position.x, y: position.y, z: position.z } : null);
    });
    bot.on('chunkColumnLoad', (point) => {
      if (!owns()) return;
      this._invalidateColumn(point);
      if (point) this._rememberChunk(Math.floor(Number(point.x) / 16), Math.floor(Number(point.z) / 16), true, 'load');
      this._recordWorldChange('chunk-load', point ? { x: point.x, z: point.z } : null);
    });
    bot.on('chunkColumnUnload', (point) => {
      if (!owns()) return;
      this._invalidateColumn(point);
      if (point) this._rememberChunk(Math.floor(Number(point.x) / 16), Math.floor(Number(point.z) / 16), false, 'unload');
      this._recordWorldChange('chunk-unload', point ? { x: point.x, z: point.z } : null);
    });
    bot.on('game', () => {
      if (!owns()) return;
      // Dimension changes reuse the same coordinates for different terrain.
      // Update the adapter-visible dimension before clearing chunk evidence so
      // an in-flight viewer request cannot label nether chunks as overworld.
      const nextDimension = this.bot && this.bot.game ? this.bot.game.dimension : null;
      if (nextDimension) this.dimension = nextDimension;
      this._blockCache.clear();
      this._chunkStates.clear();
      this._recordWorldChange('dimension', nextDimension);
    });
    bot.on('forcedMove', () => {
      if (this.bot !== bot) return;
      // The server teleported us. Any plan built from the old position is now
      // invalid, and continuing it produces one huge correction that Paper
      // calls invalid_player_movement. Stop the path and settle for a moment.
      this._markEvent();
      this._forcedReanchors++;
      this._movementBlockedUntil = Math.max(this._movementBlockedUntil || 0, this.now() + 400);
      // Record the correction before cancelling: the navigation manager uses
      // this to tell a recoverable server correction from a genuine
      // supersession by another controller, and to retry from the corrected
      // position instead of reporting a 19-second walk as "superseded".
      this._lastServerCorrection = {
        at: this.now(),
        reason: 'server teleport',
        position: this._vec(bot.entity?.position)
      };
      try {
        this.navigation.telemetry.event('server-correction', {
          reason: 'server teleport', position: this._lastServerCorrection.position,
          reanchors: this._forcedReanchors
        });
      } catch (_) { /* telemetry is optional */ }
      this._cancelMotion('server teleport', { stop: true });
      this.position = this._vec(bot.entity?.position);
    });
    bot.on('move', () => {
      if (this.bot !== bot) return;
      this._markEvent();
      this.position = this._vec(bot.entity?.position);
      this.yaw = bot.entity?.yaw || 0;
      this.pitch = bot.entity?.pitch || 0;
      this.onGround = bot.entity?.onGround;
      if (bot.entity?.velocity) {
        this.velocity = {
          x: Number(bot.entity.velocity.x.toFixed(3)),
          y: Number(bot.entity.velocity.y.toFixed(3)),
          z: Number(bot.entity.velocity.z.toFixed(3))
        };
      }
    });
    bot.on('health', () => {
      if (this.bot !== bot) return;
      this._markEvent();
      const count = Number(this.inventory.totem_of_undying || 0);
      if (bot.health > 0 && count < this._lastTotemCount) {
        this.recordCombatEvent({ at: new Date().toISOString(), type: 'totem_activated', bot: this.name, health: bot.health, detectedBy: 'health-transition' });
      }
      if (Number.isFinite(this._lastHealth) && bot.health < this._lastHealth) {
        this.lastDamageAt = Date.now();
        this.lastDamageAmount = Number((this._lastHealth - bot.health).toFixed(2));
        // A health drop proves damage happened, not who dealt it. Never name an
        // arbitrary nearby object (the live log blamed `item (1.3m)`). Only a
        // player or a hostile mob within melee reach is plausible evidence, and
        // it is recorded as `likely`, never confirmed.
        const near = Object.values(bot.entities || {})
          .filter((entity) => {
            if (!entity || entity === bot.entity || !entity.position || !entity.position.distanceTo || !bot.entity?.position) return false;
            const name = String(entity.name || '').toLowerCase();
            const player = Boolean(entity.username || entity.type === 'player');
            if (!player && !HOSTILE.has(name)) return false;
            return entity.position.distanceTo(bot.entity.position) <= 4.5;
          })
          .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position))[0] || null;
        this.lastAttacker = near ? {
          name: near.username || near.name || near.type || 'unknown',
          type: near.type || null,
          distance: Number(near.position.distanceTo(bot.entity.position).toFixed(1)),
          evidence: 'proximity'
        } : null;
      }
      this._lastHealth = bot.health;
      this._lastTotemCount = count;
      this.health = bot.health;
      this.food = bot.food;
      this.saturation = bot.foodSaturation || 0;
      this.oxygen = bot.oxygenLevel ?? 20;
    });
    bot.on('breath', () => { if (this.bot === bot) this.oxygen = bot.oxygenLevel ?? 20; });
    bot.on('death', () => {
      if (this.bot !== bot) return;
      this._deathCount++;
      this.stats.deaths++;
      this.deaths = this._deathCount;
      const at = Date.now();
      const environment = this._captureEnvironment();
      // The server death message is real evidence and always wins. A nearby
      // hostile is only a likely cause; without either the cause is unknown.
      const message = this.lastDeathMessage || null;
      const confidence = message ? 'confirmed' : this.lastAttacker ? 'likely' : 'unknown';
      const cause = message
        || (this.lastAttacker ? `${this.lastAttacker.name} (${this.lastAttacker.distance}m, proximity)` : 'UNKNOWN_CAUSE');
      this.lastDeath = {
        at,
        position: { ...this.position },
        cause,
        confidence,
        summary: `Died at ${Math.round(this.position.x)},${Math.round(this.position.y)},${Math.round(this.position.z)}: ${cause}`,
        healthBefore: Number.isFinite(this._lastHealth) ? this._lastHealth : null,
        food: this.food,
        saturation: this.saturation,
        lastDamageAt: this.lastDamageAt || null,
        lastDamageAmount: this.lastDamageAmount || null,
        attacker: this.lastAttacker || null,
        message: this.lastDeathMessage || null,
        dimension: this.dimension || 'overworld',
        velocity: this.velocity || null,
        onGround: this.onGround ?? null,
        equipment: this._equipmentSummary(),
        environment
      };
      this.deathHistory.push(this.lastDeath);
      if (this.deathHistory.length > 40) this.deathHistory.shift();
      this.lastDeathMessage = null;
      this.logger.warn(`[${this.name}] died at ${this.position.x},${this.position.y},${this.position.z} (cause: ${cause})`);
      // A dead entity must not keep an old pathfinder goal or attack target.
      try { this.bot.pathfinder?.stop?.(); } catch (_) { /* optional */ }
      try { this.bot.stopDigging?.(); } catch (_) { /* optional */ }
      try { this.bot.clearControlStates?.(); } catch (_) { /* optional */ }
      this.target = null;
      // Mineflayer does not always send client_command on its own. Ask the
      // server for the respawn screen once, then once more if the first packet
      // was lost. The spawn handler clears the timer, so this cannot loop.
      this._scheduleRespawn();
    });
    bot.on('kicked', (reason) => {
      if (!owns()) return;
      this._transportDead = true;
      this.lastError = this._redact(this._formatKickReason(reason));
      const kick = classifyKick(this.lastError);
      this.kickKind = kick.kind;
      if (kick.pauseRetries) this.retryPaused = true;
      if (this.spawned && this.authenticated) this.lastSessionEndedAt = this.now();
      this._stopAntiAfk();
      this._stopClientTicker(`kicked: ${kick.kind}`);
      const snapshot = this._captureDisconnectSnapshot(`kicked (${kick.label}): ${this.lastError}`);
      this.connection.fail('KICKED', this.lastError, { stage: this.connection.stage, details: { kickKind: kick.kind, label: kick.label } });
      this.logger.warn(`[${this.name}] kicked (${kick.label}): ${this.lastError}`);
      this.lastDisconnectDumped = snapshot.generation;
      this._dumpTrace(`kicked: ${this.lastError}`, snapshot);
      this._abortAuth(this.lastError);
      this._failTcpWaiters(this.lastError, 'KICKED');
      this._failLoginWaiters(this.lastError, 'KICKED');
      this._failSpawnWaiters(this.lastError, 'KICKED');
      if (kick.pauseRetries) {
        this.logger.error(`[${this.name}] automatic retries paused after ${kick.kind} kick; an explicit dashboard reconnect is required`);
      }
      if (kick.kind === 'movement') {
        // The server version is already validated before any login socket is
        // opened. Repeating "set MC_VERSION" here sent operators down the wrong
        // path; report the actual movement state instead.
        const movement = movementRetryVerdict((this.movementKickStrikes || 0) + 1);
        this.movementKickStrikes = movement.strikes;
        this.logger.warn(`[${this.name}] movement rejected at generation ${this.connection.generation} `
          + `(owner=${this._motion ? this._motion.owner : 'none'}, priority=${this._motion ? this._motion.priority : 'none'}, `
          + `version=${this.version}, strike=${movement.strikes}/${MOVEMENT_KICK_PAUSE_THRESHOLD}); this is not treated as a version guess`);
        if (movement.pause) {
          this.retryPaused = true;
          this.lastError = `movement rejected ${movement.strikes} consecutive times; automatic retries paused`;
          this.logger.error(`[${this.name}] movement stayed invalid after ${movement.strikes} sessions; automatic retries paused until an explicit reconnect`);
        }
      }
      // The lifecycle is already terminal and its end event is ignored by the
      // generation gate. Close the library client explicitly so a kicked bot
      // cannot keep timers or a half-open socket alive until reconnect.
      try { bot.quit('kicked'); } catch (_) { /* already gone */ }
    });
    bot.on('error', (err) => {
      if (!owns()) return;
      this._transportDead = true;
      this.lastError = this._redact(err.message);
      this._pendingConnectionError = { error: this.lastError, code: err.code || 'CONNECTION_ERROR', at: this.now() };
      this.logger.error(`[${this.name}] connection error${err.code ? ` (${err.code})` : ''}: ${this.lastError}`);
      this.connection.event('connection_error', `${err.code || ''} ${this.lastError}`.trim());
      this._captureDisconnectSnapshot(`connection error${err.code ? ` (${err.code})` : ''}: ${this.lastError}`);
      this._abortAuth(this.lastError);
      this._failTcpWaiters(this.lastError);
      this._failLoginWaiters(this.lastError);
      this._failSpawnWaiters(this.lastError);
    });
    if (bot._client && typeof bot._client.on === 'function') {
      const client = bot._client;
      const markTcp = () => {
        if (!owns() || this._tcpConnected) return;
        this._tcpConnected = true;
        this._tcpAt = this.now();
        this.stageTimings.tcpMs = this._tcpAt - (this.stageStartedAt.tcp || this.connectStartedAt);
        this.stageStartedAt.handshake = this._tcpAt;
        this.connection.setStage('handshake', { detail: 'TCP connected; sending handshake', timeoutMs: this.loginTimeoutMs });
        if (this.connection.state === STATES.TCP_CONNECTING) {
          this._transition(STATES.HANDSHAKING, 'TCP connected; handshake sent', { stage: 'handshake', timeoutMs: this.loginTimeoutMs });
        }
        this.connection.event('tcp_connected', `${this.host}:${this.port} in ${this.stageTimings.tcpMs}ms`);
        for (const waiter of [...this._tcpWaiters]) waiter.resolve({ ok: true, at: this._tcpAt, elapsedMs: this.stageTimings.tcpMs });
        this._tcpWaiters.clear();
      };
      const attachSocket = (socket) => {
        if (!owns()) return;
        if (!socket) return markTcp();
        this._lastInboundPacketAt = Date.now();
        this._installInboundYield(client);
        if (socket.readyState === 'open' || (socket.connecting === false && !socket.destroyed)) return markTcp();
        socket.once('connect', markTcp);
        socket.once('error', (err) => {
          if (!owns()) return;
          this._failTcpWaiters(`TCP socket error: ${err.message}`, 'TCP_ERROR');
        });
      };
      // `client.connect` fires when the library has created (or adopted) the
      // socket, after its DNS/SRV step. Actual TCP readiness is the socket's
      // own connect event. Attach both now and on the library event so a
      // synchronous stream adapter cannot race past us.
      client.once('connect', () => attachSocket(client.socket));
      if (client.socket) attachSocket(client.socket);
      client.on('start_configuration', () => {
        if (!owns()) return;
        this._configurationAt = this.now();
        this.stageTimings.handshakeMs = this._configurationAt - (this.stageStartedAt.handshake || this._tcpAt || this.connectStartedAt);
        this.stageStartedAt.configuration = this._configurationAt;
        this._stopClientTicker('re-entering configuration');
        if (this.connection.state === STATES.TCP_CONNECTING) this._transition(STATES.HANDSHAKING, 'configuration requested before connect event', { stage: 'handshake' });
        if (this.connection.state === STATES.HANDSHAKING) {
          this._transition(STATES.CONFIGURATION, 'server configuration exchange', { stage: 'configuration', timeoutMs: this.configurationTimeoutMs });
        }
        this._armLoginWaiters('configuration', this.configurationTimeoutMs);
        this.connection.event('start_configuration', 'configuration state entered');
      });
      client.on('finish_configuration', () => {
        if (!owns()) return;
        this.connection.event('finish_configuration', 'configuration acknowledged by the server');
        if (!this._clientTicker && String(client.state || '').toLowerCase() === 'play') this._startClientTicker();
      });
      client.on('set_ticking_state', (packet = {}) => {
        if (!owns()) return;
        // 26.1 names these fields tick_rate/is_frozen on the wire. Accept the
        // camelCase aliases too so older minecraft-data schemas work.
        const tickRate = packet.tick_rate ?? packet.tickRate;
        const isFrozen = packet.is_frozen ?? packet.isFrozen;
        this._serverTickingState = { tickRate, isFrozen };
        if (this._clientTicker) this._clientTicker.setTickingState({ tickRate, isFrozen });
        this.connection.event('set_ticking_state', `rate=${tickRate} frozen=${isFrozen}`);
      });
      client.on('step_tick', (packet = {}) => {
        if (!owns()) return;
        const steps = packet.tick_steps ?? packet.tickSteps ?? packet.steps ?? packet.ticks ?? 0;
        if (this._clientTicker) this._clientTicker.stepTicks(steps);
        this.connection.event('step_tick', `steps=${steps}`);
      });
      client.on('keep_alive', () => {
        if (!owns()) return;
        this._markEvent();
        const at = this.now();
        if (this._keepAlive.lastReceivedAt) {
          this._keepAlive.maxGapMs = Math.max(this._keepAlive.maxGapMs, at - this._keepAlive.lastReceivedAt);
        }
        this._keepAlive.received += 1;
        this._keepAlive.lastReceivedAt = at;
        this.connection.event('keep_alive', 'received; minecraft-protocol replies automatically');
        this.logger.debug(`[${this.name}] TRACE keep_alive received; minecraft-protocol replies automatically`);
      });
      client.on('position', (packet) => {
        if (!owns()) return;
        // Mineflayer's physics plugin has already applied this packet, including
        // the relative flags (the raw x/y/z fields are deltas when a flag is
        // set). Read the resulting entity, not the raw packet, or a small
        // relative correction becomes a wildly wrong anchor. The entity yaw and
        // pitch are radians; store them in the same units the re-anchor uses.
        this._captureServerPosition(packet);
        this.logger.debug(`[${this.name}] TRACE in position x=${packet.x} y=${packet.y} z=${packet.z} yaw=${packet.yaw} pitch=${packet.pitch} flags=${JSON.stringify(packet.flags)} teleportId=${packet.teleportId}`);
      });
      client.on('respawn', () => {
        if (!owns()) return;
        // Some servers emit a respawn packet during the initial join, after a
        // dimension change, or alongside a health correction even though the
        // bot never died. Treating that as a respawn printed "respawned" right
        // after "ready" and rewrote the session clock. A real death produces a
        // `death` event first, so only honour the packet when one was seen.
        // spawnAt resets every session, so a death from an earlier session can
        // never make a join-time respawn look real.
        const deathSinceSpawn = Boolean(this.spawnAt > 0 && this.lastDeath && this.lastDeath.at >= this.spawnAt);
        // This also happens while the password exchange is still pending; that
        // is still a join-time respawn, not a death, and must not print
        // "respawned" before the bot is even authenticated.
        if (this._spawnedThisSession && this.connection.state !== STATES.RESPAWNING && !deathSinceSpawn) {
          this.connection.event('respawn_ignored', 'respawn packet without a death; not treated as a respawn');
          this.logger.debug(`[${this.name}] TRACE in respawn without a death; ignored`);
          return;
        }
        this._respawnPacketSeen = true;
        this.connection.event('respawn', 'server respawn packet');
        if (this.passwordRequired && !this.authConfirmed) this._transition(STATES.AUTHENTICATING, 'respawn while authentication is pending', { stage: 'auth' });
        else this._transition(STATES.RESPAWNING, 'server respawn packet; waiting for spawn', { stage: 'spawn' });
        this.logger.debug(`[${this.name}] TRACE in respawn`);
      });
      client.on('update_health', (packet) => {
        if (owns()) this.logger.debug(`[${this.name}] TRACE in update_health health=${packet.health} food=${packet.food}`);
      });
      client.on('packet', (data, meta, buffer) => {
        if (!owns()) return;
        const now = Date.now();
        if (this._lastInboundPacketAt && now - this._lastInboundPacketAt >= 5000) {
          // Chunk streaming and a loaded server routinely produce 1-3 s gaps
          // during a join; warning at 1 s filled the log with a line per few
          // seconds for 5-byte keep-alive packets. Five seconds is a real
          // stall. Log the first one, then at most once a minute unless the
          // gap is catastrophic.
          const gap = now - this._lastInboundPacketAt;
          if (gap >= 15000 || !this._lastGapWarnAt || now - this._lastGapWarnAt >= 60000) {
            this._lastGapWarnAt = now;
            this.logger.warn(`[${this.name}] inbound packet gap ${gap}ms before ${meta && meta.name ? meta.name : 'unknown'} (${buffer ? buffer.length : 0} bytes)`);
          }
        }
        this._lastInboundPacketAt = now;
        this.lastInboundPacket = { name: meta && meta.name ? meta.name : null, at: now, bytes: buffer ? buffer.length : 0 };
        this._markEvent();
        if (!meta) return;
        if (['kick_disconnect', 'system_chat', 'player_loaded', 'start_configuration', 'login'].includes(meta.name)) {
          this.logger.debug(`[${this.name}] TRACE in packet ${meta.name} ${this._redact(JSON.stringify(data).slice(0, 600))}`);
        }
      });
    }
    bot.on('end', (reason) => {
      if (!owns()) return;
      this._transportDead = true;
      if (this.spawned && this.authenticated) this.lastSessionEndedAt = this.now();
      this._stopAntiAfk();
      this._stopClientTicker(`end: ${reason || 'end'}`);
      const detail = this.lastError && this.lastError !== reason ? `${reason || 'end'}: ${this.lastError}` : (reason || 'end');
      const snapshot = this._captureDisconnectSnapshot(`end: ${detail}`);
      if (!this.connection.terminal) {
        this.connection.close(this._redact(String(detail)));
      }
      this.logger.warn(`[${this.name}] disconnected: ${this._redact(detail)}`);
      if (!this.lastDisconnectDumped || this.lastDisconnectDumped !== snapshot.generation) {
        this.lastDisconnectDumped = snapshot.generation;
        this._dumpTrace(`end: ${detail}`, snapshot);
      }
      this._abortAuth(this.lastError || `connection closed (${reason || 'end'})`);
      this._failTcpWaiters(this.lastError || `connection closed (${reason || 'end'})`);
      this._failLoginWaiters(this.lastError || `connection closed (${reason || 'end'})`);
      this._failSpawnWaiters(this.lastError || `connection closed (${reason || 'end'})`);
    });
    bot.on('message', (message, position) => {
      if (this.bot !== bot) return;
      let text = '';
      try {
        text = message == null ? '' : message.toString();
      } catch (err) {
        this.logger.debug(`[${this.name}] TRACE chat message could not be formatted: ${err.message}`);
        return;
      }
      // position is mineflayer's own classification: 'chat' is another player
      // speaking, 'system'/'game_info' come from the server.
      this._ingestChatText(text, 'message', { position: position == null ? null : String(position) });
    });
  }

  /**
   * Convert every chat representation used by the supported protocol versions
   * into plain text. 1.20.3+ sends NBT components, while minecraft-protocol's
   * camelCase systemChat event already provides a JSON string. prismarine-chat
   * understands both; a decode failure is logged and never crashes the socket.
   */
  _chatTextFrom(payload) {
    if (payload == null) return '';
    const ChatMessage = this._getChatMessageClass();
    if (typeof payload === 'string') {
      if (!ChatMessage) return payload;
      try { return ChatMessage.fromNotch(payload).toString(); } catch (_) { return payload; }
    }
    if (!ChatMessage) return '';
    try {
      const message = ChatMessage.fromNotch(payload);
      return message ? message.toString() : '';
    } catch (err) {
      this.logger.debug(`[${this.name}] TRACE chat component could not be decoded: ${err.message}`);
      return '';
    }
  }

  _getChatMessageClass() {
    if (this._ChatMessage) return this._ChatMessage;
    const registry = this.bot && this.bot.registry;
    if (!registry) return null;
    try {
      this._ChatMessage = require('prismarine-chat')(registry);
    } catch (err) {
      this.logger.debug(`[${this.name}] TRACE prismarine-chat unavailable: ${err.message}`);
      this._ChatMessage = null;
    }
    return this._ChatMessage;
  }

  /**
   * True only for lines the server produced. Player chat, whispers and
   * profileless chat are shown and logged, but never parsed for authentication:
   * otherwise any player could fake a login prompt or a login confirmation.
   */
  _isServerChatSource(source, position = null) {
    if (source === 'profileless_chat' || source === 'player_chat' || source === 'chat') return false;
    if (position === 'chat' || position === 'player_chat') return false;
    return true;
  }

  _ingestChatText(text, source = 'message', meta = {}) {
    const raw = String(text == null ? '' : text);
    const plain = raw.replace(/\u00a7./g, '').trim();
    if (!plain) return false;
    const serverOrigin = this._isServerChatSource(source, meta && meta.position != null ? meta.position : null);
    const at = Date.now();
    if (this._lastChatIngest && this._lastChatIngest.text === plain && at - this._lastChatIngest.at < 25) return false;
    this._lastChatIngest = { text: plain, at };
    this._markEvent();
    const safe = this._redact(plain);
    // Every server authentication signal is classified once. A configured
    // profile waits for a genuine prompt before it sends a credential. With no
    // profile (the default) the prompt only raises a visible manual-auth state;
    // no password command is ever sent.
    const authText = serverOrigin
      ? classifyAuthText(plain, this.authProfile)
      : { kind: 'unknown', prompt: false, success: false, failure: false, text: plain, playerChat: true };
    if (authText.prompt) {
      const first = !this.authPromptSeen;
      this.authPromptSeen = true;
      this.authPrompt = safe.slice(0, 240);
      this.authPromptAt = at;
      for (const waiter of [...this.authChallengeWaiters]) waiter.onPrompt(authText);
      this.authChallengeWaiters.clear();
      if (!this.authCommandsEnabled) {
        this.authRequiredManual = true;
        this.authenticated = false;
        this.lastError = `manual authentication required by the server: ${this.authPrompt}`;
        if (first) this.logger.warn(`[${this.name}] AUTH_REQUIRED_MANUAL: ${this.authPrompt}; no auth profile is enabled and the session stays connected`);
      } else if (first) {
        this.logger.info(`[${this.name}] AUTH_CHALLENGE_DETECTED (${this.authProfile.id}): ${this.authPrompt}`);
      }
    } else if (authText.kind === 'failure' && !this.authCommandsEnabled) {
      // A wrong-password line is diagnostic even when no profile is active.
      // It never causes a reconnect loop.
      this.lastError = `server reported an authentication problem: ${safe.slice(0, 240)}`;
    }
    if (this.name && plain.includes(this.name) && /(slain|killed|shot|blown up|burned|burn|drowned|fell|withered|starved|suffocat|died|death|magic|fireball|pummeled|impaled|stung|frozen)/i.test(plain)) {
      this.lastDeathMessage = plain.slice(0, 240);
    }
    this.logger.debug(`[${this.name}] TRACE chat (${source}): ${safe}`);
    // During the password exchange every server line is operationally useful:
    // AuthMe normally answers in system chat, and the old debug-only trace hid
    // the exact reason a confirmation never matched. Keep it bounded.
    if (this._authWaiters.size > 0 && this._authChatSeen < 10) {
      this._authChatSeen += 1;
      this.logger.info(`[${this.name}] AUTH CHAT (${source}): ${safe}`);
    }
    // Only the redacted text is retained. Auth listeners still receive the
    // raw chat line locally so login confirmation parsing keeps working.
    this._chatLog.push({ at, text: safe });
    if (this._chatLog.length > 200) this._chatLog.shift();
    for (const listener of [...this._chatListeners]) {
      try { listener(raw, { source, serverOrigin, at }); } catch (err) {
        this.logger.debug(`[${this.name}] TRACE chat listener failed: ${err.message}`);
      }
    }
    return true;
  }

  /**
   * Mineflayer reads minecraft-protocol's camelCase systemChat event. Attach
   * our own listeners first and also read the raw system_chat/profileless_chat
   * packets, so a library-side formatting change cannot silently swallow the
   * server's login confirmation. Duplicate lines are collapsed by
   * _ingestChatText, not by discarding the protocol fallback.
   */
  _installChatCompat(bot) {
    const client = bot && bot._client;
    if (!client || typeof client.on !== 'function') return false;
    const deliver = (payload, source) => {
      if (this.bot !== bot) return;
      const text = this._chatTextFrom(payload);
      if (text) this._ingestChatText(text, source);
    };
    const attach = (event, handler) => {
      if (typeof client.prependListener === 'function') client.prependListener(event, handler);
      else client.on(event, handler);
    };
    attach('systemChat', (data) => {
      if (data && data.formattedMessage != null) deliver(data.formattedMessage, 'systemChat');
    });
    attach('system_chat', (data) => {
      if (data && data.content != null) deliver(data.content, 'system_chat');
    });
    attach('profileless_chat', (data) => {
      if (data && data.message != null) deliver(data.message, 'profileless_chat');
    });
    return true;
  }

  /**
   * A compact, real snapshot of the death environment. Block reads are bounded
   * and best-effort: a failed read is absent evidence, never an invented cause.
   */
  _captureEnvironment() {
    const position = this.position;
    if (!position || typeof this.getBlock !== 'function') {
      return { blocks: null, hazards: [], flags: { onGround: this.onGround ?? null, oxygen: this.oxygen ?? null } };
    }
    const blockAt = (dx, dy, dz) => {
      try {
        const block = this.getBlock({ x: Math.floor(position.x) + dx, y: Math.floor(position.y) + dy, z: Math.floor(position.z) + dz });
        return block && block.name ? String(block.name).replace(/^minecraft:/, '') : null;
      } catch (_) { return null; }
    };
    const blocks = {
      feet: blockAt(0, 0, 0),
      head: blockAt(0, 1, 0),
      below: blockAt(0, -1, 0)
    };
    const names = Object.values(blocks).filter(Boolean);
    const hazards = [];
    if (names.some((name) => name.includes('lava'))) hazards.push('lava');
    if (names.some((name) => name === 'fire' || name === 'soul_fire')) hazards.push('fire');
    if (names.some((name) => name.includes('water'))) hazards.push('water');
    if (blocks.head && !/(air|water|grass|fern|flower|torch|sign|vine)/.test(blocks.head)) hazards.push('suffocation');
    if (this.onGround === false) hazards.push('falling');
    return {
      blocks,
      hazards,
      flags: {
        onGround: this.onGround ?? null,
        oxygen: this.oxygen ?? null,
        food: this.food ?? null,
        saturation: this.saturation ?? null,
        health: this.health ?? null,
        onFire: Boolean(this.onFire),
        inLava: Boolean(this.inLava)
      }
    };
  }

  _equipmentSummary() {
    const worn = [];
    const slots = this.bot && this.bot.inventory && this.bot.inventory.slots;
    if (slots) {
      for (const [slot, label] of [[5, 'head'], [6, 'torso'], [7, 'legs'], [8, 'feet']]) {
        if (slots[slot] && slots[slot].name) worn.push({ slot: label, item: slots[slot].name, durability: this.itemMeta?.[slots[slot].name]?.durability ?? null });
      }
    }
    return {
      held: this.equipment?.heldItem || this.heldItem || null,
      offhand: typeof this.getOffhand === 'function' ? this.getOffhand() : null,
      armor: worn,
      toolTiers: {
        pickaxe: this.equipment?.pickaxe ?? null,
        axe: this.equipment?.axe ?? null,
        shovel: this.equipment?.shovel ?? null,
        sword: this.equipment?.sword ?? null
      }
    };
  }

  /**
   * Ask for a respawn when the server leaves the bot on the death screen.
   * Bounded to two attempts; a live spawn event cancels the timer.
   */
  _scheduleRespawn(delayMs = 1500) {
    if (this._respawnTimer) clearTimeout(this._respawnTimer);
    this._respawnTimer = setTimeout(async () => {
      this._respawnTimer = null;
      if (!this.bot || !this.connected || this.health > 0 || this.spawned && this.lastSpawn && this.lastSpawn.at > (this.lastDeath?.at || 0)) return;
      if (this.respawnAttempts >= 2) {
        this.logger.warn(`[${this.name}] still dead after ${this.respawnAttempts} respawn requests; waiting for the server`);
        return;
      }
      this.respawnAttempts++;
      this.lastRespawnAt = Date.now();
      try {
        const result = await this.respawn();
        this.logger.info(`[${this.name}] requested respawn (attempt ${this.respawnAttempts})${result.ok === false ? `: ${result.error}` : ''}`);
      } catch (err) {
        this.logger.warn(`[${this.name}] respawn request failed: ${err.message}`);
      }
      if (this.health <= 0 && this.respawnAttempts < 2) this._scheduleRespawn(3000);
    }, delayMs);
    if (this._respawnTimer.unref) this._respawnTimer.unref();
  }

  _formatKickReason(reason) {
    if (typeof reason === 'string') return reason;
    const parts = [];
    const visit = (node) => {
      if (!node) return;
      if (typeof node === 'string') { parts.push(node); return; }
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (typeof node !== 'object') return;
      if (typeof node.text === 'string') parts.push(node.text);
      if (node.extra !== undefined) visit(node.extra);
      if (node.value !== undefined) visit(node.value);
    };
    visit(reason);
    const text = parts.join('').trim();
    return text || JSON.stringify(reason);
  }

  _vec(position) {
    if (!position) return { ...this.position };
    return { x: Number(position.x.toFixed(3)), y: Number(position.y.toFixed(3)), z: Number(position.z.toFixed(3)) };
  }

  waitForLogin({ timeoutMs = this.loginTimeoutMs, configurationTimeoutMs = this.configurationTimeoutMs } = {}) {
    if (this.loginAt) return Promise.resolve({ ok: true, already: true, loginAt: this.loginAt });
    if (this._pendingConnectionError) {
      return Promise.resolve({ ok: false, code: this._pendingConnectionError.code, error: this._pendingConnectionError.error, stage: this.connection.stage });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let stage = this.connection.state === STATES.CONFIGURATION ? 'configuration' : 'handshake';
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._loginWaiters.delete(waiter);
        resolve(value);
      };
      const arm = (nextStage, budget) => {
        if (settled) return;
        if (nextStage) stage = nextStage;
        clearTimeout(timer);
        const at = this.now();
        timer = setTimeout(() => {
          finish({
            ok: false,
            code: stage === 'configuration' ? 'CONFIGURATION_TIMEOUT' : 'LOGIN_TIMEOUT',
            error: `timed out after ${budget}ms in ${stage} stage waiting for protocol login`,
            stage,
            elapsedMs: this.now() - at
          });
        }, budget);
      };
      const waiter = {
        stage,
        resolve: finish,
        arm: (nextStage, budget = configurationTimeoutMs) => arm(nextStage, budget)
      };
      this._loginWaiters.add(waiter);
      arm(stage, timeoutMs);
    });
  }

  waitForSpawn({ timeoutMs = this.spawnTimeoutMs } = {}) {
    // A password-required bot is spawned but not *ready* until /login is
    // confirmed. The spawn event can arrive before this waiter is registered
    // (the login waiter resolves in the same turn), so checking `ready` here
    // made the adapter wait the whole spawn timeout despite a valid spawn.
    if (this._spawnedThisSession && this.spawned) {
      return Promise.resolve({ ok: true, spawned: true, authenticated: this.authenticated });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._spawnWaiters.delete(waiter);
        resolve(value);
      };
      const waiter = { resolve: finish };
      const startedAt = this.now();
      const arm = () => {
        timer = setTimeout(() => {
          this.lastError = this.lastError || 'timed out waiting for spawn';
          finish({
            ok: false,
            code: 'SPAWN_TIMEOUT',
            error: `timed out after ${timeoutMs}ms waiting for spawn`,
            stage: 'spawn',
            elapsedMs: this.now() - startedAt,
            spawned: this.spawned,
            authenticated: this.authenticated
          });
        }, timeoutMs);
      };
      this._spawnWaiters.add(waiter);
      arm();
    });
  }

  /** Wait for a real server auth prompt; never assume one exists. */
  _waitForAuthChallenge(timeoutMs = this.authTimeoutMs) {
    if (this.authPromptSeen) return Promise.resolve({ ok: true, seen: true });
    if (!this.authCommandsEnabled) return Promise.resolve({ ok: false, seen: false, code: 'AUTH_DISABLED' });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.authChallengeWaiters.delete(waiter);
        resolve(value);
      };
      const onPrompt = () => finish({ ok: true, seen: true, prompt: this.authPrompt });
      const onAbort = (failure) => finish({ ...failure, seen: false });
      const waiter = { onPrompt, abort: onAbort };
      this.authChallengeWaiters.add(waiter);
      const timer = setTimeout(() => finish({
        ok: false,
        seen: false,
        code: 'AUTH_PROMPT_TIMEOUT',
        error: `no ${this.authProfile.label} authentication prompt was observed within ${timeoutMs}ms; no password was sent`
      }), Math.max(250, timeoutMs));
    });
  }

  /**
   * Send an auth command and wait for the server's chat confirmation.
   *
   * The command is re-sent at bounded intervals inside the same timeout
   * budget. A single write can be lost while the server is still attaching
   * the player to its auth plugin, and merely waiting longer cannot recover
   * that. The timeout is not extended: the total wait remains authTimeoutMs.
   */
  _sendAuthCommand(command, kind) {
    if (!this.authCommandsEnabled) {
      return Promise.resolve({
        ok: false,
        code: 'AUTH_DISABLED',
        kind,
        error: 'automatic /login and /register are disabled; authentication must be performed manually'
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      let retryTimer;
      let attempts = 0;
      let lastChat = '';
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (retryTimer) clearInterval(retryTimer);
        off();
        this._authWaiters.delete(finish);
        resolve(value);
      };
      const off = this.onChat((text, meta) => {
        // Only the server can confirm or reject a login attempt. Listeners
        // called directly (tests, operator tools) keep the old behaviour; the
        // protocol path marks player chat explicitly.
        if (meta && meta.serverOrigin === false) return;
        const clean = String(text || '').replace(/\u00a7./g, '').trim();
        if (!clean) return;
        // The server may echo the submitted command; never carry a raw
        // password into the timeout error or the disconnect snapshot.
        const safe = this._redact(clean);
        lastChat = safe.slice(0, 240);
        const verdict = classifyAuthText(clean, this.authProfile);
        if (verdict.success) finish({ ok: true, kind, message: safe, alreadyRegistered: verdict.alreadyRegistered });
        else if (verdict.failure || verdict.notRegistered) finish({ ok: false, error: safe, kind, code: verdict.notRegistered ? 'AUTH_NOT_REGISTERED' : 'AUTH_REJECTED' });
      });
      this._authWaiters.add(finish);
      this._authChatSeen = 0;
      this.authAttempts = 0;
      const send = () => {
        if (settled) return;
        attempts += 1;
        this.authAttempts = attempts;
        this.logger.info(`[${this.name}] auth ${kind}: sending command (password hidden, attempt ${attempts}/${Math.max(1, Number(this.authProfile.maxAttempts) || 1)}, timeout=${this.authTimeoutMs}ms)`);
        try {
          const client = this.bot && this.bot._client;
          let sent;
          // In production use the protocol client directly. Mineflayer's chat
          // wrapper queues the write behind a promise chain, so a missing or
          // throwing client.chat() becomes an unhandled rejection and looks
          // exactly like "the server never answered". Injected test adapters
          // still use their bot.chat() stub.
          if (!this._createBot && client && typeof client.chat === 'function') {
            sent = client.chat(command);
          } else if (this.bot && typeof this.bot.chat === 'function') {
            // Injected adapters and pre-play-state clients use the wrapper.
            sent = this.bot.chat(command);
          } else {
            throw new Error('bot has no chat()');
          }
          if (sent && typeof sent.catch === 'function') {
            sent.catch((err) => finish({ ok: false, code: 'AUTH_SEND_FAILED', error: err.message, kind, attempts }));
          }
        } catch (err) {
          finish({ ok: false, code: 'AUTH_SEND_FAILED', error: err.message, kind, attempts });
        }
      };
      timer = setTimeout(() => finish({
        ok: false,
        code: 'AUTH_TIMEOUT',
        kind,
        attempts,
        error: `timed out after ${this.authTimeoutMs}ms waiting for ${kind} confirmation from the server`
          + (lastChat ? ` (last server chat: ${lastChat})` : ' (no chat reply was received)')
      }), this.authTimeoutMs);
      const maxAttempts = Math.max(1, Number(this.authProfile.maxAttempts) || 1);
      const configuredRetry = Number(this.authProfile.retryDelayMs) || 4000;
      const retryEveryMs = Math.max(250, Math.min(configuredRetry, Math.floor(this.authTimeoutMs / 3)));
      send();
      // Bounded retries only. A server lockout is worse than a failed login,
      // so the password is never re-sent indefinitely inside one timeout.
      if (!settled && maxAttempts > 1 && retryEveryMs < this.authTimeoutMs) {
        retryTimer = setInterval(() => {
          if (settled) return;
          if (attempts >= maxAttempts) {
            clearInterval(retryTimer);
            retryTimer = null;
            return;
          }
          send();
        }, retryEveryMs);
      }
    });
  }

  async _handleLoginCommands() {
    if (!this.authCommandsEnabled) {
      if (this.authProfile.id === 'manual') {
        this.authenticated = false;
        this.authRequiredManual = true;
        this.lastError = this.lastError || 'manual authentication required; no command will be sent';
        return { ok: true, required: true, pending: true, manual: true, mode: this.authProfile.id };
      }
      // No password exchange is attempted in either direction. A spawned
      // session is considered accepted by the server; if it later prints a
      // manual-auth prompt, _ingestChatText raises AUTH_REQUIRED_MANUAL.
      this.authenticated = true;
      return { ok: true, required: false, mode: 'disabled' };
    }
    if (!this.passwordRequired) {
      this.authenticated = true;
      return { ok: true, required: false };
    }
    if (!this.bot || !this.connected || !this.spawned) return { ok: false, code: 'AUTH_DISCONNECTED', error: 'cannot authenticate before spawn' };
    if (this.authProfile.requireChallenge && !this.authPromptSeen) {
      this.logger.info(`[${this.name}] auth ${this.authProfile.id}: waiting for the server challenge; no password sent yet`);
      const challenge = await this._waitForAuthChallenge(this.authTimeoutMs);
      if (!challenge.ok) return { ok: false, ...challenge };
    }
    if (!this.loginPassword && !this.registerPassword) {
      return { ok: false, code: 'AUTH_MISSING_CREDENTIAL', kind: 'login', error: `profile ${this.authProfile.id} requires a per-bot credential, but none is configured` };
    }
    if (this.loginPassword && !/\{password\}/.test(this.authProfile.loginTemplate)) {
      return { ok: false, code: 'AUTH_CONFIG', error: 'login template must contain {password}', kind: 'login' };
    }
    if (this.registerPassword && !/\{password\}/.test(this.authProfile.registerTemplate)) {
      return { ok: false, code: 'AUTH_CONFIG', error: 'register template must contain {password}', kind: 'register' };
    }
    this._authChatSeen = 0;
    // Freeze movement until the password is accepted. physicsEnabled alone is
    // not enough: mineflayer's updatePosition() keeps sending packets.
    this._lockMovement();
    if (this.bot.clearControlStates) this.bot.clearControlStates();
    this.bot.physicsEnabled = false;
    await sleep(this.authDelayMs);
    if (!this.connected || !this.spawned) return { ok: false, code: 'AUTH_DISCONNECTED', error: this.lastError || 'disconnected before password authentication' };

    let registered = false;
    // Existing accounts are login-only. Registration is opt-in because every
    // bot already has an account; /register only earns "already registered".
    if (this.registerPassword && this.registerOnFirstJoin && !this.hasRegistered) {
      this.logger.info(`[${this.name}] first join: sending /register (password hidden)`);
      const command = buildAuthCommand(this.authProfile.registerTemplate, this.registerPassword);
      const result = await this._sendAuthCommand(command, 'register');
      if (!result.ok) return result;
      this.hasRegistered = true;
      registered = !result.alreadyRegistered;
      if (result.alreadyRegistered && !this.loginPassword) {
        return { ok: false, error: 'account is already registered; set MC_LOGIN_PASSWORD', kind: 'register' };
      }
    } else if (this.registerPassword && this.hasRegistered && !this.loginPassword) {
      return { ok: false, error: 'account is already registered; set MC_LOGIN_PASSWORD for reconnects', kind: 'login' };
    }
    if (!this.connected || !this.spawned) return { ok: false, code: 'AUTH_DISCONNECTED', error: this.lastError || 'disconnected before password authentication' };
    if (!this.loginPassword) {
      return { ok: false, error: 'no login password configured; set MC_LOGIN_PASSWORD', kind: 'login' };
    }
    if (this.loginPassword) {
      const command = buildAuthCommand(this.authProfile.loginTemplate, this.loginPassword);
      let result = await this._sendAuthCommand(command, 'login');
      // Existing accounts are login-only. A brand-new account (or one that was
      // never created) answers "You are not registered."; create it once and
      // retry the login instead of retrying forever.
      if (!result.ok && this.authRegistrationEnabled && this.registerPassword && /not registered|please register|register first/i.test(result.error || '')) {
        this.logger.info(`[${this.name}] login says not registered; sending /register once, then /login`);
        const registerCommand = buildAuthCommand(this.authProfile.registerTemplate, this.registerPassword);
        const created = await this._sendAuthCommand(registerCommand, 'register');
        if (!created.ok) return created;
        this.hasRegistered = true;
        registered = !created.alreadyRegistered;
        result = await this._sendAuthCommand(command, 'login');
      }
      if (!result.ok) return result;
    }
    if (!this.connected || !this.spawned) return { ok: false, code: 'AUTH_DISCONNECTED', error: this.lastError || 'disconnected before password confirmation' };
    this.authenticated = true;
    this.authConfirmed = true;
    this.lastError = null;
    this.kickKind = null;
    if (this.connection.state === STATES.AUTHENTICATING) {
      this._transition(STATES.READY, 'password authentication confirmed', { stage: 'ready' });
    }
    // Report the confirmation before releasing the held movement packets: the
    // previous order made the log read as if movement was released first.
    this.logger.info(`[${this.name}] password authentication confirmed${registered ? ' (registered)' : ''}`);
    this._unlockMovement();
    if (this.bot) this.bot.physicsEnabled = true;
    return { ok: true, required: true, registered };
  }

  // The server's own player list is independent evidence of presence. A bot
  // whose entity has not reached READY yet can still be listed by the server;
  // that must never be rendered as "offline".
  get entity() { return this.bot ? this.bot.entity : null; }

  get players() { return this.bot && this.bot.players ? this.bot.players : null; }

  /** Mineflayer's game/dimension facts, without exposing the socket itself. */
  get game() { return this.bot && this.bot.game ? this.bot.game : null; }

  get worldRevision() { return Number(this._worldRevision) || 0; }

  _recordWorldChange(kind, detail = null) {
    this._worldRevision += 1;
    this._worldEvents.push({ at: this.now(), revision: this._worldRevision, kind, detail });
    if (this._worldEvents.length > 64) this._worldEvents.shift();
  }

  _rememberChunk(cx, cz, loaded, source = 'event') {
    const key = `${cx},${cz}`;
    this._chunkStates.delete(key);
    this._chunkStates.set(key, {
      x: cx, z: cz, loaded: Boolean(loaded), source,
      dimension: this.dimension || 'overworld', observedAt: this.now()
    });
    while (this._chunkStates.size > 2048) this._chunkStates.delete(this._chunkStates.keys().next().value);
  }

  /** Chunk load/unload truth for the live viewer. */
  chunkStateAt(x, z) {
    const cx = Math.floor(Number(x) / 16);
    const cz = Math.floor(Number(z) / 16);
    if (!Number.isFinite(cx) || !Number.isFinite(cz)) return { x: 0, z: 0, loaded: false, source: 'invalid', dimension: this.dimension };
    const key = `${cx},${cz}`;
    const remembered = this._chunkStates.get(key);
    let column = null;
    try {
      if (this.bot && this.bot.world && typeof this.bot.world.getColumn === 'function') column = this.bot.world.getColumn(cx, cz);
    } catch (_) { column = null; }
    const loaded = Boolean(column) || Boolean(remembered && remembered.loaded);
    return {
      x: cx, z: cz, loaded,
      source: remembered ? remembered.source : (column ? 'column' : 'unobserved'),
      dimension: this.dimension || 'overworld',
      observedAt: remembered ? remembered.observedAt : (column ? this.now() : null)
    };
  }

  get serverPlayerListed() {
    if (this.bot && this.bot.players && this.bot.players[this.name]) return true;
    return Boolean(this.bot && this.bot.entity);
  }

  // ------------------------------------------------------------------
  // World access
  // ------------------------------------------------------------------
  get world() { return this.worldView || (this.worldView = this._makeWorldView()); }

  set world(value) { this.worldView = value; }

  _makeWorldView() {
    const self = this;
    return {
      indexedSearch: true,
      getBlock(pos) {
        const block = self._blockAt(pos);
        return block ? { name: block.name, position: { ...pos } } : { name: 'air', position: { ...pos } };
      },
      setBlock() { throw new Error('RealBot cannot set blocks directly; use placeBlock'); },
      surfaceY(x, z, from = 320) {
        for (let y = from; y > -64; y--) {
          const block = self.bot.blockAt(self._vec3(x, y, z));
          if (block && block.boundingBox !== 'empty') return y + 1;
        }
        return 63;
      },
      /**
       * Name-only lookup. Building a full block object (properties, state id)
       * for every position is what made a dashboard scan of a 25³ cube take
       * seconds on the live server.
       */
      blockNameAt(x, y, z) {
        // Read the section palette directly. `blockAt` creates a Block object
        // with properties and a state id for every coordinate; a bounded
        // viewer scan performs tens of thousands of reads and the shared
        // 4,000-entry block cache would thrash. This path is read-only and
        // returns null for an unloaded chunk instead of inventing air.
        const bx = Math.floor(Number(x));
        const by = Math.floor(Number(y));
        const bz = Math.floor(Number(z));
        if (![bx, by, bz].every(Number.isFinite)) return null;
        try {
          const world = self.bot && self.bot.world;
          if (world && typeof world.getColumn === 'function') {
            const column = world.getColumn(Math.floor(bx / 16), Math.floor(bz / 16));
            if (!column) return null;
            if (typeof column.getBlockStateId === 'function') {
              // A loaded column can still have an absent section (for example a
              // height-limited world or a partially streamed 1.18 chunk).
              // prismarine-chunk reports state 0 for that case, which is
              // indistinguishable from air, so check the section first and
              // return null (unknown) rather than inventing air.
              const minY = Number.isFinite(Number(column.minY)) ? Number(column.minY) : 0;
              const section = Array.isArray(column.sections) ? column.sections[(by - minY) >> 4] : null;
              if (!section) return null;
              const stateId = column.getBlockStateId({ x: bx & 15, y: by, z: bz & 15 });
              const definition = self.bot.registry && self.bot.registry.blocksByStateId
                ? self.bot.registry.blocksByStateId[stateId]
                : null;
              if (definition) return definition.name;
              return null;
            }
          }
        } catch (_) { return null; }
        const block = self._blockAt({ x: bx, y: by, z: bz });
        return block ? block.name : null;
      },
      /**
       * Indexed search backed by Mineflayer's section palette skip. The old
       * fallback constructed one block object per position in the cube.
       * Returns null when the API is unavailable so the caller can fall back
       * to its own bounded scan.
       */
      findBlocks(names, near, radius, limit, yFrom = null, yTo = null) {
        if (!self.bot || !self.bot.entity || typeof self.bot.findBlocks !== 'function') return null;
        const wanted = new Set(Array.isArray(names) ? names : [names]);
        const registry = self.bot.registry && self.bot.registry.blocksByName;
        if (!registry || !wanted.size) return [];
        const ids = [];
        for (const name of wanted) {
          const definition = registry[name];
          if (definition && Number.isFinite(definition.id)) ids.push(definition.id);
        }
        if (!ids.length) return [];
        let positions;
        try {
          positions = self.bot.findBlocks({
            point: self._vec3(Math.floor(near.x), Math.floor(near.y), Math.floor(near.z)),
            matching: ids,
            maxDistance: Math.max(1, radius),
            count: Math.max(1, limit)
          });
        } catch (_) {
          return null;
        }
        if (!Array.isArray(positions)) return null;
        return positions
          .filter((position) => position && (yFrom === null || position.y >= yFrom) && (yTo === null || position.y <= yTo))
          .map((position) => {
            const block = self._blockAt(position);
            if (!block || !wanted.has(block.name)) return null;
            return { x: position.x, y: position.y, z: position.z, name: block.name };
          })
          .filter(Boolean);
      },
      get entities() { return self.entities; },
      get time() { return self.time.timeOfDay; },
      setTime() { throw new Error('cannot set world time'); }
    };
  }

  _vec3(x, y, z) {
    const Vec3 = (this._mineflayer && this._mineflayer.Vec3) || (this._createBot && this._createBot.Vec3);
    if (Vec3) return new Vec3(x, y, z);
    const vec3 = require('vec3');
    return vec3(x, y, z);
  }

  _blockAt(pos) {
    if (!this.bot || !this.bot.world || !this.bot.entity) return null;
    if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y)) || !Number.isFinite(Number(pos.z))) return null;
    // Mineflayer addresses blocks on the integer grid. The cache must use the
    // same normalized key: a controller asking for {x: 12.7, y: 64.2} and one
    // asking for {x: 12, y: 64} are reading the same block. The old raw key let
    // both entries coexist, so invalidating one never invalidated the other.
    const x = Math.floor(Number(pos.x));
    const y = Math.floor(Number(pos.y));
    const z = Math.floor(Number(pos.z));
    const k = `${x},${y},${z}`;
    if (this._blockCache.has(k)) return this._blockCache.get(k);
    let block = null;
    try { block = this.bot.blockAt(this._vec3(x, y, z)); } catch (_) { block = null; }
    // A missing chunk or a transient world-read failure is unknown, not air.
    // Never cache null: the chunk can load a tick later, and the old cache kept
    // returning that first miss for the rest of the session.
    if (!block) return null;
    if (this._blockCache.size > 4000) this._blockCache.clear();
    this._blockCache.set(k, block);
    return block;
  }

  _invalidateBlock(pos) {
    if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y)) || !Number.isFinite(Number(pos.z))) return false;
    return this._blockCache.delete(`${Math.floor(Number(pos.x))},${Math.floor(Number(pos.y))},${Math.floor(Number(pos.z))}`);
  }

  _invalidateColumn(point) {
    if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.z))) {
      this._blockCache.clear();
      return;
    }
    const cx = Math.floor(Number(point.x) / 16);
    const cz = Math.floor(Number(point.z) / 16);
    for (const key of [...this._blockCache.keys()]) {
      const [x, , z] = key.split(',').map(Number);
      if (Math.floor(x / 16) === cx && Math.floor(z / 16) === cz) this._blockCache.delete(key);
    }
  }

  /** Wait briefly for the server's block update, then return the last read. */
  async _waitForBlock(pos, predicate, timeoutMs = 750) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    let block = null;
    for (;;) {
      this._invalidateBlock(pos);
      block = this._blockAt(pos);
      if (predicate(block)) return block;
      if (Date.now() >= deadline) return block;
      await sleep(75);
    }
  }

  getBlock(pos) {
    if (!pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y)) || !Number.isFinite(Number(pos.z))) {
      return { name: 'unloaded', properties: {}, position: null };
    }
    const block = this._blockAt(pos);
    // An unloaded chunk is unknown, not air. Reporting it as air would let a
    // build engine plan placements against terrain it has never seen.
    if (!block) return { name: 'unloaded', properties: {}, position: { x: pos.x, y: pos.y, z: pos.z } };
    let properties = {};
    try {
      if (typeof block.getProperties === 'function') properties = block.getProperties() || {};
      else if (block.properties) properties = { ...block.properties };
    } catch (err) { properties = {}; }
    let stateId = null;
    try { if (typeof block.getStateId === 'function') stateId = block.getStateId(); } catch (err) { stateId = null; }
    return { name: block.name, properties, stateId, position: { x: pos.x, y: pos.y, z: pos.z } };
  }

  get entities() {
    if (!this.bot) return [];
    const out = [];
    for (const entity of Object.values(this.bot.entities || {})) {
      if (!entity || entity === this.bot.entity || !entity.position) continue;
      out.push({
        id: entity.id,
        name: entity.name || entity.username || 'unknown',
        username: entity.username,
        type: entity.type,
        kind: entity.kind,
        hostile: Boolean(entity.username ? false : HOSTILE.has(entity.name)),
        position: this._vec(entity.position),
        health: entity.health
      });
    }
    return out;
  }

  get time() {
    const timeOfDay = this.bot?.time?.timeOfDay ?? 0;
    return { timeOfDay, day: this.bot?.time?.day ?? 1 };
  }

  entitiesNear(radius = 16, position = this.position) {
    return this.entities
      .filter((entity) => entity.alive !== false && entity.position && distance(entity.position, position) <= radius)
      .map((entity) => ({
        id: entity.id,
        type: entity.type,
        kind: entity.kind,
        name: entity.name || entity.username || entity.type,
        username: entity.username,
        position: { ...entity.position },
        velocity: entity.velocity ? { x: Number(entity.velocity.x) || 0, y: Number(entity.velocity.y) || 0, z: Number(entity.velocity.z) || 0 } : null,
        vehicle: entity.vehicle ? { id: entity.vehicle.id, name: entity.vehicle.name || entity.vehicle.type || null, type: entity.vehicle.type || null } : null,
        passengers: Array.isArray(entity.passengers) ? entity.passengers.map((passenger) => passenger && passenger.id).filter((id) => id !== undefined) : [],
        health: entity.health,
        hostile: Boolean(entity.hostile),
        blocking: Boolean(entity.usingItem || entity.blocking),
        equipment: Array.isArray(entity.equipment) ? entity.equipment.filter(Boolean).map((item) => item.name || item) : [],
        heldItem: entity.heldItem ? (entity.heldItem.name || entity.heldItem) : null
      }));
  }

  threatsNear(position = this.position, radius = 8) {
    return this.entitiesNear(radius, position).filter((entity) => entity.hostile).length;
  }

  nearestThreat(position = this.position) {
    const list = this.entitiesNear(24, position).filter((entity) => entity.hostile);
    if (!list.length) return null;
    return list.sort((a, b) => distance(a.position, position) - distance(b.position, position))[0];
  }

  _assertReady() {
    if (!this.ready) {
      const error = `bot ${this.name} is not ready (connected=${this.connected}, authenticated=${this.authenticated}, spawned=${this.spawned})`;
      return { ok: false, error };
    }
    return null;
  }

  // ------------------------------------------------------------------
  // Inventory
  // ------------------------------------------------------------------
  /**
   * Item enchantments as `{ name: level }`.
   *
   * prismarine-item returns an array of `{ name, lvl }` for the NBT-era
   * versions and a component map (`{ 'minecraft:sharpness': 2 }`) for 1.21+
   * where enchantments are data components, not a list. The old code iterated
   * the value directly, so the component map threw "object is not iterable"
   * during the spawn inventory sync on 1.21.2 and took the process down with it.
   */
  _enchantMap(item) {
    const raw = item ? item.enchants : null;
    const out = {};
    const put = (name, level) => {
      const key = typeof name === 'string' ? name.replace(/^minecraft:/, '') : null;
      if (!key) return;
      const value = Number(level);
      out[key] = Number.isFinite(value) && value > 0 ? value : (out[key] || 1);
    };
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!entry) continue;
        const name = typeof entry.name === 'string' ? entry.name : entry.name && entry.name.name;
        put(name, entry.lvl !== undefined ? entry.lvl : entry.level);
      }
      return out;
    }
    if (raw && typeof raw === 'object') {
      for (const [name, value] of Object.entries(raw)) {
        put(name, value && typeof value === 'object' ? (value.level !== undefined ? value.level : value.lvl) : value);
      }
    }
    return out;
  }

  _potionEffect(item) {
    if (!item || !/potion$/.test(String(item.name || ''))) return null;
    const nbt = item.nbt && (item.nbt.value || item.nbt);
    const raw = nbt && (nbt.Potion || nbt.potion);
    const value = raw && typeof raw === 'object' ? (raw.value ?? raw) : raw;
    return value ? String(value).replace(/^minecraft:/, '') : null;
  }

  /**
   * Mineflayer knows the real slot layout. The aggregate inventory map cannot
   * distinguish one full stack from two partial ones, so use the window slots
   * when they are available (9..44 are the 36 storage slots).
   */
  isInventoryFull(limit = 36) {
    const slots = this.bot && this.bot.inventory ? this.bot.inventory.slots : null;
    if (Array.isArray(slots)) {
      let used = 0;
      for (let i = 9; i < 45; i++) if (slots[i]) used++;
      if (used > 0) return used >= limit;
    }
    return super.isInventoryFull(limit);
  }

  inventorySlots(capacity = 36) {
    const slots = this.bot && this.bot.inventory ? this.bot.inventory.slots : null;
    if (Array.isArray(slots)) {
      let used = 0;
      for (let i = 9; i < 45; i++) if (slots[i]) used++;
      return { used, free: Math.max(0, capacity - used), capacity, overflow: Math.max(0, used - capacity) };
    }
    return super.inventorySlots(capacity);
  }

  /**
   * Inventory sync runs inside mineflayer event handlers (spawn, window open,
   * item updates) where a throw is uncaught and takes the whole process down.
   * A version-specific item shape must never do that, so the snapshot is
   * defensive: it warns once per distinct failure and keeps the last good map.
   */
  _syncInventory() {
    try {
      this._syncInventoryUnsafe();
    } catch (err) {
      const message = (err && err.message) || String(err);
      if (this.logger && typeof this.logger.warn === 'function' && this._inventorySyncWarning !== message) {
        this._inventorySyncWarning = message;
        this.logger.warn(`[${this.name}] inventory sync failed: ${message}`);
      }
    }
  }

  _syncInventoryUnsafe() {
    if (!this.bot || !this.bot.inventory) return;
    const counts = {};
    const meta = {};
    this._itemAliases = new Map();
    const record = (item) => {
      if (!item || !item.name) return;
      let name = item.name;
      // Counts are the part other controllers depend on, so they are recorded
      // even when a version-specific metadata read (potion/enchantment
      // components) throws. Metadata is best effort, the count is not.
      let potion = null;
      let enchants = {};
      try {
        potion = this._potionEffect(item);
        enchants = this._enchantMap(item);
      } catch (_) {
        potion = null;
        enchants = {};
      }
      if (potion) {
        const prefix = name.startsWith('splash_') ? 'splash_' : name.startsWith('lingering_') ? 'lingering_' : '';
        name = `${prefix}potion_of_${potion}`;
        this._itemAliases.set(name, item);
      }
      counts[name] = (counts[name] || 0) + (item.count || 1);
      meta[name] = {
        durability: item.durabilityUsed !== undefined && item.maxDurability ? item.maxDurability - item.durabilityUsed : item.durability,
        maxDurability: item.maxDurability || undefined,
        enchantments: enchants
      };
      if (potion) meta[name].effect = potion;
    };
    const held = typeof this.bot.inventory.items === 'function' ? this.bot.inventory.items() : [];
    for (const item of Array.isArray(held) ? held : []) record(item);
    // `inventory.items()` covers the main inventory and hotbar only. Armour
    // slots (5-8) and the offhand (45) are part of what the bot actually owns,
    // so include them or the controller would think equipped gear disappeared.
    for (const index of [5, 6, 7, 8, 45]) {
      const item = this.bot.inventory.slots && this.bot.inventory.slots[index];
      if (item) record(item);
    }
    this.inventory = counts;
    this.itemMeta = meta;
    this._lastTotemCount = Number(counts.totem_of_undying || 0);
    this.uptimeMs = this.startedAt ? Date.now() - this.startedAt : 0;
    this._updateEquipmentFromBot();
  }

  refreshInventory() { this._syncInventory(); return { ok: true, items: Object.keys(this.inventory).length }; }

  /**
   * A cheap fingerprint of the inventory counts. World changes arrive as
   * packets that trail the call that caused them (a trade response lands before
   * the slot updates that carry the emeralds), so "did anything change yet" is
   * the only safe question to ask immediately after an action.
   */
  _inventorySignature() {
    try { this._syncInventory(); } catch (_) { /* keep the previous snapshot */ }
    return Object.entries(this.inventory || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => `${name}:${count}`)
      .join('|');
  }

  /** Wait (bounded) until the inventory differs from `signature`. */
  async _awaitInventorySettle(signature = null, timeoutMs = 700) {
    const start = Date.now();
    let current = this._inventorySignature();
    while (Date.now() - start < timeoutMs) {
      if (signature === null || current !== signature) {
        return { changed: true, waitedMs: Date.now() - start, signature: current };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      current = this._inventorySignature();
    }
    return { changed: false, waitedMs: Date.now() - start, signature: current };
  }

  getOffhand() {
    if (!this.bot || !this.bot.inventory) return null;
    const slot = this.bot.inventory.slots && this.bot.inventory.slots[45];
    return slot ? slot.name : null;
  }

  /**
   * Armour score must mean "worn", not "owned". _syncInventory deliberately
   * includes slots 5-8 so countItem() can see equipped gear, but feeding that
   * merged inventory to armorPoints() also counted carried spares as if the bot
   * were wearing them, inflating combat and dashboard defence.
   */
  armorPoints() {
    const slots = this.bot && this.bot.inventory && this.bot.inventory.slots;
    if (!slots) return 0;
    const worn = {};
    for (const index of [5, 6, 7, 8]) {
      const item = slots[index];
      if (item && item.name) worn[item.name] = 1;
    }
    return armorPoints(worn);
  }

  async equipArmor(pieces = []) {
    const check = this._assertReady();
    if (check) return check;
    this._syncInventory();
    const equipped = [];
    const already = [];
    const failed = [];
    const destinations = { head: 'head', torso: 'torso', legs: 'legs', feet: 'feet' };
    const armorSlot = { head: 5, torso: 6, legs: 7, feet: 8 };
    for (const piece of pieces || []) {
      if (!piece || !piece.name) continue;
      const currentlyWorn = this.bot.inventory.slots && this.bot.inventory.slots[armorSlot[piece.slot]];
      if (currentlyWorn && currentlyWorn.name === piece.name) { equipped.push(piece.name); already.push(piece.name); continue; }
      const item = this._findItem(piece.name, { includeEquipped: true });
      if (!item) { failed.push({ item: piece.name, error: 'not in inventory' }); continue; }
      try {
        await this.bot.equip(item, destinations[piece.slot] || 'torso');
        equipped.push(piece.name);
      } catch (err) {
        // Leave the slot unchanged rather than dropping gear, but surface the
        // failure so the caller can report partial armour instead of success.
        failed.push({ item: piece.name, error: err.message || 'server rejected the equip' });
      }
    }
    this._syncInventory();
    return {
      ok: equipped.length > 0,
      pieces: equipped,
      already,
      failed,
      ...(equipped.length || !failed.length ? {} : { error: failed.map((entry) => `${entry.item}: ${entry.error}`).join('; ') })
    };
  }

  recordCombatEvent(event) {
    this.combatEvents.push(event);
    if (this.combatEvents.length > 200) this.combatEvents.shift();
    return true;
  }

  drainCombatEvents() { return this.combatEvents.splice(0); }

  async strafe(direction = 'left', { durationMs = 120 } = {}) {
    if (!this.bot || !this.ready) return { ok: false, error: 'not ready' };
    const control = direction === 'left' ? 'left' : 'right';
    this.bot.setControlState(control, true);
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(30, durationMs))));
    this.bot.setControlState(control, false);
    this.position = this._vec(this.bot.entity?.position);
    return { ok: true, direction, position: { ...this.position } };
  }

  _updateEquipmentFromBot() {
    const held = this.bot?.heldItem;
    if (!held) return;
    this.equipment = {
      ...this.equipment,
      heldItem: held.name,
      pickaxe: toolTier(held.name, 'pickaxe'),
      axe: toolTier(held.name, 'axe'),
      shovel: toolTier(held.name, 'shovel'),
      sword: toolTier(held.name, 'sword')
    };
  }

  _findItem(name, { includeEquipped = false } = {}) {
    if (!this.bot) return null;
    if (this._itemAliases && this._itemAliases.has(name)) return this._itemAliases.get(name);
    const found = this.bot.inventory.items().find((item) => item.name === name);
    if (found || !includeEquipped) return found || null;
    for (const index of [5, 6, 7, 8, 45]) {
      const item = this.bot.inventory.slots && this.bot.inventory.slots[index];
      if (item && item.name === name) return item;
    }
    return null;
  }

  async equipBestTool(category) {
    const check = this._assertReady();
    if (check) return check;
    this._syncInventory();
    const choice = this.bestToolFor(category);
    if (!choice) return { ok: false, error: `no ${category} available` };
    const item = this._findItem(choice.name);
    if (!item) return { ok: false, error: `no ${choice.name} in inventory` };
    try {
      await this.bot.equip(item, 'hand');
    } catch (err) {
      return { ok: false, tool: choice.name, error: err.message || 'server rejected the equip' };
    }
    this._updateEquipmentFromBot();
    return { ok: true, tool: choice.name };
  }

  async tillSoil(pos) {
    const check = this._assertReady();
    if (check) return check;
    const block = this._blockAt(pos);
    if (!block) return { ok: false, error: 'soil position is unloaded' };
    if (block.name === 'farmland') return { ok: true, already: true, position: { ...pos } };
    if (!TILLABLE.has(block.name)) return { ok: false, error: `${block.name} cannot be tilled` };
    // Walk first, equip second. Equipping before a 12 s walk let movement or
    // safety code take the hoe out of the hand again before the click.
    if (distance(this.position, pos) > 5) {
      const move = await this.goTo(pos, { range: 4, timeoutMs: 12000 });
      if (move.ok === false) return { ok: false, error: move.error || 'cannot reach soil' };
    }
    const equip = await this.equipBestTool('hoe');
    if (!equip.ok) return equip;
    const held = this.bot.heldItem;
    if (!held || !/_hoe$/.test(String(held.name))) {
      // Re-assert the tool immediately before the click; a stale equip is a
      // wasted walk and a no-op activate.
      const again = await this.equipBestTool('hoe');
      if (!again.ok) return again;
      if (!this.bot.heldItem || !/_hoe$/.test(String(this.bot.heldItem.name))) {
        return { ok: false, code: 'TOOL_REQUIRED', error: 'the hoe is not in hand after equipping it' };
      }
    }
    if (typeof this.bot.activateBlock !== 'function') return { ok: false, error: 'mineflayer does not expose activateBlock' };
    try {
      try { await this.bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true); } catch (_) { /* look is best-effort */ }
      await this.bot.activateBlock(block);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    let after = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      await sleep(attempt === 0 ? 250 : 350);
      this._blockCache.delete(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`);
      after = this._blockAt(pos);
      if (after && after.name === 'farmland') break;
    }
    if (!after || after.name !== 'farmland') return { ok: false, error: `tilling left ${after ? after.name : 'unknown'} instead of farmland` };
    this.stats.tilled = (this.stats.tilled || 0) + 1;
    return { ok: true, position: { ...pos }, block: 'farmland', tool: equip.tool };
  }

  async feed(animal, itemName) {
    const check = this._assertReady();
    if (check) return check;
    if (!animal || !itemName) return { ok: false, error: 'feed requires an animal and food' };
    const id = animal.id;
    const entity = Object.values(this.bot.entities || {}).find((entry) => entry && (entry.id === id || (!id && entry.name === animal.name)));
    if (!entity) return { ok: false, error: 'animal not found' };
    if (distance(this.position, entity.position) > 4) {
      const move = await this.goTo(entity.position, { range: 2, timeoutMs: 10000 });
      if (move.ok === false) return { ok: false, error: move.error || 'cannot reach animal' };
    }
    const before = this.countItem(itemName);
    if (before < 1) return { ok: false, error: `no ${itemName}` };
    const equip = await this.equipItem(itemName);
    if (!equip.ok) return equip;
    if (typeof this.bot.activateEntity !== 'function') return { ok: false, error: 'mineflayer does not expose activateEntity' };
    try {
      await this.bot.activateEntity(entity);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    await sleep(400);
    this._syncInventory();
    const consumed = Math.max(0, before - this.countItem(itemName));
    return { ok: consumed > 0, animal: animal.name || animal.type || entity.name, food: itemName, consumed, verified: consumed > 0, error: consumed > 0 ? undefined : 'server did not consume the food (breeding cooldown?)' };
  }

  async equipItem(name, destination = 'hand') {
    const check = this._assertReady();
    if (check) return check;
    if (destination === 'off-hand' && this.getOffhand() === name) return { ok: true, already: true, item: name };
    const item = this._findItem(name, { includeEquipped: true });
    if (!item) return { ok: false, error: `no ${name}` };
    try {
      await this.bot.equip(item, destination);
    } catch (err) {
      return { ok: false, item: name, error: err.message || 'server rejected the equip' };
    }
    this._syncInventory();
    return { ok: true, item: name };
  }

  countItem(name) { return this.inventory[name] || 0; }

  /** Positive inventory changes since a copied snapshot. */
  _inventoryDelta(before) {
    const out = {};
    for (const [name, count] of Object.entries(this.inventory || {})) {
      const gained = Number(count || 0) - Number((before && before[name]) || 0);
      if (gained > 0) out[name] = gained;
    }
    return out;
  }

  _deltaTotal(delta) {
    return Object.values(delta || {}).reduce((sum, value) => sum + Number(value || 0), 0);
  }

  // ------------------------------------------------------------------
  // Movement and interaction
  // ------------------------------------------------------------------

  /**
   * True only when the block under the entity is present in the loaded world.
   * Starting a pathfinder while the spawn chunks are still streaming produces
   * long synchronous block lookups and a burst of deferred movements; the
   * runtime uses this to keep a bot on safety work until its column exists.
   */
  isChunkReady() {
    if (!this.ready || !this.bot || !this.bot.entity) return false;
    try {
      const Vec3 = require('vec3');
      const p = this.bot.entity.position;
      const below = this.bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)));
      return Boolean(below);
    } catch (_) {
      // An API mismatch must not wedge the whole fleet forever.
      return true;
    }
  }

  /**
   * Abort the current movement/dig. Used by the runtime watchdog when a
   * controller call outlives its budget; the action layer then sees a path or
   * dig rejection instead of holding the bot forever.
   */
  cancelAction(reason = 'action timeout') {
    this._cancelMotion(reason, { stop: true });
    try { this.bot?.pathfinder?.stop?.(); } catch (_) { /* optional */ }
    try { this.bot?.stopDigging?.(); } catch (_) { /* optional */ }
    try { this.bot?.clearControlStates?.(); } catch (_) { /* optional */ }
    this._movementBlockedUntil = Math.max(this._movementBlockedUntil || 0, this.now() + 500);
    this.logger.warn(`[${this.name}] action cancelled: ${reason}`);
    return { ok: true, cancelled: true, reason };
  }

  /**
   * Lazily constructed navigation state machine. Lazy construction matters:
   * RealBot is also instantiated by connection tests that never attach a
   * Mineflayer bot, and constructing a pathfinder at that point would throw.
   */
  get navigation() {
    if (!this._navigation) {
      this._navigation = new NavigationManager({
        bot: this,
        reader: this,
        now: this.now,
        logger: this.logger,
        fleet: this.navigationFleet,
        onMotion: (motion, meta = {}) => {
          if (motion) this._motion = motion;
          else if (!meta.token || (this._motion && this._motion.token === meta.token)) this._motion = null;
        },
        onRecovery: async ({ reason }) => {
          // The failed attempt has already settled. Clear the controls left by
          // it before the next goal is planned; a held jump/sprint otherwise
          // makes the next path look stuck from its first tick.
          try { this.bot?.pathfinder?.stop?.(); } catch (_) { /* optional */ }
          try { this.bot?.clearControlStates?.(); } catch (_) { /* optional */ }
          if (this.bot?.entity && reason === 'stuck') {
            try { this.bot.setControlState('jump', true); } catch (_) { /* optional */ }
            setTimeout(() => { try { this.bot?.setControlState?.('jump', false); } catch (_) { /* optional */ } }, 120).unref?.();
          }
        }
      });
    }
    return this._navigation;
  }

  navigationStatus() {
    const status = this.navigation.status();
    if (this._lastServerCorrection) status.lastServerCorrection = { ...this._lastServerCorrection };
    return status;
  }

  /**
   * Find the first standable feet Y at (x,z), starting at the requested Y.
   * `unloaded` is unknown terrain, not air: do not rewrite the operator's Y
   * from a chunk that has not arrived yet. This is now a thin wrapper around
   * the shared resolver, which also checks support, drops, water and hazards.
   */
  _standableY(pos) {
    return resolveStandableY(this, pos, {
      maxDrop: config.navigation ? config.navigation.maxDrop : 3,
      allowWater: config.navigation ? config.navigation.allowWater : true
    });
  }

  /**
   * Move with a single authoritative owner. Every caller that cares about
   * survival passes `priority`; a lower-priority task path is rejected instead
   * of silently replacing a retreat, and a higher-priority path cancels the
   * old one cleanly. Destination validation, stuck recovery, arrival evidence
   * and telemetry live in NavigationManager; this method owns only the
   * Mineflayer pathfinder call.
   */
  async goTo(pos, options = {}) {
    const check = this._assertReady();
    if (check) return check;
    if (this.health <= 0) return { ok: false, error: 'bot is dead; movement refused' };
    if (!finitePosition(pos)) return { ok: false, error: `invalid movement destination ${JSON.stringify(pos)}`, code: 'INVALID_DESTINATION' };
    // A move that starts while the tick loop is still catching up would emit
    // one huge correction. Give the loop a moment, then try again next tick.
    // Check before loading pathfinder so a resync does not build a plan at all.
    if (this._clientTicker && this._clientTicker.lastTickAt) {
      const age = this.now() - this._clientTicker.lastTickAt;
      if (age >= config.autonomy.stallGuardMs) {
        this._onClientStall(age);
        return { ok: false, error: 'client tick loop stalled; movement deferred until it recovers', stalled: true };
      }
    }
    if (this.now() < this._movementBlockedUntil) {
      return { ok: false, error: 'movement paused while resynchronising after a client stall', stalled: true };
    }
    const {
      range = 1, timeoutMs = config.navigation?.defaultTimeoutMs || 20000,
      priority = 'task', owner = null, adjustY = false, mode = 'balanced'
    } = options;
    return this.navigation.navigate(pos, {
      ...options, range, timeoutMs, priority, owner: owner || String(priority), mode,
      generation: this.connection.generation
    }, (goal, context) => this._executeNavigationPath(goal, {
      ...context, options: { ...options, range, timeoutMs, adjustY, mode }
    }));
  }

  /**
   * Leave the pathfinder in a neutral state after a watchdog stop.
   *
   * `stop()` rejects the running goto but keeps the goal and the control
   * states. A goal that is still installed keeps nudging the bot towards the
   * abandoned target, and a held sprint/jump makes the next attempt look stuck
   * from its first tick.
   */
  _clearPathState() {
    const pathfinder = this.bot && this.bot.pathfinder;
    if (pathfinder) {
      try { pathfinder.stop?.(); } catch (_) { /* optional */ }
      try { pathfinder.setGoal?.(null); } catch (_) { /* optional */ }
    }
    try { this.bot?.clearControlStates?.(); } catch (_) { /* optional */ }
    this._motion = null;
  }

  /**
   * One Movements instance per effective policy, at most three live at once.
   *
   * Building it is not free: mineflayer-pathfinder walks every block state in
   * the registry to classify fences, carpets and openables. Doing that for
   * every goTo of a 100-step route showed up as seconds of setup time.
   */
  _movementsFor(options = {}, mode = null) {
    const { Movements } = require('mineflayer-pathfinder');
    const policy = movementPolicy(config.navigation, options);
    const key = [
      mode && mode.name, policy.canDig, (policy.digWhitelist || []).join(','),
      policy.allowWater, policy.liquidCost, policy.maxDropDown, policy.canScaffold,
      policy.allowParkour, policy.allowSprint, policy.openDoors
    ].join('|');
    if (!this._movementCache) this._movementCache = new Map();
    const existing = this._movementCache.get(key);
    if (existing && existing.bot === this.bot) {
      // Refresh recency: Map preserves insertion order, so re-setting moves it
      // to the end of the LRU list.
      this._movementCache.delete(key);
      this._movementCache.set(key, existing);
      this._movementBuilds = this._movementBuilds || { built: 0, reused: 0 };
      this._movementBuilds.reused += 1;
      return { movements: existing.movements, hit: true, key };
    }
    // Drop the least recently used entry; three policies cover walk, water and
    // dig in practice, and an unbounded cache leaks a registry-sized object
    // per distinct option set.
    while (this._movementCache.size >= 3) {
      this._movementCache.delete(this._movementCache.keys().next().value);
    }
    const movements = new Movements(this.bot);
    this._movementCache.set(key, { movements, bot: this.bot, policy });
    this._movementBuilds = this._movementBuilds || { built: 0, reused: 0 };
    this._movementBuilds.built += 1;
    return { movements, hit: false, key };
  }

  /**
   * One bounded pathfinder attempt. Returns a plain result instead of letting
   * a stopped path reject into the process-wide unhandledRejection handler.
   */
  async _executeNavigationPath(goal, context = {}) {
    const options = context.options || {};
    if (context.generation !== undefined && context.generation !== null
      && this.connection && context.generation !== this.connection.generation) {
      return { ok: false, code: 'CONNECTION_CHANGED', error: 'the connection generation changed while this move was queued' };
    }
    // A stall re-anchors the entity and asks for a short resync pause; starting
    // the retry before that pause ends would emit the same impossible jump the
    // stall was recovering from.
    const blockedFor = this._movementBlockedUntil - this.now();
    if (blockedFor > 0) {
      await sleep(Math.min(blockedFor, 2500));
      const arbiter = this.navigation && this.navigation.arbiter;
      if (context.token && arbiter && typeof arbiter.isCurrent === 'function' && !arbiter.isCurrent(context.token)) {
        return { ok: false, cancelled: true, superseded: true, error: 'movement request was superseded' };
      }
    }
    const { pathfinder, goals } = require('mineflayer-pathfinder');
    if (!this.bot.pathfinder) this.bot.loadPlugin(pathfinder);
    // Operator moves get a bigger A* slice and wall budget than autonomous
    // tasks. The old shared 2.5s/10ms budget made a 100-block goto time out in
    // planning ("Took to long to decide path to goal!") before A* had explored
    // a useful part of the route. Later attempts scale the operator budget.
    const budget = pathfinderBudgets(context.priorityName || options.priority || 'task', {
      attempt: context.attempt || 0
    });
    const startedAt = this.now();
    let setupMs = 0;
    let planMs = null;
    let effectiveSearchRadius = null;
    const withTimings = (out) => ({
      ...out,
      timings: {
        totalMs: Math.max(0, this.now() - startedAt),
        setupMs,
        planMs,
        replans,
        followMs: pathStarted && planMs !== null ? Math.max(0, this.now() - startedAt - planMs) : null,
        thinkTimeoutMs: budget.thinkTimeoutMs,
        tickTimeoutMs: budget.tickTimeoutMs
      }
    });
    // Range 0 is an exact stance, not "near enough". GoalNear with radius 1
    // silently turned every exact task step into a two-block acceptance and
    // made shaft/construction moves report arrival early.
    const radius = Math.max(0, Number(options.range) || 0);
    const mode = routeMode(context.mode || options.mode || 'balanced');
    const target = {
      x: Math.floor(Number(goal.x)), y: Math.floor(Number(goal.y)), z: Math.floor(Number(goal.z))
    };
    // A fixed search radius is a detour budget, not a route-length limit. Long
    // walks to a mine, a village or home need a budget that grows with the
    // actual distance; otherwise A* gives up even though the target is legal.
    const policy = navigationPolicy(config.navigation);
    effectiveSearchRadius = adaptiveSearchRadius(policy.baseSearchRadius, this.position, target, {
      enabled: policy.adaptiveSearchRadius,
      scale: policy.searchRadiusScale,
      max: policy.searchRadiusMax
    });
    // Writing pathfinder settings is a global side effect: a request that was
    // superseded while it waited must not leave its budget or its movement
    // policy behind for the request that actually owns the bot.
    const arbiter = this.navigation && this.navigation.arbiter;
    const ownsBot = () => !context.token || !arbiter || typeof arbiter.isCurrent !== 'function' || arbiter.isCurrent(context.token);
    if (!ownsBot()) {
      return withTimings({
        ok: false, superseded: true, cancelled: true, code: 'MOVEMENT_SUPERSEDED',
        error: 'movement request was superseded before it could plan'
      });
    }
    const movementOptions = {
      ...options,
      mode: mode.name,
      maxDrop: options.maxDrop === undefined ? Math.min(config.navigation.maxDrop ?? 3, mode.maxDrop) : options.maxDrop,
      allowWater: options.allowWater === undefined ? (config.navigation.allowWater !== false && mode.allowWater) : options.allowWater,
      openDoors: options.openDoors === undefined ? (context.openDoors === true || config.navigation.openDoors === true) : options.openDoors
    };
    this.bot.pathfinder.thinkTimeout = budget.thinkTimeoutMs;
    this.bot.pathfinder.tickTimeout = budget.tickTimeoutMs;
    this.bot.pathfinder.searchRadius = effectiveSearchRadius;
    if (this.bot.registry) {
      const setupStartedAt = this.now();
      // A fresh Movements instance walks the whole block registry (thousands
      // of entries) for every single goTo. Cache one instance per effective
      // policy; the object is only mutated when the policy is identical, so
      // reusing it is safe and cuts a 100-move route from ~100 rebuilds to 3.
      const cached = this._movementsFor(movementOptions, mode);
      if (!cached.hit) {
        configureMovements(cached.movements, {
          bot: this.bot,
          registry: this.bot.registry,
          settings: config.navigation,
          options: movementOptions
        });
      }
      this.bot.pathfinder.setMovements(cached.movements);
      setupMs = Math.max(0, this.now() - setupStartedAt);
    }
    const goalObject = radius <= 0
      ? new goals.GoalBlock(target.x, target.y, target.z)
      : new goals.GoalNear(target.x, target.y, target.z, radius);
    let timer = null;
    let progressTimer = null;
    let stoppedForStuck = false;
    let timedOut = false;
    let pathStarted = false;
    let timedOutPhase = null;
    let replans = 0;
    // Planning and walking are different phases with different budgets. One
    // timer started at call time meant a 20 s walk budget also capped A* at
    // 20 s, and a long route that spent 5 s planning only got 15 s to walk.
    // The walk clock starts at the first path_update; until then the planning
    // clock runs, capped at thinkTimeout + 500 ms.
    const walkBudgetMs = Math.max(250, Number(context.timeoutMs) || 20000);
    const planBudgetMs = Math.max(walkBudgetMs, Number(budget.thinkTimeoutMs || 0) + 500);
    let resolveTimeout = () => {};
    const armTimer = (ms, phase) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        timedOutPhase = phase;
        try { this.bot.pathfinder.stop(); } catch (_) { /* optional */ }
        resolveTimeout({ ok: false, error: `path ${phase} timeout`, timedOut: true, timedOutPhase: phase });
      }, ms);
      if (timer.unref) timer.unref();
    };
    const timeout = new Promise((resolve) => { resolveTimeout = resolve; });
    // Arm progress detection only once the pathfinder has produced a path.
    // A* can legitimately spend several seconds thinking before the entity
    // moves at all; sampling during that window declared a perfectly good long
    // route "stuck" and killed it. The path_update event is the exact moment
    // the budget changes from thinking to following.
    // The stuck detector measures "has this route moved lately". A successful
    // mid-route replan is a new route: its first ticks legitimately start with
    // no displacement, so the window restarts with it instead of inheriting
    // the previous segment's stationary history.
    const onPathUpdate = (results) => {
      if (!results || typeof results !== 'object') return;
      const status = String(results.status || '');
      const hasPath = Array.isArray(results.path) && results.path.length > 0;
      if (status === 'noPath') return;
      if (!hasPath && !/^(success|partial)$/.test(status)) return;
      const live = this.bot.entity && this.bot.entity.position;
      if (live) this.navigation.stuck.reset(live);
      if (pathStarted) {
        replans += 1;
        this.navigation.telemetry.event('path-replan', {
          attempt: context.attempt, owner: context.owner, target: target,
          status, steps: hasPath ? results.path.length : 0
        });
        return;
      }
      pathStarted = true;
      planMs = Math.max(0, this.now() - startedAt);
      armTimer(walkBudgetMs, 'walk');
      this.navigation.telemetry.event('path-ready', {
        attempt: context.attempt, owner: context.owner, target: target,
        steps: results.path.length, searchRadius: effectiveSearchRadius
      });
    };
    if (typeof this.bot.on === 'function') this.bot.on('path_update', onPathUpdate);
    // `pathPromise` is raced against the watchdog. When the watchdog wins, the
    // loser still rejects (pathfinder.stop() throws a PathStopped error), and an
    // unobserved rejection reaches the process-wide handler. It is consumed
    // below via Promise.race, but a stop that lands after the race is settled
    // would still be unhandled.
    const pathPromise = this.bot.pathfinder.goto(goalObject).then(
      () => ({ ok: true }),
      (err) => {
        const name = String((err && err.name) || '');
        const noPath = name === 'NoPath' || /no path/i.test(err && err.message || '');
        const planTimeout = name === 'Timeout' || /took to long|took too long/i.test(err && err.message || '');
        return {
          ok: false,
          error: err && err.message ? err.message : String(err),
          pathRejected: true,
          noPath,
          pathPlanTimeout: planTimeout,
          code: noPath ? 'PATH_NOT_FOUND' : planTimeout ? 'PATH_PLAN_TIMEOUT' : undefined
        };
      }
    );
    // Keep the rejection observed even if stop() fires after the race.
    pathPromise.catch(() => {});
    // Sample progress while the pathfinder is following its route. The grace
    // period additionally covers the first few movement ticks.
    if (this.bot.entity && this.bot.entity.position) {
      progressTimer = setInterval(() => {
        if (!pathStarted || timedOut || stoppedForStuck) return;
        const live = this.bot.entity && this.bot.entity.position;
        const inWater = Boolean(this.bot.entity && (this.bot.entity.isInWater || /water/.test(String(this.bot.entity.name || ''))));
        const sample = this.navigation.stuck.sample(live, undefined, { target, inWater });
        if (sample.stuck) {
          stoppedForStuck = true;
          this.navigation.telemetry.event('stuck', {
            attempt: context.attempt, owner: context.owner, target: target,
            kind: sample.kind, displacement: sample.displacement, travel: sample.travel,
            goalDistance: sample.goalDistance, elapsed: sample.elapsed
          });
          try { this.bot.pathfinder.stop(); } catch (_) { /* optional */ }
        }
      }, 150);
      if (progressTimer.unref) progressTimer.unref();
    }
    armTimer(planBudgetMs, 'plan');
    let result;
    try {
      result = await Promise.race([pathPromise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      if (progressTimer) clearInterval(progressTimer);
      if (typeof this.bot.removeListener === 'function') this.bot.removeListener('path_update', onPathUpdate);
      else if (typeof this.bot.off === 'function') this.bot.off('path_update', onPathUpdate);
    }
    // A newer owner may own the pathfinder now. Never stop its path from the
    // losing request's cleanup path.
    if (this._motion && this._motion.token !== context.token) {
      return withTimings({
        ...result, ok: false, superseded: true, code: 'MOVEMENT_SUPERSEDED',
        error: 'movement request was superseded by a newer owner'
      });
    }
    if (stoppedForStuck) {
      return withTimings({
        ok: false, stuck: true, pathRejected: false, code: 'PATH_STUCK',
        error: `movement stalled near ${target.x},${target.y},${target.z}`,
        mode: mode.name, exact: radius === 0
      });
    }
    if (result.ok === false && !timedOut && !stoppedForStuck) {
      try { this.bot.pathfinder.stop(); } catch (_) { /* pathfinder may not be running */ }
    }
    if (timedOut && result && typeof result === 'object' && timedOutPhase && !result.timedOutPhase) {
      result = { ...result, timedOutPhase };
    }
    if ((timedOut || stoppedForStuck) && this._motion && this._motion.token === context.token) {
      // stop() aborts the A*/follow loop but leaves the goal installed and the
      // sprint/jump keys down. The next request then starts from a bot that
      // keeps being pulled towards the abandoned goal.
      this._clearPathState();
    }
    if (result.ok === true && !pathStarted) {
      // mineflayer-pathfinder resolves `goto()` without error when it receives
      // an empty path. That is only success if the bot is already at the goal.
      const live = this.bot.entity?.position || this.position;
      const alreadyThere = finitePosition(live) && distance(live, target) <= radius + 0.75;
      if (!alreadyThere) {
        result = {
          ok: false, code: 'PATH_NOT_FOUND', noPath: true, pathRejected: true,
          error: `pathfinder returned no route to ${target.x},${target.y},${target.z}`,
          searchRadius: effectiveSearchRadius
        };
      }
    }
    if (result.ok === true && !timedOut && !stoppedForStuck) {
      // `goal_reached` is emitted against the pathfinder's floored path node.
      // The server can correct the entity for a tick or two afterwards, so give
      // it a short settle window and report whether the bot really arrived.
      const settleDeadline = this.now() + 300;
      const within = (pos) => finitePosition(pos) && distance(pos, target) <= radius + 0.75;
      let settled = this.bot.entity?.position;
      while (settled && !within(settled) && this.now() < settleDeadline) {
        await sleep(40);
        settled = this.bot.entity?.position;
      }
      if (finitePosition(settled)) {
        result = {
          ...result,
          arrived: within(settled),
          shortBy: Number(distance(settled, target).toFixed(3)),
          searchRadius: effectiveSearchRadius,
          exact: radius === 0,
          mode: mode.name
        };
      }
    } else if (result && result.ok === false) {
      result = { ...result, searchRadius: effectiveSearchRadius };
    }
    // A rejected plan never emits path_update, but it still spent real time in
    // A*. Record that as the plan phase so the terminal can distinguish an
    // 8000ms PATH_PLAN_TIMEOUT from a fast PATH_NOT_FOUND.
    if (!pathStarted && planMs === null && result && (result.pathRejected || result.noPath || result.pathPlanTimeout || result.timedOut)) {
      planMs = Math.max(0, this.now() - startedAt - setupMs);
    }
    const live = this.bot.entity?.position;
    if (finitePosition(live)) this.position = this._vec(live);
    return withTimings(result && typeof result === 'object'
      ? { mode: mode.name, exact: radius === 0, ...result }
      : result);
  }
  /** Move near an entity (mineflayer-pathfinder companion; the mock has one). */
  async goNear(entity, range = 2, options = {}) {
    if (!entity || !finitePosition(entity.position)) return { ok: false, error: 'entity has no valid position' };
    return this.goTo(entity.position, { range, ...options });
  }

  /** Operator-facing stop for follow/escort movement. */
  cancelMotion(reason = 'operator') { return this._cancelMotion(reason); }

  _cancelMotion(reason = 'cancelled', { stop = true } = {}) {
    const wasActive = Boolean(this._motion);
    this._motionToken += 1;
    let cancelled = false;
    try { cancelled = this.navigation.cancel(reason); } catch (_) { cancelled = false; }
    this._motion = null;
    if (stop) {
      try { this.bot?.pathfinder?.stop?.(); } catch (_) { /* optional */ }
    }
    if (wasActive || cancelled || stop) this.logger.debug(`[${this.name}] movement cancelled: ${reason}`);
    return wasActive || cancelled || stop;
  }


  async digBlock(pos, { timeoutMs = 20000 } = {}) {
    const check = this._assertReady();
    if (check) return check;
    const block = this._blockAt(pos);
    if (!block) return { ok: false, error: 'chunk not loaded' };
    if (EMPTY_BLOCKS.has(block.name)) return { ok: false, error: 'already air' };
    if (FLUID_BLOCKS.has(block.name)) return { ok: false, error: 'refusing to dig liquid' };
    if (!block.diggable) return { ok: false, error: `not diggable: ${block.name}` };
    if (distance(this.position, pos) > 5) {
      const move = await this.goTo(pos, { range: 4, timeoutMs });
      if (move.ok === false) return { ok: false, error: move.error || 'cannot reach block' };
    }
    this._syncInventory();
    const beforeInventory = { ...this.inventory };
    // Harvestability first: a wooden pickaxe on iron ore digs the block and
    // gets nothing, which used to be reported as a successful dig.
    const requirement = this._harvestRequirement(block);
    if (requirement && !this._hasHarvestTool(requirement)) {
      return {
        ok: false, code: 'TOOL_REQUIRED', block: block.name, tool: requirement.label,
        error: `${block.name} needs ${requirement.label} to drop anything; the bot has none`
      };
    }
    // A gravity column refills the cell from above, so one call may remove
    // several blocks. Bounded to 16 so a machine-fed column cannot loop.
    const column = isGravityBlock(block.name);
    const rounds = column ? 16 : 1;
    let removed = 0;
    let settledAt = null;
    for (let round = 0; round < rounds; round++) {
      const current = round === 0 ? block : this._blockAt(pos);
      if (!current) return { ok: false, error: 'chunk unloaded before removal could be confirmed', block: block.name };
      if (EMPTY_BLOCKS.has(current.name) || (round > 0 && !isGravityBlock(current.name))) {
        // The cell is now empty (or filled with something that will not fall
        // any further): the column is gone, whatever the last wait saw.
        settledAt = null;
        break;
      }
      const dug = await this._digOnce(pos, current, { timeoutMs });
      if (!dug.ok) {
        if (round === 0) return dug;
        return { ...dug, removed, partial: true };
      }
      removed += dug.removed || 1;
      if (!column) break;
      // Give a falling block a couple of ticks to land in the cell.
      const settled = await this._waitForBlock(pos, (candidate) => Boolean(candidate) && EMPTY_BLOCKS.has(candidate.name), 300);
      settledAt = settled;
      if (!settled || EMPTY_BLOCKS.has(settled.name) || !isGravityBlock(settled.name)) break;
    }
    if (settledAt && !EMPTY_BLOCKS.has(settledAt.name) && !FLUID_BLOCKS.has(settledAt.name)) {
      return { ok: false, removed, partial: true, block: block.name, error: `the ${block.name} column is still standing at that position` };
    }
    this._syncInventory();
    const drops = this._inventoryDelta(beforeInventory);
    this.stats.dug += Math.max(1, removed);
    return { ok: true, block: block.name, removed: Math.max(1, removed), drops, dropCount: this._deltaTotal(drops), verified: true };
  }

  /** Which tool family actually speeds this block up (vanilla material rules). */
  _toolCategoryForName(name) {
    const block = String(name || '');
    if (SHOVEL_BLOCKS.has(block) || GRAVITY_SUFFIX.test(block)) return 'shovel';
    if (/(_log$|_wood$|_planks$|_fence$|_fence_gate$|_door$|_trapdoor$|_sign$|_stem$|_hyphae$|_mushroom_block$|_table$|^bookshelf$|^chest$|^barrel$|^beehive$|_bee_nest$|^composter$|^lectern$|^jukebox$|^note_block$|^ladder$|^scaffolding$|^campfire$|^cocoa$|^melon$|^pumpkin$)/.test(block)) return 'axe';
    if (NO_TOOL_BLOCKS.test(block)) return 'hand';
    if (/^cobweb$/.test(block)) return 'shears';
    return 'pickaxe';
  }

  /** `block.harvestTools` is `{itemId: true}` when a tool is required for drops. */
  _harvestRequirement(block) {
    const tools = block && block.harvestTools;
    if (!tools || typeof tools !== 'object') return null;
    const ids = Object.keys(tools).map((id) => Number(id)).filter((id) => Number.isFinite(id));
    if (!ids.length) return null;
    const registry = this.bot && this.bot.registry;
    const names = ids.map((id) => {
      const item = registry && registry.items && registry.items[id];
      return item && item.name ? item.name : null;
    }).filter(Boolean);
    return { ids, names, label: names.length ? names.join('/') : 'the correct tool' };
  }

  _hasHarvestTool(requirement) {
    if (!requirement) return true;
    const items = this.bot && typeof this.bot.inventory?.items === 'function' ? this.bot.inventory.items() : null;
    if (items) return items.some((item) => requirement.ids.includes(Number(item.type)));
    this._syncInventory();
    return requirement.names.some((name) => Boolean(this._findItem(name)));
  }

  /** Equip the fastest real tool for this block, not a hard-coded guess. */
  async _equipDigTool(block) {
    const pathfinder = this.bot && this.bot.pathfinder;
    if (pathfinder && typeof pathfinder.bestHarvestTool === 'function') {
      let tool = null;
      try { tool = pathfinder.bestHarvestTool(block); } catch (_) { tool = null; }
      if (tool) {
        const item = (typeof this._findItem === 'function' && this._findItem(tool.name)) || tool;
        try {
          await this._withTimeout(this.bot.equip(item, 'hand'), 2000, 'equipping a tool timed out');
          this._updateEquipmentFromBot();
          return { ok: true, tool: tool.name };
        } catch (err) {
          return { ok: false, error: err.message };
        }
      }
      return { ok: true, tool: null };
    }
    const category = this._toolCategoryForName(block.name);
    if (category === 'hand') return { ok: true, tool: null };
    if (category === 'shears') {
      const shears = this._findItem('shears');
      if (shears) {
        try { await this._withTimeout(this.bot.equip(shears, 'hand'), 2000, 'equipping shears timed out'); } catch (_) { /* hand is fine */ }
        return { ok: true, tool: shears ? 'shears' : null };
      }
      return { ok: true, tool: null };
    }
    // A failed equip digs barehanded; that is slower, not wrong, and the
    // harvest check above has already refused the cases that would drop nothing.
    const equipped = await this.equipBestTool(category);
    return { ok: true, tool: equipped && equipped.ok ? equipped.tool : null, category };
  }

  /** One block, the tool for it, and a real cancel when the dig times out. */
  async _digOnce(pos, block, { timeoutMs = 20000 } = {}) {
    const tool = await this._equipDigTool(block);
    if (tool && tool.ok === false) return { ok: false, block: block.name, error: tool.error };
    try {
      await this._withTimeout(
        this.bot.dig(block, true),
        Math.max(1000, Number(timeoutMs) || 20000),
        `digging ${block.name} timed out`,
        () => { try { this.bot.stopDigging(); } catch (_) { /* optional */ } }
      );
    } catch (err) {
      return { ok: false, error: err.message, block: block.name };
    }
    // dig() resolving is not proof that the server removed the block. Wait for
    // the authoritative block update; a cancelled or rejected dig used to be
    // reported as a verified drop of an empty object.
    const after = await this._waitForBlock(
      pos,
      (current) => Boolean(current) && (current.name !== block.name || FLUID_BLOCKS.has(current.name)),
      Math.min(750, Math.max(200, Number(timeoutMs) / 4))
    );
    if (!after) return { ok: false, error: 'chunk unloaded before removal could be confirmed', block: block.name };
    if (after.name === block.name) {
      // A gravity block that fell from above fills the cell within a tick or
      // two. That is a successful dig of the block we were looking at.
      if (isGravityBlock(block.name)) return { ok: true, block: block.name, refilled: true, removed: 1 };
      return { ok: false, error: `server did not confirm that ${block.name} was removed`, block: block.name };
    }
    return { ok: true, block: block.name, removed: 1 };
  }

  async placeBlock(pos, itemName, { descriptor = null, strategy = null } = {}) {
    const check = this._assertReady();
    if (check) return check;
    const item = this._findItem(itemName);
    if (!item) return { ok: false, error: `no ${itemName}` };
    const target = this._blockAt(pos);
    if (!target) return { ok: false, error: 'chunk not loaded' };
    if ((itemName === 'water_bucket' && target.name === 'water') || (itemName === 'lava_bucket' && target.name === 'lava')) {
      return { ok: true, position: { ...pos }, item: itemName, alreadyPresent: true };
    }
    // A door's upper half or a bed's head is created by the server when its
    // companion is placed. Treat an already-correct target as success — but
    // only when it actually matches. The old untyped fallback returned success
    // for any non-air block, so a build step could "place" stone into dirt.
    if (!EMPTY_BLOCKS.has(target.name) && target.name !== 'water') {
      let properties = {};
      try { properties = typeof target.getProperties === 'function' ? target.getProperties() : {}; } catch (err) { properties = {}; }
      const matches = descriptor
        ? (target.name === descriptor.name
          && Object.entries(descriptor.properties || {}).every(([key, value]) => String(properties[key]) === String(value)))
        : (target.name === itemName || (itemName === 'water_bucket' && target.name === 'water')
          || (itemName === 'lava_bucket' && target.name === 'lava'));
      if (matches) return { ok: true, position: { ...pos }, item: itemName, alreadyPresent: true };
      return { ok: false, error: 'space occupied' };
    }
    const offsets = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];
    let references = offsets.map(([dx, dy, dz]) => ({ dx, dy, dz }))
      .map((entry) => ({ ...entry, block: this._blockAt({ x: pos.x + entry.dx, y: pos.y + entry.dy, z: pos.z + entry.dz }) }))
      .filter((entry) => entry.block && !EMPTY_BLOCKS.has(entry.block.name) && entry.block.boundingBox === 'block');
    if (strategy && Array.isArray(strategy.attach)) {
      const [dx, dy, dz] = strategy.attach;
      references.sort((a, b) => (Math.abs(a.dx - dx) + Math.abs(a.dy - dy) + Math.abs(a.dz - dz))
        - (Math.abs(b.dx - dx) + Math.abs(b.dy - dy) + Math.abs(b.dz - dz)));
    } else if (strategy && strategy.clickFace === 'above') {
      references.sort((a, b) => (b.dy - a.dy) || (Math.abs(b.dy) - Math.abs(a.dy)));
    }
    if (!references.length) return { ok: false, error: 'no support block to place against' };
    if (distance(this.position, pos) > 5) {
      const move = await this.goTo(pos, { range: 4 });
      if (move.ok === false) return { ok: false, error: move.error || 'cannot reach build position' };
    }
    let lastError = null;
    for (const reference of references.slice(0, 3)) {
      try {
        if (strategy && (strategy.yaw !== null || strategy.pitch !== null)) {
          const yaw = strategy.yaw === null ? this.bot.entity.yaw : strategy.yaw * Math.PI / 180;
          const pitch = strategy.pitch === null ? this.bot.entity.pitch : strategy.pitch * Math.PI / 180;
          await this.bot.look(yaw, pitch, true);
        }
        await this.bot.equip(item, 'hand');
        const face = this._vec3(-reference.dx, -reference.dy, -reference.dz);
        await this._withTimeout(this.bot.placeBlock(reference.block, face), 5000, 'server did not confirm the placement');
        // placeBlock() resolving is not proof that the target changed. Read
        // the block back and require the expected state before counting it;
        // the server may reject the placement (protection, lag, bad face).
        const expectedFluid = itemName === 'water_bucket' ? 'water' : itemName === 'lava_bucket' ? 'lava' : null;
        const placed = await this._waitForBlock(pos, (current) => {
          if (!current || EMPTY_BLOCKS.has(current.name) || current.name === 'unloaded') return false;
          // A bucket legitimately produces a fluid; an ordinary block must not
          // leave the water/lava that was already in the target cell.
          if (expectedFluid) return current.name === expectedFluid;
          if (FLUID_BLOCKS.has(current.name)) return false;
          if (!descriptor) return true;
          let properties = {};
          try { properties = typeof current.getProperties === 'function' ? current.getProperties() : {}; } catch (_) { properties = {}; }
          return current.name === descriptor.name
            && Object.entries(descriptor.properties || {}).every(([key, value]) => String(properties[key]) === String(value));
        }, 750);
        if (!placed || !placed.name || placed.name === 'air' || placed.name === 'unloaded') {
          lastError = 'server did not confirm the placement';
          continue;
        }
        this.stats.placed++;
        this._syncInventory();
        return { ok: true, position: { ...pos }, item: itemName, block: placed.name, verified: true };
      } catch (err) {
        lastError = err.message;
      }
    }
    return { ok: false, error: lastError || 'placement failed' };
  }

  async fish({ timeoutMs = 20000 } = {}) {
    const check = this._assertReady();
    if (check) return check;
    const rod = this._findItem('fishing_rod');
    if (!rod) return { ok: false, error: 'no fishing_rod in inventory' };
    const mcData = require('minecraft-data')(this.bot.version);
    const waterIds = [mcData.blocksByName.water && mcData.blocksByName.water.id, mcData.blocksByName.flowing_water && mcData.blocksByName.flowing_water.id].filter((id) => id !== undefined && id !== null);
    const water = this.bot.findBlock({ matching: waterIds, maxDistance: 16 });
    if (!water) return { ok: false, error: 'no water within fishing range' };
    const before = { ...this.inventory };
    try {
      const move = await this.goTo({ x: water.position.x, y: water.position.y + 1, z: water.position.z }, { range: 3, timeoutMs: Math.min(timeoutMs, 15000) });
      if (move.ok === false) return { ok: false, error: move.error || 'cannot reach the shore' };
      await this.bot.equip(rod, 'hand');
      await Promise.race([
        this.bot.fish(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('fishing timed out')), timeoutMs))
      ]);
      await new Promise((resolve) => setTimeout(resolve, 350));
      this._syncInventory();
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const items = [];
    for (const [name, count] of Object.entries(this.inventory)) {
      const gained = count - (before[name] || 0);
      if (gained > 0) items.push({ name, count: gained });
    }
    if (!items.length) return { ok: false, error: 'no catch appeared in inventory' };
    return { ok: true, items, water: { x: water.position.x, y: water.position.y, z: water.position.z } };
  }

  async attack(entity, { authorizedPlayer = false, critical = false } = {}) {
    const check = this._assertReady();
    if (check) return check;
    if (!entity || !entity.id) return { ok: false, error: 'no target' };
    if (entity.username && BOT_NAMES.includes(entity.username)) return { ok: false, error: 'never attack teammates' };
    if (entity.username && config.autonomy.serverPvp === false) return { ok: false, error: 'server configuration has PvP disabled', code: 'SERVER_PVP_DISABLED' };
    if (entity.username && !authorizedPlayer) return { ok: false, error: 'PvP is disabled or the player is not explicitly authorised' };
    if (!entity.username && !entity.hostile && !HOSTILE.has(entity.name)) return { ok: false, error: `refusing to attack ${entity.name}` };
    const target = this.bot.entities[entity.id];
    if (!target) return { ok: false, error: 'target not visible' };
    const held = this.bot.heldItem ? this.bot.heldItem.name : null;
    const reach = held === 'bow' || held === 'crossbow' ? 32 : 4;
    if (distance(this.position, target.position) > reach) {
      const move = await this.goTo(target.position, { range: 2 });
      if (move.ok === false) return { ok: false, error: move.error || 'cannot reach target' };
    }
    const ranged = held === 'bow' || held === 'crossbow';
    const beforeHealth = target.health;
    await this._aimAt(target, { lead: ranged ? distance(this.position, target.position) / 45 : 0 });
    if (ranged) {
      await this.bot.activateItem();
      await new Promise((resolve) => setTimeout(resolve, held === 'bow' ? 1000 : 1250));
      await this.bot.deactivateItem();
    } else {
      if (critical && this.bot.entity && this.bot.entity.onGround && !this.bot.entity.sprinting) {
        this.bot.setControlState('jump', true);
        await new Promise((resolve) => setTimeout(resolve, 120));
        this.bot.setControlState('jump', false);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await this._aimAt(target);
      }
      await this._waitForSwing();
      await this.bot.attack(target);
    }
    this.stats.attacked++;
    // Damage and kills are only reported when the server exposes a health drop.
    await new Promise((resolve) => setTimeout(resolve, ranged ? 700 : 250));
    const observed = this.bot.entities && this.bot.entities[entity.id] ? this.bot.entities[entity.id].health : target.health;
    const damage = beforeHealth !== undefined && observed !== undefined ? Math.max(0, Number(beforeHealth) - Number(observed)) : undefined;
    const killed = observed !== undefined && Number(observed) <= 0;
    this._syncInventory();
    return { ok: true, target: entity.name || entity.username, weapon: held, damage, health: observed, killed: killed || undefined };
  }

  /**
   * 1.9+ attack recharge.
   *
   * A swing before the attack meter is full deals reduced damage (as low as
   * 20% right after an attack) and no knockback. Vanilla recovers the meter in
   * `20 / attack_speed` ticks; a sword is 1.6 (12.5 ticks, 625ms), an axe 0.8
   * to 1.0, a trident 1.1. Read it from the entity attributes and wait out the
   * remainder of the previous swing.
   */
  _swingCooldownMs() {
    let speed = 4;
    const attributes = this.bot && this.bot.entity && this.bot.entity.attributes;
    const attribute = attributes && (attributes['generic.attack_speed'] || attributes['attack_speed']);
    if (attribute && Number(attribute.value) > 0) speed = Number(attribute.value);
    else {
      const held = (this.bot && this.bot.heldItem && this.bot.heldItem.name) || '';
      if (/_sword$/.test(held)) speed = 1.6;
      else if (/_axe$/.test(held)) speed = 1;
      else if (/^trident$/.test(held)) speed = 1.1;
    }
    return Math.max(50, Math.round((20 / Math.max(0.1, speed)) * 50));
  }

  /** Wait until the attack meter is charged (a no-op for the first swing). */
  async _waitForSwing() {
    const cooldown = this._swingCooldownMs();
    const last = Number(this._lastSwingAt) || 0;
    const wait = cooldown - (this.now() - last);
    if (wait > 0) await sleep(wait);
    this._lastSwingAt = this.now();
    return { cooldownMs: cooldown, waitedMs: Math.max(0, wait) };
  }

  /** Aim at an observed entity; for projectiles lead its measured velocity. */
  async _aimAt(target, { lead = 0 } = {}) {
    const point = target.position.clone();
    if (lead > 0 && target.velocity && typeof target.velocity.clone === 'function') point.add(target.velocity.clone().scale(lead));
    // Aim at the upper body (85% of the hitbox), not the top of the head: a
    // hitbox-top aim overshoots a moving mob and misses at close range.
    point.y += (Number(target.height) || 1.8) * 0.85;
    return this.bot.lookAt(point, true);
  }

  /**
   * Ticks left on a creeper's fuse, 0 when it is not lit.
   *
   * Mineflayer exposes the raw metadata array. For a creeper, index 16 is the
   * fuse state (1 = ignited) and 17 the countdown; the exact index moved
   * between versions, so every numeric slot is inspected and the largest
   * plausible fuse value is reported.
   */
  fuseTicks(entity) {
    const target = entity && entity.metadata ? entity.metadata : null;
    if (!target) return 0;
    const values = Array.isArray(target) ? target : Object.values(target);
    let fuse = 0;
    for (const value of values) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 30) fuse = Math.max(fuse, value);
    }
    return fuse;
  }

  async consume(itemName = null) {
    const check = this._assertReady();
    if (check) return check;
    // One bite at a time: safety pre-emption and a command can both ask at
    // once, and two overlapping bot.consume() calls reject each other.
    if (this._eating) return { ok: false, code: 'EATING', error: 'already eating' };
    let foodName = itemName;
    if (!foodName) {
      // Golden apples are an emergency heal, never a snack: allowSpecial stays
      // off here and only emergencyHeal passes an explicit name.
      const choice = this.bestFoodItem({ critical: this.food <= 6 });
      if (!choice) return { ok: false, error: 'no food' };
      foodName = choice.name;
    }
    let item = this._findItem(foodName);
    if (!item) return { ok: false, error: `no ${foodName} in inventory` };
    const special = Boolean(FOODS[foodName]?.special) || /potion|milk_bucket/.test(foodName);
    if (Number(this.bot.food) >= 20 && !special) return { ok: false, error: 'not hungry' };
    if (this.bot.usingHeldItem) return { ok: false, code: 'ITEM_IN_USE', error: 'another item is already in use' };

    this._eating = true;
    // Pause the walk for the bite. A running pathfinder re-equips tools and
    // cancels the eat halfway through.
    const pathfinder = this.bot.pathfinder;
    const pausedGoal = pathfinder && typeof pathfinder.setGoal === 'function'
      ? (pathfinder.goal || this.bot.pathfinder.goal || null)
      : null;
    const motionToken = this._motion ? this._motion.token : null;
    try {
      if (pausedGoal) {
        try { pathfinder.setGoal(null); } catch (_) { /* optional */ }
      }
      try {
        await this._withTimeout(this.bot.equip(item, 'hand'), 2000, 'equipping food timed out');
      } catch (err) {
        return { ok: false, error: err.message };
      }
      // Re-check before the bite: another caller may have eaten meanwhile, and
      // the server is authoritative about hunger.
      if (Number(this.bot.food) >= 20 && !special) return { ok: false, error: 'not hungry' };
      const held = this._findItem(foodName) || item;
      if (!held) return { ok: false, error: `no ${foodName} in inventory` };
      try {
        await this._withTimeout(this.bot.consume(), 5000, 'eating timed out', () => {
          try { this.bot.deactivateItem(); } catch (_) { /* optional */ }
        });
      } catch (err) {
        return { ok: false, error: err.message };
      }
      this.stats.eaten++;
      this.health = this.bot.health;
      this.food = this.bot.food;
      this._syncInventory();
      return { ok: true, item: foodName, food: this.food };
    } finally {
      this._eating = false;
      // Resume only when this call still owns the movement slot; a superseded
      // walk must not have its goal restored behind the winner's back.
      if (pausedGoal && this.bot.pathfinder && typeof this.bot.pathfinder.setGoal === 'function'
        && (!this._motion || this._motion.token === motionToken)) {
        try { this.bot.pathfinder.setGoal(pausedGoal); } catch (_) { /* optional */ }
      }
    }
  }

  /** Current respawn anchor as reported by the server. */
  get spawnPoint() {
    const point = this.bot && this.bot.spawnPoint;
    if (!point || ![point.x, point.y, point.z].every((value) => Number.isFinite(Number(value)))) return null;
    return { x: Number(point.x), y: Number(point.y), z: Number(point.z) };
  }

  /** The foot half of a bed; a click on the head is not guaranteed to set it. */
  _bedFoot(pos) {
    const block = this._blockAt(pos);
    if (!block || !BED_NAMES.has(block.name)) return null;
    let properties = {};
    try {
      properties = typeof block.getProperties === 'function' ? (block.getProperties() || {}) : (block.properties || {});
    } catch (_) { properties = {}; }
    const part = String(properties.part || '').toLowerCase();
    if (part === 'foot') return { block, position: { ...pos }, part };
    for (const [dx, dz] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
      const neighbourPos = { x: pos.x + dx, y: pos.y, z: pos.z + dz };
      const neighbour = this._blockAt(neighbourPos);
      if (!neighbour || neighbour.name !== block.name) continue;
      let neighbourProperties = {};
      try {
        neighbourProperties = typeof neighbour.getProperties === 'function' ? (neighbour.getProperties() || {}) : (neighbour.properties || {});
      } catch (_) { neighbourProperties = {}; }
      if (String(neighbourProperties.part || '').toLowerCase() === 'foot') {
        return { block: neighbour, position: { ...neighbourPos }, part: 'foot' };
      }
    }
    // No usable block state: vanilla accepts either half, so keep the block the
    // caller named rather than refusing to set a spawn point.
    return { block, position: { ...pos }, part: part || 'unknown' };
  }

  /**
   * Set the server-side respawn anchor by interacting with a real bed. The
   * server answers with a spawn_position packet, which mineflayer exposes as
   * bot.spawnPoint; a call that returns without that acknowledgement is
   * reported as unverified instead of being counted as a success.
   */
  async setSpawnPoint(bedPos) {
    const check = this._assertReady();
    if (check) return check;
    const foot = this._bedFoot(bedPos);
    if (!foot) return { ok: false, error: 'no bed at position', code: 'NO_BED' };
    if (distance(this.position, foot.position) > 4) {
      const move = await this.goTo(foot.position, { range: 2, timeoutMs: 5000, priority: 'task', owner: 'set-spawn' });
      if (move && move.ok === false) return { ok: false, error: move.error || 'cannot reach the bed', code: 'UNREACHABLE', bed: foot.position };
    }
    try {
      await this.bot.activateBlock(foot.block);
    } catch (err) {
      return { ok: false, error: err.message || 'bed interaction failed', code: 'SPAWN_REJECTED', bed: foot.position };
    }
    const deadline = this.now() + 1500;
    let spawn = this.spawnPoint;
    while (this.now() < deadline) {
      if (spawn && distance(spawn, foot.position) <= 2.5) {
        return { ok: true, verified: true, bed: foot.position, spawnPoint: { ...spawn }, position: { ...spawn } };
      }
      await sleep(100);
      spawn = this.spawnPoint;
    }
    // Some servers set the respawn point silently. The interaction was sent
    // and accepted (no protocol error), but the anchor could not be confirmed.
    return {
      ok: true, verified: false, bed: foot.position,
      spawnPoint: spawn ? { ...spawn } : null, position: spawn ? { ...spawn } : null,
      note: 'bed interaction sent but the server did not send a spawn_position update'
    };
  }

  async sleep(bedPos) {
    const check = this._assertReady();
    if (check) return check;
    const block = this._blockAt(bedPos);
    if (!block || !BED_NAMES.has(block.name)) return { ok: false, error: 'no bed at position' };
    try {
      await this.goTo(bedPos, { range: 2 });
      await this.bot.sleep(block);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    this.isSleeping = true;
    return { ok: true, slept: true };
  }

  async wake() {
    if (this.bot && this.isSleeping) this.bot.wake();
    this.isSleeping = false;
    return { ok: true };
  }

  /**
   * Open a villager and expose its trades in the same shape MockBot uses, so
   * the auto-trading controller runs unchanged in simulation and live.
   *
   * A "fisherman" is identified by its trade table (a villager that buys
   * string for emeralds), not by profession metadata: the metadata index moves
   * between protocol versions, the trade table does not.
   */
  async openVillager(entity) {
    const check = this._assertReady();
    if (check) return check;
    const id = entity && typeof entity === 'object' ? entity.id : entity;
    const raw = this.bot && this.bot.entities ? this.bot.entities[Number(id)] : null;
    if (!raw) return { ok: false, error: `no entity with id ${id} is loaded` };
    let window;
    try {
      window = await this.bot.openVillager(raw);
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : String(err) };
    }
    const trades = Array.isArray(window.trades) ? window.trades.map((trade, index) => ({
      index,
      input: trade.inputItem1 ? { name: trade.inputItem1.name, count: Number(trade.realPrice) || Number(trade.inputItem1.count) || 1 } : null,
      secondInput: trade.hasItem2 && trade.inputItem2 ? { name: trade.inputItem2.name, count: Number(trade.inputItem2.count) || 1 } : null,
      output: trade.outputItem ? { name: trade.outputItem.name, count: Number(trade.outputItem.count) || 1 } : null,
      uses: Number(trade.nbTradeUses) || 0,
      maxUses: Number(trade.maximumNbTradeUses) || 0,
      get disabled() { return this.uses >= this.maxUses || trade.tradeDisabled === true; }
    })) : [];
    return {
      ok: true,
      entity: {
        id: raw.id,
        name: raw.name || raw.username || 'villager',
        type: raw.type || 'villager',
        // Profession metadata is version-specific; the trade table is the
        // authority for whether this villager buys string.
        profession: null,
        position: raw.position ? this._vec(raw.position) : null
      },
      trades,
      trade: async (index, count = 1) => {
        // Read the counts before the click: the emeralds arrive in a separate
        // set_slot packet, so a caller that measured immediately saw the
        // pre-trade inventory and reported a successful trade as unverified.
        // `this` is the RealBot: an arrow function keeps openVillager\'s scope.
        const before = this._inventorySignature();
        try {
          await window.trade(index, count);
          const settled = await this._awaitInventorySettle(before, 700);
          return { ok: true, count, settled };
        } catch (err) {
          return { ok: false, error: err && err.message ? err.message : String(err) };
        }
      },
      close: async () => {
        // A merchant window is the villager entity itself (`openEntity` returns
        // it), so prefer whatever the client currently has open over the entity
        // captured when the trade began.
        const current = this.bot && this.bot.currentWindow;
        const target = current && typeof current === 'object' && current.id !== undefined ? current : window;
        try { await this.bot.closeWindow(target); } catch (_) { /* already closed */ }
        return { ok: true };
      }
    };
  }

  async openContainer(pos) {
    const check = this._assertReady();
    if (check) return check;
    const block = this._blockAt(pos);
    if (!block) return { ok: false, error: 'chunk not loaded' };
    let window;
    try {
      window = await this.bot.openContainer(block);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const self = this;
    let closed = false;
    // The server can close the window at any time (another player, a plugin,
    // a chunk unload). Without this listener the wrapper kept reporting an
    // open container and every later withdraw silently did nothing.
    const onWindowClose = (window) => {
      if (window && window !== self.bot.currentWindow) return;
      closed = true;
      try { self.bot.removeListener('windowClose', onWindowClose); } catch (_) { /* optional */ }
    };
    if (typeof this.bot.on === 'function') this.bot.on('windowClose', onWindowClose);
    const readItems = () => {
      const out = {};
      try {
        for (const item of window.containerItems()) out[item.name] = (out[item.name] || 0) + item.count;
      } catch (_) { /* a closed window is snapshotted by the last successful read */ }
      return out;
    };
    let lastItems = readItems();
    const snapshot = () => ({ ...lastItems });
    return {
      ok: true,
      position: { ...pos },
      get closed() { return closed; },
      items: snapshot,
      withdraw: async (itemName, count = 1) => {
        if (closed) return { ok: false, code: 'WINDOW_CLOSED', error: 'container is closed' };
        const before = self.countItem(itemName);
        let error = null;
        try {
          const matches = window.containerItems().filter((i) => i.name === itemName);
          let remaining = Math.max(1, Number(count) || 1);
          for (const item of matches) {
            if (remaining <= 0) break;
            const take = Math.min(item.count, remaining);
            await window.withdraw(item.type, null, take);
            remaining -= take;
          }
        } catch (err) {
          error = err.message;
        }
        // The requested count is not evidence. Measure the inventory change;
        // the old code reported the whole request as withdrawn even when the
        // server rejected it or the inventory was full. Inventory updates trail
        // the container click, so poll briefly before calling it a failure.
        let gained = 0;
        for (let attempt = 0; attempt < 10; attempt++) {
          self._syncInventory();
          gained = Math.max(0, self.countItem(itemName) - before);
          if (gained > 0) break;
          await sleep(75);
        }
        lastItems = readItems();
        const requested = Math.max(1, Number(count) || 1);
        if (gained <= 0) return { ok: false, error: error || 'no item was withdrawn', item: itemName, count: 0 };
        return { ok: true, item: itemName, count: gained, requested, partial: gained < requested, error: error || undefined };
      },
      deposit: async (itemName, count = 1) => {
        if (closed) return { ok: false, code: 'WINDOW_CLOSED', error: 'container is closed' };
        const before = self.countItem(itemName);
        let error = null;
        try {
          const matches = self.bot.inventory.items().filter((i) => i.name === itemName);
          let remaining = Math.max(1, Number(count) || 1);
          for (const item of matches) {
            if (remaining <= 0) break;
            const put = Math.min(item.count, remaining);
            await window.deposit(item.type, null, put);
            remaining -= put;
          }
        } catch (err) {
          error = err.message;
        }
        // Deposits are measured the same way: no inventory decrease means no
        // item actually entered the container.
        let removed = 0;
        for (let attempt = 0; attempt < 10; attempt++) {
          self._syncInventory();
          removed = Math.max(0, before - self.countItem(itemName));
          if (removed > 0) break;
          await sleep(75);
        }
        lastItems = readItems();
        const requested = Math.max(1, Number(count) || 1);
        if (removed <= 0) return { ok: false, error: error || 'no item was deposited', item: itemName, count: 0 };
        return { ok: true, item: itemName, count: removed, requested, partial: removed < requested, error: error || undefined };
      },
      close: async () => {
        if (typeof self.bot.removeListener === 'function') {
          try { self.bot.removeListener('windowClose', onWindowClose); } catch (_) { /* optional */ }
        }
        if (!closed) {
          lastItems = readItems();
          closed = true;
          try { window.close(); } catch (_) { /* already closed */ }
        }
        return { ok: true, items: snapshot() };
      }
    };
  }

  async closeContainer() { return { ok: true }; }

  async tossItem(itemName, count = 1) {
    const check = this._assertReady();
    if (check) return check;
    const item = this._findItem(itemName);
    if (!item) return { ok: false, error: 'not held' };
    const before = this.countItem(itemName);
    try {
      await this.bot.toss(item.type, null, Math.min(count, item.count));
    } catch (err) {
      return { ok: false, error: err.message };
    }
    // The toss packet is client -> server; the inventory correction arrives a
    // tick or two later. Poll briefly before declaring the drop unconfirmed.
    let dropped = 0;
    for (let attempt = 0; attempt < 10; attempt++) {
      this._syncInventory();
      dropped = Math.max(0, before - this.countItem(itemName));
      if (dropped > 0) break;
      await sleep(75);
    }
    if (dropped <= 0) return { ok: false, error: 'server did not confirm the toss', item: itemName, count: 0 };
    return { ok: true, item: itemName, count: dropped, requested: Math.min(count, item.count) };
  }

  /** Drop only a short allow-list of junk; combat gear, totems, food and valuables are never touched. */
  async dropJunk() {
    const check = this._assertReady();
    if (check) return check;
    const junk = new Set(['dirt', 'gravel', 'andesite', 'diorite', 'granite', 'tuff', 'cobblestone', 'netherrack']);
    const dropped = [];
    const items = this.bot.inventory && typeof this.bot.inventory.items === 'function' ? this.bot.inventory.items() : [];
    for (const item of items) {
      if (dropped.length >= 3) break;
      if (!junk.has(item.name)) continue;
      try {
        await this.bot.toss(item.type, null, item.count);
        dropped.push({ name: item.name, count: item.count });
      } catch (err) { return { ok: false, error: err.message, dropped }; }
    }
    this._syncInventory();
    return { ok: true, dropped, preservedCombatItems: true };
  }

  /** Move combat items into stable hotbar slots without displacing other protected combat gear. */
  async layoutHotbar() {
    const check = this._assertReady();
    if (check) return check;
    const inventory = this.bot.inventory;
    if (!inventory || !Array.isArray(inventory.slots) || typeof this.bot.moveSlotItem !== 'function') {
      return { ok: false, error: 'adapter cannot reorder the hotbar' };
    }
    const desired = [
      ['sword', 36, (name) => /_sword$/.test(name)],
      ['axe', 37, (name) => /_axe$/.test(name)],
      ['ranged', 38, (name) => name === 'bow' || name === 'crossbow'],
      ['golden_apple', 39, (name) => name === 'golden_apple' || name === 'enchanted_golden_apple'],
      ['potion', 40, (name) => /potion$/.test(name)],
      ['pickaxe', 41, (name) => /_pickaxe$/.test(name)],
      ['food', 42, (name) => Boolean(FOODS[name])],
      ['water_bucket', 43, (name) => name === 'water_bucket']
    ];
    const protectedItem = (name) => /_sword$|_axe$|bow|crossbow|potion|golden_apple|totem_of_undying|shield|_pickaxe$|_helmet$|_chestplate$|_leggings$|_boots$|elytra|trident|mace/.test(name) || Boolean(FOODS[name]);
    const moved = [];
    const skipped = [];
    for (const [key, dest, match] of desired) {
      const item = Object.values(inventory.slots).find((slot) => slot && match(slot.name));
      if (!item) continue;
      if (item.slot === dest) continue;
      const occupant = inventory.slots[dest];
      if (occupant && protectedItem(occupant.name)) { skipped.push({ key, reason: `slot ${dest} holds ${occupant.name}` }); continue; }
      try {
        await this.bot.moveSlotItem(item.slot, dest);
        moved.push({ key, item: item.name, from: item.slot, to: dest });
      } catch (err) { skipped.push({ key, reason: err.message }); }
    }
    this._syncInventory();
    return { ok: true, moved, skipped, protected: ['combat gear', 'totems', 'food', 'valuables'] };
  }

  /**
   * Pick up drops around the bot.
   *
   * Ordered and bounded: nearest first, re-selected after each pickup (an
   * entity that a teammate already took is gone), filtered to drops that
   * belong to the dig when a `target` is given, and stopped by one shared
   * deadline. Walking to every item entity in the radius used to take up to
   * a minute, including items on lava and other players' trash.
   */
  async collectDrops(radius = 12, { target = null, deadlineMs = 8000 } = {}) {
    const check = this._assertReady();
    if (check) return check;
    // Item entities spawn on the server tick after the block breaks. Give that
    // tick a chance to arrive before scanning, or a real harvest looks empty.
    await sleep(120);
    const deadlineAt = Date.now() + Math.max(500, Number(deadlineMs) || 8000);
    const origin = target && finitePosition(target) ? target : null;
    const safe = (entity) => {
      const pos = entity.position;
      if (![pos.x, pos.y, pos.z].every((value) => Number.isFinite(Number(value)))) return false;
      if (distance(pos, this.position) > radius) return false;
      // Never walk into lava, fire or a deep fall for a drop.
      const feet = this._blockAt(pos);
      const below = this._blockAt({ x: pos.x, y: pos.y - 1, z: pos.z });
      for (const block of [feet, below]) {
        if (!block) continue;
        if (UNEASY_BLOCKS.has(block.name)) return false;
      }
      if (Number(pos.y) < Number(this.position.y) - 6) return false;
      return true;
    };
    const candidates = () => Object.values(this.bot.entities || {})
      .filter((entity) => entity && entity.name === 'item' && entity.position && safe(entity))
      .filter((entity) => {
        if (!origin) return true;
        // A dig's drops land on or next to the broken block. A teammate's drop
        // eight blocks away is not ours to chase.
        return distance(entity.position, origin) <= 3.5;
      })
      .sort((a, b) => distance(a.position, this.position) - distance(b.position, this.position));
    this._syncInventory();
    const beforeInventory = { ...this.inventory };
    const approached = [];
    const seen = new Set();
    while (Date.now() < deadlineAt) {
      const next = candidates().find((entity) => !seen.has(entity.id));
      if (!next) break;
      seen.add(next.id);
      // Re-check that the entity still exists: it may have been picked up by a
      // teammate while we were walking to the previous one.
      if (!this.bot.entities || !this.bot.entities[next.id]) continue;
      // A crop drop lands on the block the bot just broke. Asking the
      // pathfinder to walk one block to an item already inside pickup range
      // added a full navigation attempt per harvested crop.
      const near = distance(next.position, this.position) <= 0.75;
      let reached = true;
      let error = null;
      if (!near) {
        const budget = Math.max(500, Math.min(6000, deadlineAt - Date.now()));
        const move = await this.goTo(next.position, { range: 1, timeoutMs: budget });
        reached = move.ok !== false;
        error = move.error;
      }
      approached.push({ id: next.id, ok: reached, error });
      // Reaching the item is not the same as owning it. Wait briefly for the
      // pickup packet so the inventory delta below is meaningful.
      if (reached) await sleep(near ? 40 : 80);
    }
    this._syncInventory();
    const gained = this._inventoryDelta(beforeInventory);
    const collected = this._deltaTotal(gained);
    // A path success used to be counted as a pickup. Report only items that
    // actually entered the inventory; if item entities were present but
    // nothing was gained, say so instead of claiming success.
    const noPickup = approached.length > 0 && collected === 0;
    return {
      ok: !noPickup,
      collected,
      items: gained,
      approached: approached.filter((entry) => entry.ok).length,
      candidates: approached.length,
      timedOut: Date.now() >= deadlineAt,
      error: noPickup ? 'no dropped item entered the inventory' : undefined
    };
  }

  _vehicleInfo(vehicle = this.bot && this.bot.vehicle) {
    if (!vehicle) return null;
    return {
      id: vehicle.id,
      type: vehicle.type || null,
      name: vehicle.name || vehicle.type || null,
      position: vehicle.position ? this._vec(vehicle.position) : null
    };
  }

  /**
   * Place a boat on an observed water block. Mineflayer's placeEntity waits
   * for the matching Boat entity to appear near the clicked face, so a thrown
   * placement is reported as a failure instead of a phantom mount.
   */
  async placeBoat(waterPos, itemName = null) {
    const check = this._assertReady();
    if (check) return check;
    this._syncInventory();
    if (!this.bot || typeof this.bot.placeEntity !== 'function') return { ok: false, error: 'mineflayer does not expose placeEntity' };
    if (this.bot.vehicle) return { ok: false, error: 'already in a vehicle' };
    if (!finitePosition(waterPos)) return { ok: false, error: 'invalid boat placement position' };
    const { Vec3 } = require('vec3');
    const water = new Vec3(Math.floor(waterPos.x), Math.floor(waterPos.y), Math.floor(waterPos.z));
    const block = this.bot.blockAt(water);
    if (!block || block.name !== 'water') return { ok: false, error: 'boat placement needs a water block' };
    const above = this.bot.blockAt(water.offset(0, 1, 0));
    const above2 = this.bot.blockAt(water.offset(0, 2, 0));
    if (!above || !above2 || !EMPTY_BLOCKS.has(above.name) || !EMPTY_BLOCKS.has(above2.name)) {
      return { ok: false, error: 'no air above the water for a boat and passenger' };
    }
    const item = itemName && this.countItem(itemName) > 0 ? itemName : this.boatItem();
    if (!item) return { ok: false, error: 'no boat item in inventory' };
    const equip = await this.equipItem(item);
    if (equip.ok === false) return { ok: false, error: equip.error || `could not equip ${item}` };
    let entity;
    try {
      // A water block is the placement reference; a top-face click spawns the
      // boat in the cell above it, which is exactly where a passenger sits.
      entity = await this.bot.placeEntity(block, new Vec3(0, 1, 0));
    } catch (err) {
      return { ok: false, error: err.message || 'server rejected boat placement' };
    }
    if (!entity) return { ok: false, error: 'server did not confirm a boat entity' };
    this._syncInventory();
    this.stats.boatsPlaced = (this.stats.boatsPlaced || 0) + 1;
    return {
      ok: true, item,
      entity: { id: entity.id, name: entity.name || 'boat', position: this._vec(entity.position) }
    };
  }

  async mountVehicle(entityOrId) {
    const check = this._assertReady();
    if (check) return check;
    if (!this.bot) return { ok: false, error: 'not connected' };
    if (this.bot.vehicle) {
      const kind = String(this.bot.vehicle.name || this.bot.vehicle.type || '').toLowerCase();
      if (kind !== 'boat' && !kind.endsWith('_boat')) {
        return { ok: false, error: `already in a non-boat vehicle (${kind || 'unknown'})` };
      }
      this.vehicle = this._vehicleInfo();
      return { ok: true, already: true, vehicle: this.vehicle };
    }
    const id = entityOrId && typeof entityOrId === 'object' ? entityOrId.id : entityOrId;
    const entity = this.bot.entities[Number(id)];
    if (!entity) return { ok: false, error: 'boat entity not found in the client world' };
    const kind = String(entity.name || entity.type || '').toLowerCase();
    if (kind !== 'boat' && !kind.endsWith('_boat')) return { ok: false, error: `entity ${kind || 'unknown'} is not a boat` };
    try {
      this.bot.mount(entity);
    } catch (err) {
      return { ok: false, error: err.message || 'server rejected the mount' };
    }
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (this.bot.vehicle && Number(this.bot.vehicle.id) === Number(entity.id)) {
        this.vehicle = this._vehicleInfo();
        // The passenger position packet can trail the mount confirmation.
        // Adopt the hull position now so the controller's first water check
        // does not mistake a successful mount for a beached boat.
        if (this.vehicle.position) this.position = { ...this.vehicle.position };
        this.stats.boatMounts = (this.stats.boatMounts || 0) + 1;
        return { ok: true, vehicle: this.vehicle, verified: true };
      }
      await sleep(50);
    }
    return { ok: false, error: 'server did not confirm the mount', entity: { id: entity.id } };
  }

  async dismountVehicle() {
    const check = this._assertReady();
    if (check) return check;
    if (!this.bot || !this.bot.vehicle) {
      this.vehicle = null;
      return { ok: true, already: true, vehicle: null };
    }
    const hull = this._vehicleInfo();
    try {
      this.bot.dismount();
    } catch (err) {
      return { ok: false, error: err.message || 'server rejected the dismount' };
    }
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (!this.bot.vehicle) {
        this.vehicle = null;
        this.stats.boatDismounts = (this.stats.boatDismounts || 0) + 1;
        return {
          ok: true, vehicle: null, boat: hull,
          position: this._vec(this.bot.entity && this.bot.entity.position)
        };
      }
      await sleep(50);
    }
    return { ok: false, error: 'server did not confirm the dismount' };
  }

  /**
   * Break an empty boat with one hit so the server drops its item, then verify
   * the inventory increase. A boat that vanishes without a drop is reported as
   * unrecovered instead of pretending the item came back.
   */
  async pickupBoat(entityOrId) {
    const check = this._assertReady();
    if (check) return check;
    const id = entityOrId && typeof entityOrId === 'object' ? entityOrId.id : entityOrId;
    if (!id) return { ok: false, error: 'no boat entity to recover' };
    const entity = this.bot.entities[Number(id)];
    if (!entity) return { ok: true, recovered: false, gone: true };
    if (Array.isArray(entity.passengers) && entity.passengers.length) {
      return { ok: false, error: 'boat is occupied', recovered: false };
    }
    if (this.bot.vehicle) return { ok: false, error: 'still in a vehicle', recovered: false };
    this._syncInventory();
    const before = this._boatCount();
    if (typeof this.bot.attack !== 'function') return { ok: false, error: 'mineflayer does not expose attack', recovered: false };
    try {
      this.bot.attack(entity);
    } catch (err) {
      return { ok: false, error: err.message || 'server rejected the boat hit', recovered: false };
    }
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      if (!this.bot.entities[Number(id)]) break;
      await sleep(50);
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      this._syncInventory();
      if (this._boatCount() > before) {
        this.stats.boatsRecovered = (this.stats.boatsRecovered || 0) + 1;
        return { ok: true, recovered: true, item: this.boatItem(), position: entity.position ? this._vec(entity.position) : null };
      }
      await sleep(100);
    }
    return {
      ok: true, recovered: false,
      gone: !this.bot.entities[Number(id)],
      error: 'boat disappeared without an item drop'
    };
  }

  _boatCount() {
    return Object.entries(this.inventory || {})
      .filter(([name]) => /(^|_)boat$/.test(name))
      .reduce((sum, [, count]) => sum + (Number(count) || 0), 0);
  }

  async steerBoat({ lookAt = null, forward = 0, strafe = 0 } = {}) {
    const check = this._assertReady();
    if (check) return check;
    if (!this.bot || !this.bot.vehicle) return { ok: false, error: 'not in a boat' };
    const f = Math.max(-1, Math.min(1, Math.round(Number(forward) || 0)));
    const s = Math.max(-1, Math.min(1, Math.round(Number(strafe) || 0)));
    if (lookAt && finitePosition(lookAt)) {
      const { Vec3 } = require('vec3');
      try {
        await this.bot.lookAt(new Vec3(Number(lookAt.x), Number(lookAt.y), Number(lookAt.z)), true);
      } catch (err) {
        return { ok: false, error: err.message || 'look rejected while steering' };
      }
    }
    this.bot.moveVehicle(s, f);
    this.stats.boatSteps = (this.stats.boatSteps || 0) + 1;
    return { ok: true, forward: f, strafe: s, vehicle: this._vehicleInfo() };
  }

  boatStatus() {
    this._syncInventory();
    const vehicle = this._vehicleInfo();
    const position = this.bot && this.bot.entity ? this.bot.entity.position : null;
    let water = false;
    if (position) {
      const { Vec3 } = require('vec3');
      // The passenger packet trails the hull by a tick and a bobbing boat sits
      // above its water block, so scan down instead of trusting y - 0.4.
      const top = Math.floor(position.y) + 1;
      for (let y = top; y >= top - 3 && !water; y--) {
        const block = this.bot.blockAt(new Vec3(Math.floor(position.x), y, Math.floor(position.z)));
        const above = this.bot.blockAt(new Vec3(Math.floor(position.x), y + 1, Math.floor(position.z)));
        if (!block || !FLUID_BLOCKS.has(block.name) || block.name === 'lava' || block.name === 'flowing_lava') continue;
        if (above && ['air', 'cave_air', 'void_air'].includes(above.name)) water = true;
      }
    }
    return {
      supported: typeof (this.bot && this.bot.placeEntity) === 'function',
      mounted: Boolean(vehicle),
      item: this.boatItem(),
      vehicle,
      water,
      stats: { placed: this.stats.boatsPlaced || 0, mounts: this.stats.boatMounts || 0, dismounts: this.stats.boatDismounts || 0, steps: this.stats.boatSteps || 0 }
    };
  }

  async craft(itemName, count = 1) {
    const check = this._assertReady();
    if (check) return check;
    const mcData = require('minecraft-data')(this.bot.version);
    const item = mcData.itemsByName[itemName];
    if (!item) return { ok: false, error: `unknown item ${itemName}` };
    this._syncInventory();
    const before = this.countItem(itemName);
    let recipes = [];
    try { recipes = this.bot.recipesFor(item.id, null, 1, null) || []; } catch (_) { recipes = []; }
    try {
      if (!recipes.length) {
        const table = this.bot.findBlock({ matching: mcData.blocksByName.crafting_table.id, maxDistance: 6 });
        if (!table) return { ok: false, error: `no recipe available for ${itemName}` };
        const tableRecipes = this.bot.recipesFor(item.id, null, 1, table) || [];
        if (!tableRecipes.length) return { ok: false, error: `no recipe available for ${itemName}` };
        await this.bot.craft(tableRecipes[0], count, table);
      } else {
        await this.bot.craft(recipes[0], count, null);
      }
    } catch (err) {
      return { ok: false, error: err.message };
    }
    // The crafting operation completing is not proof of the output stack.
    // Report the measured gain; a rejected craft must not look successful.
    let produced = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      this._syncInventory();
      produced = Math.max(0, this.countItem(itemName) - before);
      if (produced > 0) break;
      await sleep(100);
    }
    if (produced <= 0) return { ok: false, error: `server did not confirm the crafted ${itemName}`, item: itemName, count: 0 };
    this.stats.crafted++;
    return { ok: true, item: itemName, count: produced, requested: Math.max(1, Number(count) || 1), verified: true };
  }

  async smelt(input, count = 1) {
    const check = this._assertReady();
    if (check) return check;
    const mcData = require('minecraft-data')(this.bot.version);
    const fuel = this._findItem('coal') || this._findItem('oak_planks') || this._findItem('charcoal');
    if (!fuel) return { ok: false, error: 'no fuel' };
    const inputItem = this._findItem(input);
    if (!inputItem) return { ok: false, error: `no ${input}` };
    const furnaceBlock = this.bot.findBlock({ matching: [mcData.blocksByName.furnace.id, mcData.blocksByName.blast_furnace.id, mcData.blocksByName.smoker.id], maxDistance: 6 });
    if (!furnaceBlock) return { ok: false, error: 'no furnace nearby' };
    this._syncInventory();
    const beforeInventory = { ...this.inventory };
    let window;
    try {
      window = await this.bot.openFurnace(furnaceBlock);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    let error = null;
    try {
      if (typeof window.putInput === 'function') {
        await window.putInput(inputItem.type, null, Math.min(count, inputItem.count));
        await window.putFuel(fuel.type, null, Math.min(fuel.count, Math.max(1, Math.ceil(count / 8))));
      } else {
        error = 'furnace window does not expose input slots';
      }
      if (!error) {
        // Poll the output slot rather than sleeping a fixed guess. A slow
        // server tick or a partially fuelled batch used to be reported as a
        // successful smelt without any ingot ever leaving the furnace.
        const deadline = Date.now() + Math.min(15000, 1500 + Math.max(1, Number(count) || 1) * 1000);
        let output = null;
        while (Date.now() < deadline) {
          try { output = window.outputItem ? window.outputItem() : null; } catch (_) { output = null; }
          if (output) break;
          await sleep(250);
        }
        if (!output) error = 'furnace produced no output before the timeout';
        else if (typeof window.takeOutput === 'function') await window.takeOutput();
        else error = 'furnace window does not expose takeOutput';
      }
    } catch (err) {
      error = err.message;
    } finally {
      try { window.close(); } catch (_) { /* closed */ }
    }
    this._syncInventory();
    const gained = this._inventoryDelta(beforeInventory);
    const produced = this._deltaTotal(gained);
    if (error) return { ok: false, error, input, produced: gained, count: produced };
    if (produced <= 0) return { ok: false, error: 'server did not confirm the smelted output', input, produced: {}, count: 0 };
    return { ok: true, input, count: produced, requested: Math.max(1, Number(count) || 1), produced: gained, verified: true };
  }

  async useShield(on) {
    const shield = this._findItem('shield');
    if (!shield) return { ok: false, error: 'no shield' };
    if (on) {
      if (this.getOffhand() !== 'shield') await this.bot.equip(shield, 'off-hand');
      if (typeof this.bot.activateItem === 'function') await this.bot.activateItem(true);
    } else if (typeof this.bot.deactivateItem === 'function') {
      await this.bot.deactivateItem();
    }
    return { ok: true, shield: Boolean(on), offhand: this.getOffhand() };
  }

  async say(message) {
    if (!this.bot) return { ok: false, error: 'not connected' };
    this.bot.chat(String(message).slice(0, 250));
    return { ok: true };
  }

  /**
   * Server-side player list (name, ping, gamemode). This survives render
   * distance, unlike entity scans, so the dashboard can list players who are
   * online but out of sight. Positions still come only from real entities.
   */
  serverPlayers() {
    if (!this.bot || !this.bot.players) return [];
    return Object.entries(this.bot.players)
      .filter(([name, player]) => name !== this.name && player)
      .map(([name, player]) => ({ name, ping: player.ping, gamemode: player.gamemode }));
  }

  async chat(message) { return this.say(message); }

  async lookAt(pos) { if (this.bot && this.ready) await this.bot.lookAt(this._vec3(pos.x, pos.y, pos.z), true); return { ok: true }; }

  async jump() { if (this.bot && this.ready) this.bot.setControlState('jump', true); return { ok: true }; }

  async setControlState(control, state) {
    if (this.bot && this.ready) this.bot.setControlState(control, state);
    return { ok: true };
  }

  async damage() { return { ok: false, error: 'cannot damage a live bot directly' }; }

  async respawn() {
    if (!this.bot) return { ok: false, error: 'not connected' };
    if (typeof this.bot.respawn === 'function') this.bot.respawn();
    else this.bot._client.write('client_command', { actionId: 0 });
    return { ok: true };
  }

  onChat(listener) {
    this._chatListeners.add(listener);
    return () => this._chatListeners.delete(listener);
  }

  get chatLog() { return this._chatLog.slice(-50); }

  /**
   * Keep-alive verification only.
   *
   * A swing every 30s is a real animation packet, not a position change, and
   * proves the session is writable. V6 does not send synthetic movement to
   * defeat idle-kick plugins: the fix for a frozen client is the real 20 tps
   * client tick loop, not fabricated walking or jumping.
   */
  _startAntiAfk() {
    this._stopAntiAfk();
    this._antiAfkTimer = setInterval(() => this._antiAfkPulse(), 30000);
    if (typeof this._antiAfkTimer.unref === 'function') this._antiAfkTimer.unref();
  }

  _antiAfkPulse() {
    if (!this.ready || !this.bot) return;
    this._checkKeepAlive();
    try {
      if (typeof this.bot.swingArm === 'function') this.bot.swingArm();
      this._antiAfkPulses += 1;
    } catch (_) { /* an animation must never drop the session */ }
  }

  _stopAntiAfk() {
    if (this._antiAfkTimer) clearInterval(this._antiAfkTimer);
    this._antiAfkTimer = null;
    if (this._antiAfkJumpTimer) clearTimeout(this._antiAfkJumpTimer);
    this._antiAfkJumpTimer = null;
  }

  async disconnect(reason = 'shutdown', { generation: expectedGeneration = null } = {}) {
    const generation = this.connection.generation;
    if (expectedGeneration !== null && expectedGeneration !== generation) {
      return { ok: true, stale: true, generation };
    }
    if (this._cleanupGeneration === generation) return { ok: true, already: true };
    this._cleanupGeneration = generation;
    this._transportDead = true;
    // Capture before any cleanup changes the state the operator is trying to
    // diagnose. The first capture for a generation is the one kept.
    const snapshot = this._captureDisconnectSnapshot(reason || 'disconnected');
    if (this._respawnTimer) { clearTimeout(this._respawnTimer); this._respawnTimer = null; }
    this._stopAntiAfk();
    this._unlockMovement();
    this._stopClientTicker(`disconnect: ${reason}`);
    if (!this.connection.terminal) this.connection.close(reason || 'disconnected');
    this._failTcpWaiters(reason || 'disconnected');
    this._failLoginWaiters(reason || 'disconnected');
    this._restoreClientTrace();
    this._cancelMotion(`disconnect: ${reason}`, { stop: true });
    if (snapshot.ready) this.lastSessionEndedAt = this.now();
    const bot = this.bot;
    this.bot = null;
    try { if (bot) bot.quit(reason); } catch (_) { /* already gone */ }
    this.connected = false;
    this.spawned = false;
    this.authenticated = false;
    this.authConfirmed = false;
    this._tcpConnected = false;
    this._abortAuth(reason || 'disconnected');
    this._failSpawnWaiters(reason || 'disconnected');
    return { ok: true, sessionId: snapshot.generation };
  }

  /** Server brand exposed by the play protocol; null before login. */
  get serverBrand() {
    return this.bot && this.bot.game && typeof this.bot.game.serverBrand === 'string'
      ? this.bot.game.serverBrand
      : null;
  }

  /** Conservative plugin/protocol capabilities, never guessed from a name list. */
  pluginCapabilities() {
    return detectCapabilities({
      brand: this.serverBrand,
      protocol: this.bot && Number.isFinite(Number(this.bot.protocolVersion)) ? Number(this.bot.protocolVersion) : null,
      version: this.version,
      authProfile: this.authProfile,
      authPromptSeen: this.authPromptSeen
    });
  }

  summary() {
    const base = super.summary();
    return {
      ...base,
      ready: this.ready,
      authMode: this.authMode,
      authProfile: this.authProfile.id,
      authProfileLabel: this.authProfile.label,
      connectionAuth: this.connectionAuth,
      authCommandsEnabled: this.authCommandsEnabled,
      authRegistrationEnabled: this.authProfile.registrationEnabled === true,
      authMaxAttempts: this.authProfile.maxAttempts,
      authAttempts: this.authAttempts,
      authPromptSeen: this.authPromptSeen,
      passwordRequired: this.passwordRequired,
      authenticated: this.authenticated,
      authRequiredManual: this.authRequiredManual,
      authPrompt: this.authPrompt,
      authPromptAt: this.authPromptAt,
      serverBrand: this.serverBrand,
      compatibilities: this.pluginCapabilities(),
      host: this.host,
      port: this.port,
      version: this.version,
      lastError: this.lastError,
      kickKind: this.kickKind,
      retryPaused: this.retryPaused,
      lastEventAt: this.lastEventAt,
      lastSessionEndedAt: this.lastSessionEndedAt,
      lastDisconnect: this.lastDisconnect,
      joinSkin: {
        enabled: false,
        retired: true,
        command: null,
        sent: false,
        at: null,
        result: this._joinSkinResult
      },
      connection: this._connectionSnapshot(),
      keepAlive: { ...this._keepAlive },
      ticker: this._clientTicker ? this._clientTicker.snapshot() : null,
      // Visible on the Connections page. A non-zero count means the process
      // was frozen and movement was deliberately held to avoid a kick.
      stall: {
        recoveries: this._stallRecoveries,
        forcedReanchors: this._forcedReanchors,
        droppedMovements: this._stallDroppedMovements,
        blockedUntil: this._movementBlockedUntil || null
      },
      movement: {
        owner: this._motion ? this._motion.owner : null,
        priority: this._motion ? this._motion.priority : null,
        active: Boolean(this._motion),
        invalidDrops: this._invalidMovementDrops
      },
      navigation: this._navigation ? this._navigation.status() : null,
      vehicle: this._vehicleInfo(),
      lastDeath: this.lastDeath,
      lastDeathMessage: this.lastDeathMessage,
      lastDamageAt: this.lastDamageAt,
      lastAttacker: this.lastAttacker,
      deathHistory: this.deathHistory.slice(-10),
      lastSpawn: this.lastSpawn,
      stageTimings: { ...this.stageTimings },
      uptimeMs: this.uptimeMs,
      stats: { ...this.stats },
      chatLog: this.chatLog.slice(-8)
    };
  }
}

module.exports = { RealBot, HOSTILE, FLUID_BLOCKS };
