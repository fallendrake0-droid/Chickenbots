'use strict';

const crypto = require('crypto');
const { createExcavationPlan, formatPlan } = require('./planner');
const { ExcavationVerifier } = require('./verifier');
const { ExcavationExecutor } = require('./executor');
const { assignRegions, reassignRegion } = require('./regions');
const { createExcavationPlanTasks } = require('../team/plans');
const { config } = require('../config');

/**
 * Excavation lifecycle: preview -> authorise -> start -> (bots execute regions)
 * -> verify with real blocks -> report. Also owns pause/resume/stop/assign.
 */
class ExcavationManager {
  constructor({ coordinator = null, logger = null, now = () => Date.now(), options = {} } = {}) {
    this.coordinator = coordinator;
    this.logger = logger;
    this.now = now;
    this.options = {
      maxBlocks: config.excavation.maxBlocks,
      maxDepth: config.excavation.maxDepth,
      preserveOres: config.excavation.preserveOres,
      protectedDefault: config.excavation.protectedDefault,
      requireConfirmation: config.excavation.requireConfirmation,
      ...options
    };
    this.previews = new Map();
    this.excavations = new Map();
    this.executors = new Map(); // taskId -> executor
    this.adapters = new Map(); // botName -> adapter
    this.inventoryHandler = null; // optional: offload a pressured bot instead of stopping
    this.inventoryCheck = null; // optional: slot-pressure predicate for this bot
    this.seq = 0;
    this.history = [];
  }

  attachBot(name, adapter) { this.adapters.set(name, adapter); return this; }
  detachBot(name) { this.adapters.delete(name); }
  setInventoryHandler(handler) { this.inventoryHandler = typeof handler === 'function' ? handler : null; return this; }
  setInventoryCheck(check) { this.inventoryCheck = typeof check === 'function' ? check : null; return this; }

  _planOptions(opts) {
    return {
      maxBlocks: this.options.maxBlocks,
      maxDepth: this.options.maxDepth,
      preserveOres: this.options.preserveOres,
      protectedDefault: this.options.protectedDefault,
      authorized: Boolean(opts.authorized),
      scanLimit: opts.scanLimit || this.options.scanLimit
    };
  }

  /** Build a plan without starting it. */
  preview(opts) {
    const blockAt = opts.blockAt || this._blockAtFor(opts.bot);
    const surfaceAt = opts.surfaceAt || this._surfaceAtFor(opts.bot);
    const result = createExcavationPlan({
      ...opts,
      blockAt,
      surfaceAt,
      options: this._planOptions(opts)
    });
    if (!result.ok) return result;
    const plan = result.plan;
    // Remember which world/dimension the plan was measured in. Completion
    // verification must not read the region through a bot standing in the
    // Nether (or another world) just because it happens to be first in the map.
    const source = opts.bot && this.adapters.has(opts.bot)
      ? [opts.bot, this.adapters.get(opts.bot)]
      : [...this.adapters.entries()][0];
    plan.sourceBot = source ? source[0] : (opts.bot || null);
    plan.dimension = (source && source[1].dimension) || opts.dimension || null;
    const previewId = `preview-${++this.seq}`;
    plan.previewId = previewId;
    this.previews.set(previewId, plan);
    this._trimPreviews();
    return { ok: true, plan, text: formatPlan(plan), previewId };
  }

  _trimExcavations(max = 100) {
    if (this.excavations.size <= max) return;
    const terminal = new Set(['COMPLETED', 'STOPPED', 'CANCELLED', 'FAILED', 'UNDONE']);
    const removable = [...this.excavations.values()].filter((exc) => terminal.has(exc.status));
    while (this.excavations.size > max && removable.length) {
      this.excavations.delete(removable.shift().id);
    }
  }

  _trimPreviews() {
    while (this.previews.size > 20) {
      const oldest = this.previews.keys().next().value;
      this.previews.delete(oldest);
    }
  }

  _blockAtFor(botName) {
    if (botName && this.adapters.has(botName)) {
      const adapter = this.adapters.get(botName);
      return (pos) => adapter.getBlock(pos);
    }
    // Fall back to any attached adapter.
    const first = this.adapters.values().next().value;
    return first ? (pos) => first.getBlock(pos) : null;
  }

  _surfaceAtFor(botName) {
    const adapter = (botName && this.adapters.get(botName)) || this.adapters.values().next().value;
    if (!adapter || typeof adapter.surfaceAt !== 'function') return null;
    return (x, z) => adapter.surfaceAt(x, z);
  }

  undoPreview(previewId = null) {
    if (previewId) return { ok: this.previews.delete(previewId) };
    const count = this.previews.size;
    this.previews.clear();
    return { ok: true, cleared: count };
  }

  /** Start an excavation. Destructive operations require explicit confirmation. */
  start(opts = {}) {
    // The team coordinator keeps one assignment slot per bot, so two live
    // excavations would fight over the same workers while both board tasks
    // stayed claimed. Refuse the second start instead of corrupting ownership.
    // INCOMPLETE is a finished site whose evidence failed; it owns no live
    // work, so it must not wedge every future start behind a stop command.
    const active = [...this.excavations.values()]
      .filter((e) => ['ACTIVE', 'PAUSED', 'VERIFYING'].includes(e.status))
      .sort((a, b) => b.createdAt - a.createdAt)[0] || null;
    if (active) {
      return {
        ok: false,
        code: 'EXCAVATION_ACTIVE',
        error: `excavation ${active.id} is ${active.status.toLowerCase()}; stop it before starting another`,
        active: this._summary(active)
      };
    }
    const preview = opts.previewId ? this.previews.get(opts.previewId) : null;
    let plan = preview || opts.plan;
    if (!plan) {
      const built = this.preview(opts);
      if (!built.ok) return built;
      plan = built.plan;
    }
    if (plan.authorizationRequired && !opts.authorized) {
      return {
        ok: false,
        error: 'protected player blocks are inside the excavation; repeat with authorisation (authorized: true)',
        requiresAuthorization: true,
        plan,
        text: formatPlan(plan)
      };
    }
    if (this.options.requireConfirmation && !opts.confirm) {
      return { ok: false, error: 'confirmation required: run preview, then start with confirmation', requiresConfirmation: true, plan, text: formatPlan(plan) };
    }
    const supervisor = this.coordinator ? this.coordinator.leader : null;
    const botNames = this.coordinator ? this.coordinator.botNames : [];
    const planRegions = plan.regions && plan.regions.length ? plan.regions : [];
    const uses = planRegions.length ? planRegions : [];
    const assignment = assignRegions(uses, botNames, { supervisor, includeSupervisor: Boolean(opts.team) });
    plan.assignments = assignment.assignments;

    this.seq += 1;
    const excavation = {
      id: `excavation-${this.seq}-${crypto.randomBytes(2).toString('hex')}`,
      sequence: this.seq,
      planId: plan.id,
      plan,
      dimension: plan.dimension || opts.dimension || null,
      sourceBot: plan.sourceBot || opts.bot || null,
      status: 'ACTIVE',
      paused: false,
      createdAt: this.now(),
      createdBy: opts.createdBy || 'console',
      confirmations: { required: true, confirmed: true, authorized: Boolean(opts.authorized) },
      assignments: assignment.assignments,
      supervisor: assignment.supervisor,
      objectiveId: null,
      tasks: [],
      executors: {},
      verification: null,
      report: null,
      notes: []
    };

    // Register with the team board so bots pick the regions up as real tasks.
    if (this.coordinator && opts.createTasks !== false) {
      const objective = this.coordinator.board.createObjective({
        title: `EXCAVATE ${plan.description.dimensions} at ${plan.description.origin}`,
        description: `${plan.mode} excavation, ${plan.volume} blocks`,
        priority: opts.priority || 75,
        progress: { current: 0, target: plan.volume, unit: 'blocks' },
        metadata: { template: 'EXCAVATION', excavationId: excavation.id, planId: plan.id }
      });
      excavation.objectiveId = objective.id;
      const created = createExcavationPlanTasks(this.coordinator.board, {
        objectiveId: objective.id,
        excavationId: excavation.id,
        regions: plan.regions,
        priority: opts.priority || 75
      });
      if (!created.ok) {
        this.coordinator.board.updateObjective(objective.id, { status: 'CANCELLED' });
        return { ok: false, error: created.error };
      }
      excavation.tasks = created.tasks.filter((t) => t.ok).map((t) => {
        const assigned = excavation.assignments.find((a) => a.regionId === (t.region.id || t.region));
        return { taskId: t.task.id, regionId: t.region.id, region: t.region.box, volume: t.region.volume, assignedTo: assigned ? assigned.bot : null };
      });
      // Claim region tasks for the planned bots immediately so allocation is
      // intentional and balanced rather than first-come-first-served.
      for (const entry of excavation.tasks) {
        if (!entry.assignedTo) continue;
        if (entry.assignedTo === supervisor && !opts.team) continue;
        const claim = this.coordinator.board.claim(entry.taskId, entry.assignedTo);
        if (claim.ok) {
          this.coordinator.assignments.set(entry.assignedTo, {
            taskId: entry.taskId,
            type: 'EXCAVATE_REGION',
            label: `Excavate ${entry.regionId}`,
            params: { excavationId: excavation.id, regionId: entry.regionId },
            region: entry.region,
            priority: 75,
            units: { current: 0, target: entry.volume },
            assignedAt: this.now()
          });
          this.coordinator.roles.set(entry.assignedTo, 'EXCAVATOR');
          this.coordinator.board.start(entry.taskId, entry.assignedTo);
        }
      }
    }
    this.excavations.set(excavation.id, excavation);
    this._trimExcavations();
    this._event('started', excavation);
    if (this.coordinator) {
      this.coordinator.comms.send('OBJECTIVE_CREATED', 'system', { objectiveId: excavation.objectiveId, title: 'EXCAVATION', excavationId: excavation.id });
      this.coordinator.memory.setFact('activeExcavation', {
        id: excavation.id,
        bounds: plan.bounds,
        mode: plan.mode,
        origin: plan.origin
      });
    }
    if (this.logger) this.logger.info(`excavation ${excavation.id} started (${plan.mode}, ${plan.volume} blocks)`);
    return { ok: true, excavation, plan, text: formatPlan(plan) };
  }

  get(id = null) {
    if (id) return this.excavations.get(id) || null;
    const active = [...this.excavations.values()].filter((e) => ['ACTIVE', 'PAUSED', 'VERIFYING', 'INCOMPLETE'].includes(e.status));
    // Two starts can share a millisecond. Break that tie by the monotonic
    // sequence so `get()` always returns the newest excavation, not whichever
    // Map insertion happened to come first.
    return active.sort((a, b) => (b.createdAt - a.createdAt) || ((b.sequence || 0) - (a.sequence || 0)))[0] || null;
  }

  list() { return [...this.excavations.values()].map((e) => this._summary(e)); }

  _taskIdsFor(exc) {
    return new Set(((exc && exc.tasks) || []).map((entry) => entry.taskId));
  }

  /**
   * Pause/resume/stop are scoped to one excavation. The executor map is shared
   * by every active excavation, so iterating it directly paused or stopped
   * another site's workers as a side effect.
   */
  _executorsFor(exc) {
    const ids = this._taskIdsFor(exc);
    return [...this.executors.entries()].filter(([taskId]) => ids.has(taskId));
  }

  /** Clear a bot assignment only while it still points at this task. */
  _clearAssignmentForTask(botName, taskId, { completed = false } = {}) {
    if (!this.coordinator) return false;
    const current = this.coordinator.assignments.get(botName);
    if (!current || current.taskId !== taskId) return false;
    this.coordinator.clearAssignment(botName, { completed });
    return true;
  }

  _summary(exc) {
    const tasks = exc.tasks.map((t) => {
      const boardTask = this.coordinator ? this.coordinator.board.getTask(t.taskId) : null;
      const executor = this.executors.get(t.taskId);
      return {
        taskId: t.taskId,
        regionId: t.regionId,
        assignedTo: boardTask ? boardTask.claimedBy : t.assignedTo,
        status: boardTask ? boardTask.status : 'UNKNOWN',
        progress: boardTask ? boardTask.units : { current: 0, target: t.volume },
        executor: executor ? executor.summary() : null
      };
    });
    const totalVolume = exc.tasks.reduce((s, t) => s + (t.volume || 0), 0) || exc.plan.volume;
    const dug = tasks.reduce((s, t) => s + (t.progress.current || 0), 0);
    return {
      id: exc.id,
      status: exc.status,
      paused: exc.paused,
      mode: exc.plan.mode,
      dimensions: exc.plan.description.dimensions,
      origin: exc.plan.description.origin,
      dimension: exc.dimension || null,
      sourceBot: exc.sourceBot || null,
      volume: exc.plan.volume,
      dug,
      progressRatio: totalVolume ? Number(Math.min(1, dug / totalVolume).toFixed(4)) : 0,
      objectiveId: exc.objectiveId,
      supervisor: exc.supervisor,
      assignments: exc.assignments,
      tasks,
      verification: exc.verification ? {
        complete: exc.verification.complete,
        remaining: exc.verification.remaining,
        sampled: exc.verification.sampled,
        forbiddenRemoved: exc.verification.forbiddenRemoved.length,
        checkedAt: exc.verification.checkedAt
      } : null,
      createdAt: exc.createdAt,
      report: exc.report
    };
  }

  status(id = null) {
    const exc = this.get(id);
    if (!exc) return { ok: false, error: 'no active excavation' };
    return { ok: true, excavation: this._summary(exc) };
  }

  pause(id = null) {
    const exc = this.get(id);
    if (!exc) return { ok: false, error: 'no active excavation' };
    if (exc.status !== 'ACTIVE') return { ok: false, error: `cannot pause a ${exc.status} excavation` };
    exc.paused = true;
    exc.status = 'PAUSED';
    for (const [, executor] of this._executorsFor(exc)) executor.pause('excavation paused');
    this._event('paused', exc);
    return { ok: true, excavation: this._summary(exc) };
  }

  resume(id = null) {
    const exc = this.get(id);
    if (!exc) return { ok: false, error: 'no active excavation' };
    if (exc.status !== 'PAUSED') return { ok: false, error: `cannot resume a ${exc.status} excavation` };
    exc.paused = false;
    exc.status = 'ACTIVE';
    for (const [, executor] of this._executorsFor(exc)) executor.resume();
    this._event('resumed', exc);
    return { ok: true, excavation: this._summary(exc) };
  }

  stop(id = null, reason = 'stopped by operator') {
    const exc = this.get(id);
    if (!exc) return { ok: false, error: 'no active excavation' };
    if (['STOPPED', 'COMPLETED', 'CANCELLED'].includes(exc.status)) {
      return { ok: false, error: `excavation is already ${exc.status.toLowerCase()}`, excavation: this._summary(exc) };
    }
    exc.status = 'STOPPED';
    exc.stoppedAt = this.now();
    exc.stopReason = reason;
    for (const [, executor] of this._executorsFor(exc)) executor.stop(reason);
    if (this.coordinator) {
      const board = this.coordinator.board;
      const taskIds = this._taskIdsFor(exc);
      // Every region belongs to this excavation, not only the ones that happen
      // to have a live executor object. Regions claimed before a worker started
      // used to stay ACTIVE with their task lock and spatial region held until
      // the claim TTL, blocking the fleet after a normal stop.
      for (const entry of exc.tasks) {
        const boardTask = board.getTask(entry.taskId);
        if (!boardTask) continue;
        if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(boardTask.status)) continue;
        board.cancel(entry.taskId, reason);
      }
      for (const [botName, assignment] of [...this.coordinator.assignments]) {
        if (assignment && taskIds.has(assignment.taskId)) this.coordinator.clearAssignment(botName);
      }
      const activeFact = this.coordinator.memory.getFact('activeExcavation');
      if (!activeFact || !activeFact.id || activeFact.id === exc.id) {
        this.coordinator.memory.setFact('activeExcavation', null);
      }
      if (exc.objectiveId) {
        const objective = board.getObjective(exc.objectiveId);
        if (objective) board.updateObjective(exc.objectiveId, { status: 'CANCELLED' });
      }
    }
    this._event('stopped', exc);
    return { ok: true, excavation: this._summary(exc) };
  }

  /** Manually assign a bot to a region (and release the previous owner). */
  assign(botName, regionId = null, excavationId = null) {
    const exc = excavationId ? this.get(excavationId) : this.get();
    if (!exc) return { ok: false, error: 'no active excavation' };
    const entry = regionId ? exc.tasks.find((t) => t.regionId === regionId) : exc.tasks.find((t) => !t.assignedTo || t.assignedTo === botName);
    if (!entry) return { ok: false, error: 'region not found' };
    if (!this.coordinator) return { ok: false, error: 'team coordinator unavailable' };
    const current = this.coordinator.board.getTask(entry.taskId);
    if (current && current.claimedBy && current.claimedBy !== botName) {
      this.coordinator.board.release(entry.taskId, current.claimedBy, 'reassigned');
    }
    const claim = this.coordinator.board.claim(entry.taskId, botName, { force: true });
    if (!claim.ok) return { ok: false, error: claim.error };
    this.coordinator.assignments.set(botName, {
      taskId: entry.taskId,
      type: 'EXCAVATE_REGION',
      label: `Excavate ${entry.regionId}`,
      params: { excavationId: exc.id, regionId: entry.regionId },
      region: entry.region,
      priority: 75,
      units: { current: 0, target: entry.volume },
      assignedAt: this.now()
    });
    this.coordinator.roles.set(botName, 'EXCAVATOR');
    entry.assignedTo = botName;
    const assignment = exc.assignments.find((a) => a.regionId === entry.regionId);
    if (assignment) assignment.bot = botName;
    this._event('assigned', { excavation: exc.id, bot: botName, region: entry.regionId });
    return { ok: true, excavation: this._summary(exc) };
  }

  /** Reassign work from a disconnected bot. */
  handleBotDisconnected(botName) {
    const updates = [];
    for (const exc of this.excavations.values()) {
      if (exc.status !== 'ACTIVE' && exc.status !== 'PAUSED') continue;
      const executors = [...this.executors.values()].filter((e) => e.botName === botName);
      for (const executor of executors) executor.stop('bot disconnected');
      const activeNames = this.coordinator
        ? this.coordinator.activeBots().map((bot) => bot.name).filter((name) => name !== botName)
        : [];
      const result = reassignRegion(exc.assignments, botName, activeNames);
      if (result.ok) {
        exc.assignments = result.assignments;
        const activeBots = this.coordinator ? this.coordinator.activeBots().map((b) => b.name) : [];
        for (const assignment of result.assignments.filter((a) => a.reassignedFrom === botName)) {
          if (!activeBots.includes(assignment.bot)) continue;
          this.assign(assignment.bot, assignment.regionId, exc.id);
        }
        updates.push({ excavation: exc.id, moved: result.moved });
        this._event('reassigned', { excavation: exc.id, from: botName });
      }
    }
    return updates;
  }

  /**
   * Run one region task on a bot. Called by the bot scheduler when it picks up
   * an EXCAVATE_REGION task, or directly by tests.
   */
  async executeTask(botName, task, { token = null } = {}) {
    const adapter = this.adapters.get(botName);
    if (!adapter) return { ok: false, error: `no adapter for ${botName}` };
    const excavationId = task.params && task.params.excavationId;
    const regionId = task.params && task.params.regionId;
    const exc = this.excavations.get(excavationId);
    if (!exc) return { ok: false, error: 'unknown excavation' };
    if (['STOPPED', 'COMPLETED', 'CANCELLED', 'FAILED', 'UNDONE'].includes(exc.status)) {
      return { ok: false, error: `excavation is ${exc.status.toLowerCase()}` };
    }
    if (exc.dimension && adapter.dimension && adapter.dimension !== exc.dimension) {
      return { ok: false, error: `bot ${botName} is in ${adapter.dimension}, excavation is in ${exc.dimension}` };
    }
    const region = exc.plan.regions.find((r) => r.id === regionId);
    if (!region) return { ok: false, error: 'unknown region' };
    const board = this.coordinator ? this.coordinator.board : null;
    const boardTask = board ? board.getTask(task.id) : null;
    if (boardTask) {
      // A stale scheduler assignment must never dig on behalf of another bot or
      // after the task reached a terminal state. Ownership is checked against
      // the board, not the caller's copy of the task.
      if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(boardTask.status)) {
        return { ok: false, error: `task is ${boardTask.status.toLowerCase()}` };
      }
      if (!boardTask.claimedBy) {
        return { ok: false, error: 'task is not claimed' };
      }
      if (boardTask.claimedBy !== botName) {
        return { ok: false, error: `task is owned by ${boardTask.claimedBy}` };
      }
    }

    const executor = new ExcavationExecutor({
      botName,
      bot: adapter,
      plan: { ...exc.plan, taskId: task.id },
      region,
      mask: exc.plan._mask || null,
      taskBoard: this.coordinator ? this.coordinator.board : null,
      comms: this.coordinator ? this.coordinator.comms : null,
      logger: this.logger,
      inventoryHandler: this.inventoryHandler,
      inventoryCheck: this.inventoryCheck,
      now: this.now
    });
    if (exc.paused) executor.pause('excavation paused');
    if (token) token.onCancel(() => executor.stop('cancelled'));
    this.executors.set(task.id, executor);
    const summary = await executor.run();
    this.executors.delete(task.id);

    const verifier = new ExcavationVerifier(exc.plan, {
      getBlock: (pos) => adapter.getBlock(pos),
      options: exc.plan.options,
      mask: exc.plan._mask || null
    });
    let verification;
    try {
      verification = verifier.verifyRegion(region);
    } catch (err) {
      // Reading a block can fail when the bot disconnects or its chunk unloads.
      // Leaving the task CLAIMED after a thrown verifier wedged it forever;
      // convert that failure into the ordinary retry path.
      const reason = `excavation verification failed: ${err.message}`;
      if (board) board.fail(task.id, reason, { by: botName, retry: true });
      this._clearAssignmentForTask(botName, task.id);
      if (this.logger) this.logger.error(`${reason} (${excavationId}/${regionId})`);
      this._event('verification_error', { excavation: excavationId, region: regionId, bot: botName, error: err.message });
      return { ok: false, error: reason, executor: summary, verification: null };
    }
    const complete = summary.status === 'completed' && verification.complete;
    if (complete) {
      // The region verifier is the evidence: every target block is absent, so
      // the unit target is met even when some cells were already empty. Record
      // that evidence before completing instead of letting complete() invent it.
      if (board) {
        const live = board.getTask(task.id);
        const terminal = live && ['COMPLETED', 'CANCELLED', 'FAILED'].includes(live.status);
        if (!live || terminal || live.claimedBy !== botName) {
          // The blocks are gone, but this bot no longer owns the task (a claim
          // was preempted or a stop cancelled it while the executor ran). Do
          // not update another owner's units, report success or clear its
          // assignment.
          const why = !live ? 'unknown task' : terminal ? `task is ${live.status.toLowerCase()}` : 'not owner';
          const reason = `task completion rejected: ${why}`;
          this._clearAssignmentForTask(botName, task.id);
          this._event('completion_rejected', { excavation: excavationId, region: regionId, bot: botName, error: reason });
          return { ok: false, error: reason, executor: summary, verification };
        }
        board.updateProgress(task.id, { current: task.units.target, target: task.units.target });
        const completed = board.complete(task.id, { by: botName, verified: true, notes: `region ${regionId} verified empty` });
        if (!completed || completed.ok === false) {
          // Defensive: complete() can still refuse malformed unit progress.
          const reason = `task completion rejected: ${(completed && completed.error) || 'unknown reason'}`;
          this._clearAssignmentForTask(botName, task.id);
          this._event('completion_rejected', { excavation: excavationId, region: regionId, bot: botName, error: reason });
          return { ok: false, error: reason, executor: summary, verification };
        }
      }
      if (this.coordinator) {
        this.coordinator.comms.send('EXCAVATION_PHASE_COMPLETE', botName, { excavationId, regionId, verified: true });
        this._clearAssignmentForTask(botName, task.id, { completed: true });
      }
    } else {
      if (board) {
        board.updateProgress(task.id, { current: Math.min(task.units.target, summary.stats.dug) });
        // "completed" from the executor only means its loop ended. If the
        // independent region verifier still sees target blocks, the task is
        // not done and must be retried rather than left ACTIVE forever.
        const retryable = summary.status === 'stopped'
          || summary.status === 'error'
          || summary.status === 'inventory-full'
          || (summary.status === 'completed' && !verification.complete);
        if (retryable) {
          const reason = summary.status === 'completed'
            ? `region ${regionId} verification found ${Number(verification.remaining) || 0} remaining block(s)`
            : (summary.stats.lastError || summary.status);
          board.fail(task.id, reason, { by: botName, retry: true });
          this._clearAssignmentForTask(botName, task.id);
        }
      }
    }
    this._maybeFinish(exc);
    return { ok: complete, executor: summary, verification };
  }

  /**
   * Pick an adapter that can actually read the excavation's world.
   *
   * The previous choices used the first entry in the adapter map. A bot in the
   * Nether would then verify an Overworld site (or throw), producing a false
   * completion or an unverifiable report. Prefer the source/worker/supervisor,
   * but only when its dimension matches the plan.
   */
  _adapterForExcavation(exc) {
    const candidates = [];
    const addCandidate = (name) => {
      const candidate = name ? this.adapters.get(name) : null;
      if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
    };
    addCandidate(exc.sourceBot);
    for (const task of exc.tasks) addCandidate(task.assignedTo);
    addCandidate(exc.supervisor);
    for (const candidate of this.adapters.values()) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
    return candidates.find((candidate) => !exc.dimension || !candidate.dimension || candidate.dimension === exc.dimension) || null;
  }

  _maybeFinish(exc) {
    if (!this.coordinator) return;
    const tasks = exc.tasks.map((t) => this.coordinator.board.getTask(t.taskId)).filter(Boolean);
    if (!tasks.length) return;
    const done = tasks.every((t) => t.status === 'COMPLETED');
    if (!done) return;
    exc.status = 'VERIFYING';
    const adapter = this._adapterForExcavation(exc);
    if (!adapter) {
      exc.status = 'INCOMPLETE';
      const reason = exc.dimension
        ? `no attached bot in ${exc.dimension} could read the finished region`
        : 'no attached bot could read the finished region';
      exc.report = { excavationId: exc.id, complete: false, error: reason, generatedAt: this.now() };
      this.coordinator.comms.send('TEAM_WARNING', 'system', { excavationId: exc.id, warning: 'excavation verification incomplete', error: reason });
      this._event('verification_error', { excavation: exc.id, error: reason });
      return;
    }
    const verifier = new ExcavationVerifier(exc.plan, { getBlock: (pos) => adapter.getBlock(pos), options: exc.plan.options, mask: exc.plan._mask || null });
    let verification;
    try {
      verification = verifier.verify();
    } catch (err) {
      exc.status = 'INCOMPLETE';
      exc.report = { excavationId: exc.id, complete: false, error: `verification failed: ${err.message}`, generatedAt: this.now() };
      this.coordinator.comms.send('TEAM_WARNING', 'system', { excavationId: exc.id, warning: 'excavation verification failed', error: err.message });
      this._event('verification_error', { excavation: exc.id, error: err.message });
      return;
    }
    exc.verification = verification;
    exc.report = this._report(exc, verification);
    exc.status = verification.complete ? 'COMPLETED' : 'INCOMPLETE';
    if (verification.complete) {
      this.coordinator.comms.send('EXCAVATION_PHASE_COMPLETE', 'system', { excavationId: exc.id, verified: true });
      this.coordinator.memory.setFact('activeExcavation', null);
      this._event('completed', { excavation: exc.id, report: exc.report });
    } else {
      this.coordinator.comms.send('TEAM_WARNING', 'system', { excavationId: exc.id, warning: 'excavation verification incomplete', remaining: verification.remaining });
    }
  }

  _report(exc, verification) {
    return {
      excavationId: exc.id,
      mode: exc.plan.mode,
      dimensions: exc.plan.description.dimensions,
      origin: exc.plan.description.origin,
      dimension: exc.dimension || null,
      sourceBot: exc.sourceBot || null,
      volume: exc.plan.volume,
      checked: verification.checked,
      remaining: verification.remaining,
      sampled: verification.sampled,
      dimensionsOk: verification.dimensionsOk,
      accessOk: verification.accessOk,
      forbiddenRemoved: verification.forbiddenRemoved.length,
      orePositionsIntact: (exc.plan.ores || []).length - verification.oreMissing.length,
      complete: verification.complete,
      notes: verification.notes,
      generatedAt: this.now()
    };
  }

  verify(id = null) {
    const exc = this.get(id);
    if (!exc) return { ok: false, error: 'no excavation to verify' };
    const adapter = this._adapterForExcavation(exc);
    if (!adapter) {
      return { ok: false, error: exc.dimension ? `no attached bot in ${exc.dimension} to read blocks from` : 'no attached bot to read blocks from' };
    }
    const verifier = new ExcavationVerifier(exc.plan, { getBlock: (pos) => adapter.getBlock(pos), options: exc.plan.options, mask: exc.plan._mask || null });
    const verification = verifier.verify();
    exc.verification = verification;
    exc.report = this._report(exc, verification);
    return { ok: true, verification, report: exc.report };
  }

  _event(type, payload) {
    this.history.push({ at: this.now(), type, payload });
    if (this.history.length > 200) this.history.shift();
  }

  snapshot() {
    return {
      previews: [...this.previews.values()].map((p) => ({
        previewId: p.previewId,
        mode: p.mode,
        dimensions: p.description.dimensions,
        origin: p.description.origin,
        volume: p.volume,
        authorizationRequired: p.authorizationRequired,
        warnings: p.warnings
      })),
      active: this.list(),
      executors: [...this.executors.values()].map((e) => e.summary()),
      history: this.history.slice(-20)
    };
  }
}

module.exports = { ExcavationManager };
