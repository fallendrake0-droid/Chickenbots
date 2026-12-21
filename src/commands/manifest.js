'use strict';

const crypto = require('crypto');
const { connectionStatus } = require('../bot/status');

/**
 * Machine-readable command manifest.
 *
 * The registered command handler is the only executor and `COMMAND_METADATA` is
 * the only grammar. This module turns both into the one document every operator
 * surface (website, palette, docs, terminal autocomplete) is built from. It
 * never invents a field: a value is either read from the registry, derived from
 * a fact the registry states (scope, argument types), or reported as unknown.
 *
 * `SCHEMA_VERSION` changes only when the manifest shape changes. `revision` is
 * a hash of the normalised command table, so any edit to a command, alias,
 * argument or confirmation rule produces a new revision and a stale browser
 * interface can be refused instead of silently acting on old grammar.
 */

const SCHEMA_VERSION = 1;
const MANIFEST_CAPABILITIES = Object.freeze({
  commandExecution: true,
  structuredArguments: true,
  serverPreview: true,
  asyncExecution: true,
  jobStatus: true,
  availability: true,
  confirmation: true,
  fleetSelection: true,
  singleBotSelection: true
});

const CATEGORY_UI = Object.freeze({
  core: { label: 'Core', icon: 'terminal', order: 10, page: 'overview' },
  task: { label: 'Tasks', icon: 'clipboard', order: 20, page: 'tasks' },
  team: { label: 'Team', icon: 'crown', order: 30, page: 'team' },
  exploration: { label: 'Exploration & movement', icon: 'compass', order: 40, page: 'navigation' },
  mining: { label: 'Mining', icon: 'pickaxe', order: 50, page: 'mining' },
  excavation: { label: 'Excavation', icon: 'shovel', order: 55, page: 'excavation' },
  woodcutting: { label: 'Woodcutting', icon: 'axe', order: 60, page: 'woodcutting' },
  farming: { label: 'Farming', icon: 'sprout', order: 65, page: 'farming' },
  trading: { label: 'Trading', icon: 'boxes', order: 67, page: 'auto-trading' },
  survival: { label: 'Survival', icon: 'heart', order: 70, page: 'survival' },
  combat: { label: 'Combat', icon: 'sword', order: 80, page: 'combat' },
  players: { label: 'Players', icon: 'user-plus', order: 85, page: 'players' },
  builder: { label: 'Building & storage', icon: 'hammer', order: 90, page: 'builder' },
  schematics: { label: 'Schematics', icon: 'book-open', order: 95, page: 'schematics' }
});

/** Argument types that name a world location or a world object. */
const WORLD_TYPES = new Set(['coordinates', 'ore', 'block', 'mineTarget']);
const BOT_SCOPES = new Set(['bot', 'botOrFleet', 'fleet']);
const PLAYER_TYPES = new Set(['player', 'playerOrBot']);

function knownCategory(id) {
  return CATEGORY_UI[id] || { label: id, icon: 'terminal', order: 999, page: 'overview' };
}

function argRequirement(args = [], subcommands = []) {
  const all = [...args, ...subcommands.flatMap((entry) => (entry && entry.args) || [])];
  return {
    world: all.some((arg) => WORLD_TYPES.has(arg.type)),
    playerTarget: all.some((arg) => PLAYER_TYPES.has(arg.type))
  };
}

function targetTypesFor(args = []) {
  const types = new Set();
  for (const arg of args) {
    if (arg.type === 'bot' || arg.type === 'botOrFleet') types.add('bot');
    if (arg.type === 'player' || arg.type === 'playerOrBot') types.add('player');
    if (arg.type === 'ore' || arg.type === 'mineTarget') types.add('ore');
    if (arg.type === 'block') types.add('block');
    if (arg.type === 'item') types.add('item');
    if (arg.type === 'schematic') types.add('schematic');
    if (arg.type === 'buildId') types.add('build');
    if (arg.type === 'taskId') types.add('task');
  }
  return [...types];
}

function modesFor(command, args = []) {
  const fromMetadata = Array.isArray(command.metadata.availableModes) ? command.metadata.availableModes : null;
  if (fromMetadata) return fromMetadata.slice();
  const modes = new Set();
  for (const arg of args) {
    if (['mode', 'routeMode'].includes(arg.name) && Array.isArray(arg.values)) {
      for (const value of arg.values) modes.add(String(value));
    }
  }
  return [...modes];
}

/** The confirmation prompt the operator surface must show, if any. */
function confirmationMessageFor(command, metadata) {
  if (metadata.confirmationMessage) return metadata.confirmationMessage;
  if (command.dangerous) return `Run “${command.name}”? This command can change the world or the fleet.`;
  if (metadata.confirmation === 'conditional' && (metadata.confirmSubcommands || []).length) {
    return `Confirm “${command.name} ${metadata.confirmSubcommands[0]}”. This action is irreversible.`;
  }
  return null;
}

function optionsFor(metadata) {
  const declared = Array.isArray(metadata.options) ? metadata.options : [];
  return declared.map((option, index) => ({
    name: option.name,
    flag: option.flag,
    type: option.type || 'text',
    required: Boolean(option.required),
    values: option.values ? option.values.slice() : undefined,
    min: option.min === undefined ? undefined : option.min,
    max: option.max === undefined ? undefined : option.max,
    description: option.description || '',
    advanced: option.advanced !== false,
    position: index
  }));
}

function commandVersion(metadata) {
  const explicit = Number(metadata.version);
  return Number.isFinite(explicit) && explicit > 0 ? explicit : SCHEMA_VERSION;
}

/**
 * One command, as every surface consumes it. Fields are a superset of the old
 * `/api/commands` entry so existing pages keep working while new surfaces get
 * the schema, availability and UI metadata they need.
 */
function manifestCommand(command, { facts = null, aliasMap = {} } = {}) {
  const metadata = command.metadata || {};
  const args = Array.isArray(metadata.argumentSchema) && metadata.argumentSchema.length
    ? metadata.argumentSchema
    : (Array.isArray(metadata.args) ? metadata.args : []);
  const subcommands = Array.isArray(metadata.subcommands) ? metadata.subcommands : [];
  const category = knownCategory(command.category);
  const scope = metadata.scope || 'none';
  const requirement = argRequirement(args, subcommands);
  const supportsFleet = scope === 'botOrFleet' || scope === 'fleet';
  const supportsSingleBot = scope === 'bot' || scope === 'botOrFleet';
  // Read-only inspections only need a connected bot; gameplay actions need a
  // gameplay-ready one. This is derived from the registry's own readOnly flag.
  const requiresReadyBot = BOT_SCOPES.has(scope) && metadata.readOnly !== true;
  const requiresWorld = requirement.world;
  const page = metadata.page || category.page;
  const internal = metadata.uiVisibility === 'internal' || Boolean(metadata.internal);
  const uiVisibility = internal ? 'internal' : 'public';
  const options = optionsFor(metadata);
  const requirements = {
    readyBot: requiresReadyBot,
    world: requiresWorld,
    playerTarget: requirement.playerTarget,
    confirmation: metadata.confirmation === 'always' || command.requiresConfirmation === true
  };
  const entry = {
    name: command.name,
    aliases: command.aliases.slice(),
    canonicalAliases: command.aliases.map((alias) => aliasMap[alias] || command.name),
    category: command.category,
    summary: command.summary || '',
    description: metadata.description || command.summary || '',
    usage: command.usage || command.name,
    examples: command.examples.slice(),
    arguments: args,
    options,
    subcommands,
    argumentSchema: args,
    optionSchema: options,
    variants: metadata.variants || [],
    values: { ...(metadata.values || {}) },
    targetSource: metadata.targetSource || null,
    targetTypes: targetTypesFor(args),
    botSelection: supportsFleet ? 'botOrFleet' : supportsSingleBot ? 'bot' : 'none',
    supportsFleet,
    supportsSingleBot,
    dangerous: Boolean(command.dangerous),
    requiresConfirmation: command.requiresConfirmation === true || metadata.confirmation === 'always',
    confirmation: metadata.confirmation || (command.requiresConfirmation ? 'always' : 'never'),
    confirmationMessage: confirmationMessageFor(command, metadata),
    confirmSubcommands: (metadata.confirmSubcommands || []).slice(),
    requiresReadyBot,
    requiresWorld,
    requiresPlayerTarget: requirement.playerTarget,
    availableModes: modesFor(command, args),
    outputType: metadata.outputType || 'json',
    resultSchema: metadata.resultSchema || null,
    statusAction: metadata.statusAction || null,
    stopAction: metadata.stopAction || null,
    uiVisibility,
    uiIcon: metadata.uiIcon || category.icon,
    uiGroup: metadata.uiGroup || category.label,
    uiOrder: Number.isFinite(Number(metadata.uiOrder)) ? Number(metadata.uiOrder) : category.order,
    page,
    palette: metadata.palette !== false && !internal,
    internal,
    capabilities: capabilitiesFor({ command, metadata, supportsFleet, supportsSingleBot, requiresWorld }),
    version: commandVersion(metadata),
    scope,
    readOnly: metadata.readOnly === true,
    mutates: metadata.mutates === true,
    cancellable: metadata.cancellable === true,
    createsTasks: metadata.createsTasks === true,
    longRunning: metadata.longRunning === true || metadata.cancellable === true,
    errorCodes: (metadata.errorCodes || []).slice(),
    minArgs: command.minArgs,
    maxArgs: command.maxArgs,
    requiredArgs: (metadata.requiredArgs || []).slice(),
    optionalArgs: (metadata.optionalArgs || []).slice(),
    requirements,
    availability: availabilityFor({ scope, requirements }, facts)
  };
  return entry;
}

function capabilitiesFor({ command, metadata, supportsFleet, supportsSingleBot, requiresWorld }) {
  const caps = new Set(Array.isArray(metadata.capabilities) ? metadata.capabilities.map(String) : []);
  caps.add('execute');
  if (supportsSingleBot) caps.add('single-bot');
  if (supportsFleet) caps.add('fleet');
  if (metadata.readOnly === true) caps.add('read-only');
  if (metadata.cancellable === true) caps.add('cancellable');
  if (metadata.createsTasks === true) caps.add('creates-tasks');
  if (requiresWorld) caps.add('needs-world');
  if (command.dangerous) caps.add('dangerous');
  return [...caps].sort();
}

/**
 * Availability is the honest answer to "can this run *now*". Registration is a
 * separate, permanent fact: an unavailable command keeps its control and only
 * becomes disabled, with the reason reported.
 */
function availabilityFor({ scope, requirements }, facts) {
  if (!facts) {
    return { available: false, code: 'UNKNOWN', reason: 'runtime facts unavailable', checkedAt: null };
  }
  const checkedAt = facts.checkedAt || null;
  if (!BOT_SCOPES.has(scope)) return { available: true, code: 'READY', reason: '', checkedAt };
  if (!Number(facts.onlineBots)) {
    return { available: false, code: 'NO_BOT_ONLINE', reason: 'No bot is connected to a server.', checkedAt };
  }
  if (requirements.readyBot && !Number(facts.readyBots)) {
    return { available: false, code: 'NO_READY_BOT', reason: 'Bots are connected but none is gameplay-ready.', checkedAt };
  }
  if (requirements.world && !Number(facts.worldLoaded)) {
    return { available: false, code: 'WORLD_NOT_LOADED', reason: 'No bot has loaded world data yet.', checkedAt };
  }
  return { available: true, code: 'READY', reason: '', checkedAt };
}

/** Live facts, measured from the runtime adapters; never guessed. */
function availabilityFacts(services = {}) {
  const bots = [...(services.bots ? services.bots.values() : [])];
  let online = 0;
  let ready = 0;
  let worldLoaded = 0;
  for (const bot of bots) {
    let status = null;
    try { status = connectionStatus(bot); } catch (_) { status = null; }
    if (status && status.transportConnected) online++;
    if (status && status.gameplayReady) ready++;
    if (bot && (bot.entity || bot.position) && (bot.world || bot.dimension)) worldLoaded++;
  }
  return {
    bots: bots.length,
    onlineBots: online,
    readyBots: ready,
    worldLoaded,
    checkedAt: new Date().toISOString()
  };
}

/** Deterministic hash of the command contract, independent of runtime facts. */
function registryRevision(commands) {
  const stable = commands.map((command) => ({
    name: command.name,
    aliases: command.aliases,
    category: command.category,
    summary: command.summary,
    usage: command.usage,
    examples: command.examples,
    dangerous: command.dangerous,
    requiresConfirmation: command.requiresConfirmation,
    minArgs: command.minArgs,
    maxArgs: command.maxArgs,
    args: command.argumentSchema,
    subcommands: command.subcommands,
    variants: command.variants,
    values: command.values,
    page: command.page,
    scope: command.scope,
    confirmation: command.confirmation,
    options: command.optionSchema
  }));
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function buildManifest({ commands = [], build = null, facts = null } = {}) {
  const aliases = {};
  for (const command of commands) for (const alias of command.aliases || []) aliases[alias] = command.name;
  const entries = commands
    .map((command) => manifestCommand(command, { facts, aliasMap: aliases }))
    .sort((left, right) => left.uiOrder - right.uiOrder || left.name.localeCompare(right.name));
  const revision = registryRevision(entries);
  const categories = [];
  for (const command of entries) {
    let category = categories.find((entry) => entry.id === command.category);
    if (!category) {
      const ui = knownCategory(command.category);
      category = {
        id: command.category,
        label: ui.label,
        icon: ui.icon,
        order: ui.order,
        page: ui.page,
        commands: [],
        count: 0
      };
      categories.push(category);
    }
    category.commands.push(command.name);
    category.count += 1;
  }
  categories.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
  const withFacts = entries.map((command) => ({
    ...command,
    availability: availabilityFor({ scope: command.scope, requirements: command.requirements }, facts)
  }));
  return {
    schemaVersion: SCHEMA_VERSION,
    revision,
    version: `${SCHEMA_VERSION}.${revision.slice(0, 12)}`,
    generatedAt: new Date().toISOString(),
    build: build ? {
      appVersion: build.appVersion,
      buildId: build.buildId,
      gitCommit: build.gitCommit,
      gitShort: build.gitShort,
      frontendHash: build.frontendHash,
      backendHash: build.backendHash
    } : null,
    capabilities: MANIFEST_CAPABILITIES,
    availability: facts ? {
      bots: Number(facts.bots) || 0,
      onlineBots: Number(facts.onlineBots) || 0,
      readyBots: Number(facts.readyBots) || 0,
      worldLoaded: Number(facts.worldLoaded) || 0,
      checkedAt: facts.checkedAt || null
    } : null,
    totals: {
      commands: withFacts.length,
      publicCommands: withFacts.filter((command) => command.uiVisibility === 'public').length,
      internalCommands: withFacts.filter((command) => command.uiVisibility === 'internal').length,
      available: withFacts.filter((command) => command.availability.available).length,
      unavailable: withFacts.filter((command) => !command.availability.available).length,
      categories: categories.length
    },
    categories,
    aliases,
    commands: withFacts
  };
}

/**
 * Standard result envelope. HTTP 200 is not a Minecraft success: `ok` is the
 * handler verdict, `status` is the lifecycle, and `code` names the failure.
 */
function commandEnvelope(entry, { requestId = null, name = null, scope = null, cancelled = false, queuedMs = 0 } = {}) {
  if (!entry) return null;
  const result = entry.result || {};
  const ok = entry.ok !== false;
  const code = result.code || null;
  let status = ok ? 'completed' : 'failed';
  if (!ok && ['ARGS', 'UNKNOWN_COMMAND', 'INVALID_DESTINATION', 'INVALID_RANGE'].includes(code)) status = 'rejected';
  if (!ok && code === 'CONFIRMATION_REQUIRED') status = 'refused';
  if (cancelled) status = 'cancelled';
  return {
    requestId: requestId || entry.id,
    command: result.command || name || entry.line,
    name: name || result.command || null,
    scope,
    status,
    ok,
    code,
    error: ok ? null : (result.error || 'command failed'),
    startedAt: entry.at ? new Date(entry.at - (entry.durationMs || 0)).toISOString() : null,
    finishedAt: entry.at ? new Date(entry.at).toISOString() : null,
    timings: { queuedMs: Math.max(0, Number(queuedMs) || 0), durationMs: Number(entry.durationMs) || 0 },
    progress: null,
    cancellation: cancelled ? { requested: true, state: 'cancelled' } : null,
    result
  };
}

module.exports = {
  SCHEMA_VERSION,
  MANIFEST_CAPABILITIES,
  CATEGORY_UI,
  buildManifest,
  manifestCommand,
  availabilityFacts,
  availabilityFor,
  registryRevision,
  commandEnvelope
};
