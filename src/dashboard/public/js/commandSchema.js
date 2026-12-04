/**
 * Pure command-schema helpers shared by every generated control.
 *
 * No DOM, no imports: this module is the contract between the backend manifest
 * and the renderer. It answers four questions for one command:
 *   1. which fields does the selected grammar need?      buildFields()
 *   2. what are sensible defaults?                       defaultValues()
 *   3. is this input valid?                              validateFields()
 *   4. what exactly will be sent?                        assembleArgs()/previewLine()
 *
 * The last step mirrors the registry's canonical serialiser. The server's
 * /api/commands/preview endpoint remains the authority and the generated form
 * shows its returned line, so a preview can never disagree with execution.
 */

const FORBIDDEN = /[;&|`$<>\\\n\r\t]|\.\.\//;

export const COMMAND_SCHEMA_VERSION = 1;

const KIND_BY_TYPE = Object.freeze({
  bot: 'bot',
  botOrFleet: 'bot',
  player: 'player',
  playerOrBot: 'player',
  ore: 'ore',
  mineTarget: 'ore',
  block: 'block',
  item: 'item',
  enum: 'select',
  subcommand: 'subcommand',
  coordinates: 'coordinate',
  integer: 'number',
  count: 'number',
  distance: 'number',
  radius: 'number',
  decimal: 'number',
  boolean: 'checkbox',
  schematic: 'text',
  buildId: 'text',
  taskId: 'text',
  role: 'text',
  target: 'text',
  confirmation: 'text',
  text: 'text'
});

export function fieldKind(arg = {}) {
  if (Array.isArray(arg.values) && arg.values.length) return 'select';
  return KIND_BY_TYPE[arg.type] || 'text';
}

function labelFor(arg = {}) {
  const text = String(arg.name || 'value').replace(/[_-]+/g, ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function toField(arg, position, { advanced = false } = {}) {
  const kind = fieldKind(arg);
  const numeric = ['number', 'coordinate'].includes(kind);
  // Only the authored integer types reject fractions; a distance/radius may
  // legitimately be 2.5, and the registry accepts that token.
  const integer = ['integer', 'count', 'coordinates'].includes(arg.type) || kind === 'coordinate';
  return {
    name: arg.name,
    kind,
    type: arg.type || 'text',
    label: arg.label || labelFor(arg),
    description: arg.description || '',
    placeholder: arg.placeholder || '',
    required: Boolean(arg.required),
    values: Array.isArray(arg.values) ? arg.values.slice() : [],
    min: arg.min === undefined ? (kind === 'coordinate' ? -304 : undefined) : Number(arg.min),
    max: arg.max === undefined ? (kind === 'coordinate' ? 320 : undefined) : Number(arg.max),
    step: arg.step === undefined ? (numeric ? (integer ? 1 : 'any') : undefined) : Number(arg.step),
    integer,
    position,
    advanced: Boolean(advanced || arg.advanced)
  };
}

function optionField(option, position) {
  const kind = option.type === 'enum' ? 'select' : option.type === 'integer' || option.type === 'decimal' ? 'number' : 'text';
  return {
    name: option.name,
    kind,
    type: option.type || 'text',
    label: labelFor(option),
    description: option.description || '',
    placeholder: '',
    required: Boolean(option.required),
    values: Array.isArray(option.values) ? option.values.slice() : [],
    min: option.min === undefined ? undefined : Number(option.min),
    max: option.max === undefined ? undefined : Number(option.max),
    step: kind === 'number' ? 1 : undefined,
    integer: kind === 'number',
    position,
    advanced: true,
    option: true,
    flag: option.flag || `--${option.name}=`
  };
}

/** The shapes a command legitimately accepts, from authored metadata only. */
export function variantList(command) {
  const variants = Array.isArray(command && command.variants) ? command.variants : [];
  return variants.filter((variant) => variant && Array.isArray(variant.args));
}

/**
 * Fields for one command, optionally for one authored variant.
 * A subcommand select replaces the command's generic tail with the selected
 * subcommand's own schema, so `bot duel <player>` cannot be shown as `bot`.
 */
export function buildFields(command, variantName = null) {
  if (!command) return { fields: [], variantName: null, variants: [] };
  const variants = variantList(command);
  const variant = variantName ? variants.find((entry) => entry.name === variantName) || null : null;
  const schema = variant ? variant.args : (command.arguments || command.argumentSchema || []);
  const fields = schema.map((arg, index) => toField(arg, index));
  const options = (command.options || command.optionSchema || []).map((option, index) => optionField(option, fields.length + index));
  return {
    fields: [...fields, ...options],
    variantName: variant ? variant.name : null,
    variants: variants.map((entry) => ({
      name: entry.name,
      label: entry.command || entry.name,
      scope: entry.scope || null
    }))
  };
}

export function subcommandNames(command) {
  const list = Array.isArray(command && command.subcommands) ? command.subcommands : [];
  return list.map((entry) => (typeof entry === 'string' ? entry : entry.name)).filter(Boolean);
}

export function subcommandSchema(command, subName) {
  const list = Array.isArray(command && command.subcommands) ? command.subcommands : [];
  const entry = list.find((item) => (typeof item === 'string' ? item : item.name) === subName);
  if (!entry || typeof entry === 'string') return null;
  return Array.isArray(entry.args) ? entry.args : null;
}

/** Fields for a concrete subcommand selection (select first, then its args). */
export function fieldsForSubcommand(command, subName) {
  const base = buildFields(command);
  const subField = base.fields.find((field) => field.kind === 'subcommand');
  if (!subField) return base;
  const schema = subcommandSchema(command, subName);
  const tailArgs = schema || (command.arguments || []).filter((arg) => arg.type !== 'subcommand');
  const tail = tailArgs.map((arg, index) => toField(arg, index + 1));
  const options = (command.options || command.optionSchema || []).map((option, index) => optionField(option, 1 + tail.length + index));
  return {
    fields: [subField, ...tail, ...options],
    variantName: base.variantName,
    variants: base.variants
  };
}

export function hasSubcommandField(fields = []) {
  return fields.some((field) => field.kind === 'subcommand');
}

export function subcommandFieldValues(command) {
  const names = subcommandNames(command);
  const arg = ((command && command.arguments) || []).find((entry) => entry.type === 'subcommand')
    || ((command && command.arguments) || [])[0];
  const declared = arg && Array.isArray(arg.values) && arg.values.length ? arg.values : names;
  return [...new Set(declared.filter(Boolean))];
}

export function defaultValues(command, fields = [], { bot = null, position = null } = {}) {
  const values = {};
  for (const field of fields) {
    if (field.kind === 'subcommand') {
      const options = subcommandFieldValues(command);
      values[field.name] = options.includes('status') ? 'status' : (options[0] || '');
      continue;
    }
    if (field.kind === 'bot') {
      values[field.name] = field.required ? (bot || '') : '';
      continue;
    }
    if (field.kind === 'coordinate' && position) {
      values[field.name] = position[field.name] === undefined ? '' : String(Math.round(position[field.name]));
      continue;
    }
    if (field.kind === 'checkbox') { values[field.name] = false; continue; }
    if (field.kind === 'select' && field.required) { values[field.name] = field.values[0] || ''; continue; }
    values[field.name] = '';
  }
  return values;
}

export function isBlank(value) {
  return value === undefined || value === null || String(value).trim() === '';
}

function numericValue(field, value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return { ok: false, message: `${field.label} must be a number` };
  if (field.integer && !Number.isInteger(number)) return { ok: false, message: `${field.label} must be a whole number` };
  if (field.min !== undefined && number < field.min) return { ok: false, message: `${field.label} must be at least ${field.min}` };
  if (field.max !== undefined && number > field.max) return { ok: false, message: `${field.label} must be at most ${field.max}` };
  return { ok: true, value: number };
}

/** Inline validation, mirroring the registry's token rules. */
export function validateFields(fields = [], values = {}) {
  const errors = [];
  for (const field of fields) {
    const raw = values[field.name];
    if (isBlank(raw)) {
      if (field.required) errors.push({ field: field.name, label: field.label, message: `${field.label} is required` });
      continue;
    }
    const text = String(raw);
    if (FORBIDDEN.test(text)) {
      errors.push({ field: field.name, label: field.label, message: `${field.label} contains characters the command tokenizer refuses` });
      continue;
    }
    if (text.length > 240) {
      errors.push({ field: field.name, label: field.label, message: `${field.label} is too long` });
      continue;
    }
    if (field.kind === 'number' || field.kind === 'coordinate') {
      const checked = numericValue(field, raw);
      if (!checked.ok) errors.push({ field: field.name, label: field.label, message: checked.message });
      continue;
    }
    if (field.kind === 'select' && field.values.length && !field.values.map(String).includes(text)) {
      errors.push({ field: field.name, label: field.label, message: `${field.label} must be one of ${field.values.join(', ')}` });
      continue;
    }
    if (field.kind === 'checkbox' && !['true', 'false', true, false].includes(raw)) {
      errors.push({ field: field.name, label: field.label, message: `${field.label} must be true or false` });
    }
  }
  return errors;
}

function tokenFor(field, value) {
  if (field.kind === 'checkbox') return value === true || value === 'true' ? 'true' : 'false';
  if (field.kind === 'number' || field.kind === 'coordinate') {
    const number = Number(value);
    return field.integer ? String(Math.round(number)) : String(number);
  }
  return String(value).trim();
}

/** Ordered argv for the selected fields. Blank optional fields are omitted. */
export function assembleArgs(fields = [], values = {}) {
  const args = [];
  for (const field of fields) {
    const raw = values[field.name];
    if (isBlank(raw)) continue;
    const token = tokenFor(field, raw);
    if (field.option) args.push(`${field.flag || `--${field.name}=`}${token}`);
    else args.push(token);
  }
  return args;
}

/** Client mirror of the registry's canonical token quoting. */
export function quoteToken(value) {
  const text = String(value);
  if (!text.length) throw new Error('command argument cannot be empty');
  if (FORBIDDEN.test(text)) throw new Error('Illegal characters in command argument');
  if (/\s/.test(text) || /^["']/.test(text)) {
    if (text.includes('"')) throw new Error('Command argument cannot contain a double quote');
    return `"${text}"`;
  }
  return text;
}

export function previewLine(command, args = []) {
  const name = command && command.name ? command.name : '';
  if (!name) return '';
  try {
    return [name, ...args.map(quoteToken)].join(' ');
  } catch (_) {
    return `${name} …`;
  }
}

function commandText(command) {
  return [
    command.name,
    ...(command.aliases || []),
    command.category,
    command.summary,
    command.description,
    command.usage,
    command.uiGroup,
    command.page
  ].filter(Boolean).join(' ').toLowerCase();
}

/** Ranked search over the manifest. Internal commands can opt out of results. */
export function searchCommands(commands = [], query = '', { includeInternal = false } = {}) {
  const needle = String(query || '').trim().toLowerCase();
  const pool = commands.filter((command) => includeInternal || command.uiVisibility !== 'internal');
  if (!needle) return pool.slice();
  const scored = [];
  for (const command of pool) {
    const name = String(command.name || '').toLowerCase();
    let score = -1;
    if (name === needle) score = 1000;
    else if (name.startsWith(needle)) score = 800;
    else if (name.includes(needle)) score = 600;
    else if ((command.aliases || []).some((alias) => String(alias).toLowerCase().startsWith(needle))) score = 500;
    else {
      const haystack = commandText(command);
      if (haystack.includes(needle)) score = 300;
      else {
        // Character subsequence, so "bld" finds "build".
        let at = 0;
        let streak = 0;
        score = 0;
        for (const char of needle) {
          if (char === ' ') continue;
          const found = haystack.indexOf(char, at);
          if (found < 0) { score = -1; break; }
          streak = found === at ? streak + 1 : 0;
          score += 10 + streak * 6;
          at = found + 1;
        }
      }
    }
    if (score >= 0) scored.push({ command, score });
  }
  scored.sort((left, right) => right.score - left.score || left.command.name.localeCompare(right.command.name));
  return scored.map((entry) => entry.command);
}

export function groupByCategory(commands = [], categories = []) {
  const known = new Map((categories || []).map((category) => [category.id, category]));
  const groups = [];
  for (const command of commands) {
    let group = groups.find((entry) => entry.id === command.category);
    if (!group) {
      const meta = known.get(command.category) || {};
      group = {
        id: command.category,
        label: meta.label || command.uiGroup || command.category,
        icon: meta.icon || command.uiIcon || 'terminal',
        order: meta.order === undefined ? command.uiOrder : meta.order,
        commands: []
      };
      groups.push(group);
    }
    group.commands.push(command);
  }
  groups.sort((left, right) => left.order - right.order || left.label.localeCompare(right.label));
  for (const group of groups) group.commands.sort((left, right) => left.name.localeCompare(right.name));
  return groups;
}

/** Commands whose owning page is this route, in UI order. */
export function commandsForPage(commands = [], page = '') {
  if (!page) return [];
  return commands
    .filter((command) => command.page === page && command.uiVisibility !== 'internal')
    .sort((left, right) => left.uiOrder - right.uiOrder || left.name.localeCompare(right.name));
}

/**
 * Whether the operator must answer a confirmation prompt for this exact
 * invocation. Mirrors the authored metadata: a dangerous command's status
 * inspection does not prompt, but its destructive subcommands do.
 */
export function confirmationRequired(command, args = [], { registryRequired = false } = {}) {
  if (!command) return Boolean(registryRequired);
  if (registryRequired) return true;
  if (command.requiresConfirmation === true || command.confirmation === 'always') return true;
  const sub = String((args && args[0]) || '').toLowerCase();
  const confirmSubs = (command.confirmSubcommands || []).map((entry) => String(entry).toLowerCase());
  if (command.dangerous === true) {
    return confirmSubs.includes(sub) || !(command.subcommands || []).length;
  }
  return Boolean(sub && confirmSubs.includes(sub));
}

export function availabilityTone(command) {
  const availability = command && command.availability;
  if (!availability) return 'neutral';
  return availability.available ? 'ok' : 'warning';
}

export function requirementsText(command) {
  const requirements = (command && command.requirements) || {};
  const parts = [];
  if (requirements.readyBot) parts.push('ready bot');
  if (requirements.world) parts.push('loaded world');
  if (requirements.playerTarget) parts.push('player target');
  return parts.length ? parts.join(' · ') : 'no runtime requirements';
}

export function optionSummary(command) {
  const options = (command && (command.options || command.optionSchema)) || [];
  return options.map((option) => `${option.flag || `--${option.name}=`}<${option.type}>`).join(' ');
}

export function optionArgsToValues(options = [], values = {}) {
  const out = {};
  for (const option of options) out[option.name] = values[option.name];
  return out;
}
