import { api } from './api.js';
import { state, runCommand, refreshManifest } from './store.js';
import { icon } from './icons.js';
import { esc, humanize, num } from './utils.js';
import { badge, openModal, setButtonLoading, toast } from './ui.js';
import { botRows, targets, leaderName } from './commands.js';
import {
  assembleArgs, buildFields, defaultValues, fieldsForSubcommand, hasSubcommandField,
  previewLine, searchCommands, subcommandFieldValues, validateFields, variantList,
  availabilityTone, requirementsText, confirmationRequired
} from './commandSchema.js';

/**
 * Generic command renderer.
 *
 * One implementation renders every command from its manifest schema. There is
 * no per-command markup and no hard-coded command string: fields, order,
 * defaults, validation and the preview all come from `/api/commands/manifest`,
 * and the server's canonical serialiser confirms the exact line before it runs.
 */

let uid = 0;

function nextId(name) {
  uid += 1;
  return `cmd-${String(name || 'c').replace(/[^a-z0-9-]/gi, '')}-${uid}`;
}

function manifestCommands() {
  return (state.manifest && Array.isArray(state.manifest.commands)) ? state.manifest.commands : [];
}

export function findManifestCommand(name) {
  const key = String(name || '').toLowerCase();
  return manifestCommands().find((command) => command.name === key || (command.aliases || []).includes(key)) || null;
}

function livePosition(botName) {
  const rows = botRows();
  const row = botName ? rows.find((entry) => entry.name === botName) : rows[0];
  if (row && row.position) return row.position;
  const first = rows.find((entry) => entry.position);
  return first ? first.position : null;
}

function botOptions(command, selected) {
  const rows = botRows();
  const fleet = ['all', 'fleet', 'team'];
  const supportsFleet = command.supportsFleet;
  const options = [];
  if (!command.arguments || command.arguments.every((arg) => arg.type !== 'botOrFleet' || !arg.required)) options.push({ value: '', label: 'Leader (implicit)' });
  if (supportsFleet) for (const value of fleet) options.push({ value, label: `${humanize(value)} · fleet` });
  if (rows.length) {
    for (const row of rows) {
      const readiness = row.ready ? 'ready' : (row.statusLabel || row.status || 'offline');
      options.push({ value: row.name, label: `${row.name} · ${readiness}` });
    }
  }
  if (!rows.length) options.push({ value: leaderName() || '', label: 'No bot reported' });
  return options.map((option) => `<option value="${esc(option.value)}"${String(selected || '') === option.value ? ' selected' : ''}>${esc(option.label)}</option>`).join('');
}

function miningOptions(selected) {
  const catalogue = targets();
  const choices = catalogue && Array.isArray(catalogue.choices) ? catalogue.choices : [];
  return [`<option value="">Choose a target…</option>`, ...choices.map((choice) => {
    const id = choice.id || choice.target;
    return `<option value="${esc(id)}"${String(selected || '') === id ? ' selected' : ''}>${esc(choice.label || id)}</option>`;
  })].join('');
}

function playerOptions(selected, includeBots = false) {
  const players = (state.snapshot && Array.isArray(state.snapshot.players)) ? state.snapshot.players : [];
  const options = [`<option value="">Choose a target…</option>`].concat(players.map((row) => {
    const name = typeof row === 'string' ? row : row.name;
    return `<option value="${esc(name)}"${String(selected || '') === name ? ' selected' : ''}>${esc(name)} · player</option>`;
  }));
  if (includeBots) {
    for (const row of botRows()) {
      options.push(`<option value="${esc(row.name)}"${String(selected || '') === row.name ? ' selected' : ''}>${esc(row.name)} · bot</option>`);
    }
  }
  return options.join('');
}

function fieldHtml(command, field, values, { idPrefix, botOptionsHtml }) {
  const id = `${idPrefix}-${field.name}`;
  const value = values[field.name] === undefined ? '' : values[field.name];
  const common = `id="${id}" name="${esc(field.name)}" data-field="${esc(field.name)}" data-kind="${esc(field.kind)}"${field.required ? ' required aria-required="true"' : ''}`;
  let control = '';
  if (field.kind === 'bot') {
    control = `<select class="select" ${common}>${botOptionsHtml(field, value)}</select>`;
  } else if (field.kind === 'ore' || field.kind === 'item' || field.kind === 'block') {
    const options = field.kind === 'ore' ? miningOptions(value) : null;
    control = options
      ? `<select class="select" ${common}>${options}</select>`
      : `<input class="input" type="text" ${common} value="${esc(value)}" placeholder="${esc(field.placeholder || field.label)}" list="${id}-list"><datalist id="${id}-list"></datalist>`;
  } else if (field.kind === 'player') {
    control = `<select class="select" ${common}>${playerOptions(value, field.type === 'playerOrBot')}</select><input class="input" type="text" data-player-fallback="${esc(field.name)}" value="${esc(value)}" placeholder="Player name" aria-label="${esc(field.label)} (custom)">`;
  } else if (field.kind === 'select') {
    const options = [`<option value=""${value === '' ? ' selected' : ''}>${field.required ? 'Choose…' : 'Default'}</option>`]
      .concat(field.values.map((option) => `<option value="${esc(option)}"${String(value) === String(option) ? ' selected' : ''}>${esc(option)}</option>`));
    control = `<select class="select" ${common}>${options.join('')}</select>`;
  } else if (field.kind === 'subcommand') {
    const options = subcommandFieldValues(command).map((option) => `<option value="${esc(option)}"${String(value) === option ? ' selected' : ''}>${esc(option)}</option>`);
    control = `<select class="select" ${common}>${options.join('')}</select>`;
  } else if (field.kind === 'checkbox') {
    control = `<label class="checkbox"><input type="checkbox" ${common}${value === true || value === 'true' ? ' checked' : ''}><span>${esc(field.description || 'Enabled')}</span></label>`;
  } else if (field.kind === 'number' || field.kind === 'coordinate') {
    control = `<input class="input" type="number" ${common} value="${esc(value)}" step="${field.step || 1}"${field.min === undefined ? '' : ` min="${field.min}"`}${field.max === undefined ? '' : ` max="${field.max}"`}${field.placeholder ? ` placeholder="${esc(field.placeholder)}"` : ''}>`;
  } else {
    control = `<input class="input" type="text" ${common} value="${esc(value)}" placeholder="${esc(field.placeholder || field.label)}" autocomplete="off" spellcheck="false">`;
  }
  return `<div class="field${field.advanced ? ' field--advanced' : ''}" data-field-wrap="${esc(field.name)}">
    <label class="field-label" for="${id}">${esc(field.label)}${field.required ? ' <span class="field-required">required</span>' : ''}${field.option ? ` <span class="mono mini muted">${esc(field.flag)}</span>` : ''}</label>
    ${control}
    <div class="tiny muted" data-field-hint>${esc(field.description || (field.option ? 'Optional command option' : ''))}</div>
    <div class="field-error" data-field-error role="alert" hidden></div>
  </div>`;
}

function statusBanner(command) {
  const availability = command.availability || null;
  if (!availability || availability.available) return '';
  return `<div class="callout callout--warn" data-availability-warning>${icon('alert')}<div><strong>Unavailable now:</strong> ${esc(availability.reason || availability.code)} <span class="mono tiny">${esc(availability.code)}</span>. The control stays visible and is disabled until the runtime can satisfy it.</div></div>`;
}

function headerHtml(command, { compact = false } = {}) {
  return `<div class="command-form-header">
    <div class="command-form-title">${icon(command.uiIcon || 'terminal')}<span class="mono">${esc(command.name)}</span>${command.uiVisibility === 'internal' ? badge('internal', 'neutral') : ''}</div>
    <div class="chips">
      ${badge(humanize(command.uiGroup || command.category), 'neutral')}
      ${badge(command.dangerous ? 'dangerous' : command.readOnly ? 'read-only' : 'mutates', command.dangerous ? 'danger' : command.readOnly ? 'info' : 'neutral')}
      ${command.requiresConfirmation ? badge('confirmation required', 'warn') : ''}
      ${command.cancellable ? badge('long-running', 'info') : ''}
      ${command.availability ? badge(command.availability.available ? 'available' : `unavailable · ${command.availability.code}`, availabilityTone(command)) : ''}
    </div>
  </div>
  <div class="tiny muted command-form-usage">${esc(command.summary || '')}${compact ? '' : ` · <span class="mono">${esc(command.usage)}</span>`}</div>
  ${compact ? '' : `<div class="tiny muted">Requires: ${esc(requirementsText(command))}${(command.availableModes || []).length ? ` · modes: ${esc(command.availableModes.join(', '))}` : ''}</div>`}
  ${statusBanner(command)}`;
}

/** Markup for one generated command form. Contains no executable strings. */
export function commandFormHtml(command, { idPrefix = nextId(command && command.name), compact = false } = {}) {
  if (!command) return `<div class="callout callout--danger">${icon('alert')}<div>This command is not in the current manifest.</div></div>`;
  const variants = variantList(command);
  const initialVariant = variants.length ? variants[0].name : null;
  const { fields } = buildFields(command, initialVariant);
  const values = defaultValues(command, fields, { bot: leaderName(), position: livePosition(leaderName()) });
  const hasSubcommand = hasSubcommandField(fields);
  if (hasSubcommand) {
    const sub = fields.find((field) => field.kind === 'subcommand');
    const values2 = defaultValues(command, fieldsForSubcommand(command, values[sub.name]).fields, { bot: leaderName(), position: livePosition(leaderName()) });
    Object.assign(values, values2, { [sub.name]: values[sub.name] });
  }
  const required = fields.filter((field) => field.required && !field.option);
  const optional = fields.filter((field) => !field.required && !field.option && field.kind !== 'subcommand');
  const advanced = fields.filter((field) => field.option || (field.advanced && !field.required));
  return `<form class="command-form" data-command-form="${esc(command.name)}" data-id-prefix="${esc(idPrefix)}" data-variant="${esc(initialVariant || '')}" novalidate>
    ${compact ? '' : headerHtml(command)}
    ${variants.length > 1 ? `<div class="field"><label class="field-label" for="${idPrefix}-variant">Command shape</label>
      <select class="select" id="${idPrefix}-variant" data-command-variant>${variants.map((variant) => `<option value="${esc(variant.name)}"${variant.name === initialVariant ? ' selected' : ''}>${esc(variant.label)}${variant.scope ? ` · ${esc(variant.scope)}` : ''}</option>`).join('')}</select>
      <div class="tiny muted">Authored grammars from the backend registry. Switching shape changes the fields below.</div></div>` : ''}
    <div class="form-grid" data-command-fields>
      ${fields.map((field) => fieldHtml(command, field, values, { idPrefix, botOptionsHtml: (field, value) => botOptions(command, value) })).join('')}
    </div>
    ${required.length || optional.length ? `<div class="tiny muted command-form-split">${required.length} required · ${optional.length} optional</div>` : ''}
    ${advanced.length ? `<details class="advanced-options" data-advanced><summary>${icon('settings')} Advanced options (${advanced.length})</summary><div class="form-grid" style="margin-top:8px">${advanced.map((field) => fieldHtml(command, field, values, { idPrefix, botOptionsHtml: (field, value) => botOptions(command, value) })).join('')}</div></details>` : ''}
    <div class="command-preview" data-command-preview>
      <div class="tiny muted">Canonical command</div>
      <code class="mono" data-preview-line>${esc(previewLine(command, assembleArgs(fields, values)))}</code>
      <span class="tiny muted" data-preview-source>local serialiser</span>
    </div>
    <div class="command-validation" data-command-validation hidden></div>
    <div class="toolbar command-form-actions">
      <button class="button button--primary" type="submit" data-command-run${command.availability && !command.availability.available ? ' disabled' : ''}>${icon(command.readOnly ? 'eye' : 'play')} ${command.readOnly ? 'Run inspection' : 'Run command'}</button>
      <button class="button button--ghost" type="button" data-command-reset>${icon('refresh')} Reset</button>
      ${command.stopAction ? `<button class="button button--danger button--ghost" type="button" data-command-stop>${icon('stop')} Stop selected bot</button>` : ''}
      <span class="tiny muted" data-command-runtime>manifest ${esc((state.manifest && state.manifest.version) || 'pending')}</span>
    </div>
    <div data-command-result aria-live="polite"></div>
  </form>`;
}

function readValues(form) {
  const values = {};
  for (const input of form.querySelectorAll('[data-field]')) {
    const name = input.dataset.field;
    if (input.type === 'checkbox') values[name] = input.checked;
    else values[name] = input.value;
  }
  // A player selector offers both a roster dropdown and a free-text field; the
  // typed value wins only when it is non-empty so a stale dropdown cannot win.
  for (const fallback of form.querySelectorAll('[data-player-fallback]')) {
    const name = fallback.dataset.playerFallback;
    if (String(fallback.value || '').trim()) values[name] = fallback.value.trim();
  }
  return values;
}

function markErrors(form, errors) {
  for (const wrap of form.querySelectorAll('[data-field-wrap]')) {
    const error = wrap.querySelector('[data-field-error]');
    if (error) { error.hidden = true; error.textContent = ''; }
  }
  for (const item of errors) {
    const wrap = form.querySelector(`[data-field-wrap="${item.field}"]`);
    if (!wrap) continue;
    const error = wrap.querySelector('[data-field-error]');
    if (error) { error.hidden = false; error.textContent = item.message; }
  }
  const summary = form.querySelector('[data-command-validation]');
  if (summary) {
    summary.hidden = errors.length === 0;
    summary.innerHTML = errors.length ? `${icon('alert')} <span>${esc(errors[0].message)}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ''}</span>` : '';
  }
}

function resultStatusClass(status) {
  if (status === 'completed') return 'success';
  if (status === 'running' || status === 'accepted' || status === 'queued' || status === 'cancel_requested') return 'info';
  if (status === 'cancelled') return 'warn';
  return 'danger';
}

function perBotRows(result) {
  const rows = [];
  if (Array.isArray(result && result.results)) {
    for (const row of result.results) {
      if (!row || typeof row !== 'object') continue;
      const name = row.bot || row.name || row.target || 'bot';
      const ok = row.ok !== false;
      const idle = !ok && row.idle === true;
      // A crop/ore lease owned by a teammate is deliberate deferral. Painting
      // it red made a healthy five-bot farm look like four broken bots.
      const deferred = !ok && !idle && (row.reserved === true || Number(row.deferred || 0) > 0);
      rows.push(`<tr><td class="mono">${esc(name)}</td><td>${badge(ok ? 'ok' : idle ? 'idle' : deferred ? 'deferred' : (row.code || 'failed'), ok ? 'ok' : idle || deferred ? 'info' : 'danger', { mono: !ok })}</td><td class="tiny">${esc(row.reason || row.error || row.status || '—')}</td></tr>`);
    }
  }
  if (!rows.length) return '';
  return `<div class="table-wrap" style="margin-top:8px"><table class="table"><thead><tr><th>Bot</th><th>Result</th><th>Detail</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}

function resultHtml(payload, { line = null, cancelJobId = null } = {}) {
  if (!payload) return '';
  const envelope = payload.envelope || null;
  const status = envelope ? envelope.status : (payload.state || (payload.ok === false ? 'failed' : 'completed'));
  const code = (envelope && envelope.code) || payload.code || null;
  const requestId = payload.requestId || (envelope && envelope.requestId) || null;
  const duration = envelope && envelope.timings ? envelope.timings.durationMs : payload.durationMs;
  const body = payload.result && typeof payload.result === 'object' ? payload.result : payload;
  const idleOnly = status === 'failed'
    && body && Number(body.idle || 0) > 0
    && Number(body.completed || 0) === 0
    && Number(body.failed || 0) === 0
    && Number(body.skipped || 0) === 0
    && Number(body.deferred || 0) === 0;
  const deferredOnly = status === 'failed' && !idleOnly
    && body && Number(body.deferred || 0) > 0
    && Number(body.completed || 0) === 0
    && Number(body.failed || 0) === 0
    && Number(body.skipped || 0) === 0;
  const partialOnly = status === 'failed' && !idleOnly && !deferredOnly
    && body && body.partial === true
    && Number(body.completed || 0) > 0
    && Number(body.failed || 0) === 0;
  const tone = idleOnly || deferredOnly ? 'info' : partialOnly ? 'warn' : resultStatusClass(status);
  const heading = idleOnly ? 'Nothing to do'
    : deferredOnly ? 'Deferred to teammates'
    : partialOnly ? 'Partial result'
    : status === 'completed' ? 'Completed' : status === 'running' || status === 'accepted' ? 'Running' : status === 'cancelled' ? 'Cancelled' : status === 'rejected' ? 'Rejected by the registry' : status === 'refused' ? 'Confirmation refused' : 'Failed';
  return `<div class="callout callout--${tone}" data-command-result-body>
    <div>
      <strong>${esc(heading)}</strong>
      ${code ? ` <span class="mono tiny">${esc(code)}</span>` : ''}
      <div class="tiny muted">${esc(payload.error || (body && body.error) || (body && body.reason) || '')}</div>
      <div class="chips" style="margin-top:6px">
        ${line ? badge(line, 'neutral', { mono: true }) : ''}
        ${requestId ? badge(`request ${requestId}`, 'neutral', { mono: true }) : ''}
        ${duration === undefined || duration === null ? '' : badge(`${num(duration)} ms`, 'neutral')}
        ${payload.state ? badge(payload.state, tone === 'success' ? 'ok' : 'info') : ''}
      </div>
      ${perBotRows(body)}
      ${cancelJobId ? `<div class="toolbar" style="margin-top:8px"><button class="button button--sm button--ghost" type="button" data-command-cancel-job="${esc(cancelJobId)}">${icon('stop')} Cancel request</button><span class="tiny muted">Detaches this view. Send the command's stop action to stop backend work.</span></div>` : ''}
      <details style="margin-top:8px"><summary class="tiny muted">Raw result</summary><pre class="mono tiny" style="white-space:pre-wrap">${esc(JSON.stringify(body, null, 2).slice(0, 4000))}</pre></details>
    </div>
  </div>`;
}

async function confirmIfNeeded(command, line, preview, args = []) {
  // Anything the registry or the authored metadata calls destructive gets an
  // explicit prompt, even when the handler would also enforce it. The generated
  // control never sends `confirm` without this having been answered.
  const registryRequired = Boolean(preview && preview.requiresConfirmation === true);
  if (!confirmationRequired(command, args, { registryRequired })) return true;
  const { confirmDialog } = await import('./ui.js');
  return confirmDialog({
    title: `Run ${command.name}?`,
    message: preview && preview.confirmationMessage ? preview.confirmationMessage : `Run “${line}”?`,
    confirmLabel: 'Run command',
    details: `<code class="mono">${esc(line)}</code>`
  });
}

async function pollJob(jobId, onUpdate) {
  const deadline = Date.now() + 10 * 60 * 1000;
  let delay = 400;
  while (Date.now() < deadline) {
    let payload = null;
    try { payload = await api.commandJob(jobId); } catch (_) { payload = null; }
    const job = payload && payload.job;
    if (job) {
      onUpdate(job);
      if (job.terminal) return job;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(3000, Math.round(delay * 1.6));
  }
  return null;
}

/**
 * Bind one generated form. Safe to call once per rendered form; the current
 * variable set is re-read from the DOM so a live re-render cannot desync it.
 */
export function mountCommandForm(form, command, { onResult = null } = {}) {
  if (!form || !command || form.dataset.bound === 'true') return;
  form.dataset.bound = 'true';
  const prefix = form.dataset.idPrefix || nextId(command.name);
  const resultHost = form.querySelector('[data-command-result]');
  const previewLineEl = form.querySelector('[data-preview-line]');
  const previewSource = form.querySelector('[data-preview-source]');
  let activeJob = null;
  let previewTimer = null;
  let previewSeq = 0;
  let dirty = false;

  const currentFields = () => {
    const values = readValues(form);
    if (hasSubcommandField(buildFields(command).fields)) {
      const subName = values[(buildFields(command).fields.find((field) => field.kind === 'subcommand') || {}).name];
      return fieldsForSubcommand(command, subName).fields;
    }
    return buildFields(command, form.dataset.variant || null).fields;
  };

  const refreshPreview = async ({ server = true, showErrors = dirty } = {}) => {
    const fields = currentFields();
    const values = readValues(form);
    const errors = validateFields(fields, values);
    // Do not paint a fresh form red before the operator has touched it; the
    // submit path always shows the full error set.
    if (showErrors) markErrors(form, errors);
    else markErrors(form, []);
    const args = assembleArgs(fields, values);
    if (previewLineEl) previewLineEl.textContent = previewLine(command, args);
    if (previewSource) previewSource.textContent = 'local serialiser';
    if (!server || errors.length) return { args, errors };
    const seq = ++previewSeq;
    try {
      const payload = await api.commandPreview(command.name, args);
      if (seq !== previewSeq || !payload) return { args, errors };
      if (payload.line && previewLineEl) previewLineEl.textContent = payload.line;
      if (previewSource) previewSource.textContent = 'server canonical serialiser';
    } catch (err) {
      if (previewSource) previewSource.textContent = `server preview: ${err.message}`;
    }
    return { args, errors };
  };

  const schedulePreview = () => {
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { refreshPreview({ server: true }).catch(() => {}); }, 250);
  };

  const renderSubcommandFields = () => {
    const base = buildFields(command).fields;
    const subField = base.find((field) => field.kind === 'subcommand');
    if (!subField) return;
    const values = readValues(form);
    const fields = fieldsForSubcommand(command, values[subField.name]).fields;
    const valuesForDefaults = defaultValues(command, fields, { bot: leaderName(), position: livePosition(leaderName()) });
    const host = form.querySelector('[data-command-fields]');
    if (!host) return;
    host.innerHTML = fields.map((field) => fieldHtml(command, field, { ...valuesForDefaults, ...values }, { idPrefix: prefix, botOptionsHtml: (field, value) => botOptions(command, value) })).join('');
    bindInputs();
    schedulePreview();
  };

  const bindInputs = () => {
    for (const input of form.querySelectorAll('[data-field], [data-player-fallback]')) {
      input.addEventListener('input', () => { dirty = true; schedulePreview(); });
      input.addEventListener('change', () => { dirty = true; schedulePreview(); });
    }
    for (const select of form.querySelectorAll('select[data-field]')) {
      if (select.dataset.kind === 'subcommand') {
        select.addEventListener('change', renderSubcommandFields);
      }
    }
  };

  const reset = () => {
    dirty = false;
    const fields = currentFields();
    const values = defaultValues(command, fields, { bot: leaderName(), position: livePosition(leaderName()) });
    for (const input of form.querySelectorAll('[data-field]')) {
      const value = values[input.dataset.field];
      if (input.type === 'checkbox') input.checked = value === true;
      else input.value = value === undefined ? '' : value;
    }
    const fallback = form.querySelector('[data-player-fallback]');
    if (fallback) fallback.value = '';
    if (resultHost) resultHost.innerHTML = '';
    activeJob = null;
    schedulePreview();
  };

  const submit = async (event) => {
    event.preventDefault();
    const button = form.querySelector('[data-command-run]');
    const fields = currentFields();
    const values = readValues(form);
    const errors = validateFields(fields, values);
    markErrors(form, errors);
    if (errors.length) {
      refreshPreview({ server: false }).catch(() => {});
      return;
    }
    const args = assembleArgs(fields, values);
    setButtonLoading(button, true);
    if (resultHost) resultHost.innerHTML = `<div class="tiny muted">Validating with the backend…</div>`;
    try {
      const preview = await api.commandPreview(command.name, args);
      const line = preview.line || previewLine(command, args);
      const proceed = await confirmIfNeeded(command, line, preview, args);
      const confirmed = proceed === true;
      if (!proceed) {
        if (resultHost) resultHost.innerHTML = `<div class="callout callout--warn">${icon('alert')}<div>Cancelled before execution. Nothing was sent.</div></div>`;
        return;
      }
      const payload = {
        name: command.name,
        args,
        // `confirm` is only sent after the operator answered the prompt above.
        confirm: confirmed,
        manifestVersion: (state.manifest && state.manifest.revision) || null
      };
      const longRunning = command.longRunning === true;
      const result = await runCommand({ ...payload, async: longRunning }, { confirm: confirmed });
      if (result && result.accepted && result.job) {
        activeJob = result.job.id;
        if (resultHost) resultHost.innerHTML = resultHtml(result, { line, cancelJobId: result.job.id });
        const job = await pollJob(result.job.id, (update) => {
          if (resultHost) resultHost.innerHTML = resultHtml({ ...update, envelope: null, state: update.state, requestId: update.requestId, error: update.error }, { line });
        });
        if (job && resultHost) {
          resultHost.innerHTML = resultHtml({
            ...job,
            ok: job.state === 'completed',
            state: job.state,
            requestId: job.requestId,
            error: job.error || (job.result && job.result.error) || null,
            result: job.result,
            envelope: {
              status: job.state,
              code: job.code,
              requestId: job.requestId,
              timings: { durationMs: job.durationMs }
            }
          }, { line });
        }
      } else if (resultHost) {
        resultHost.innerHTML = resultHtml(result, { line });
      }
      if (typeof onResult === 'function') onResult(result, { line, args });
    } catch (err) {
      if (err && err.code === 'OUTDATED_INTERFACE') {
        await refreshManifest({ force: true }).catch(() => {});
        toast({ type: 'warning', title: 'Interface updated', message: 'The command registry changed. The controls were rebuilt from the new manifest; review and run again.' });
        if (resultHost) resultHost.innerHTML = `<div class="callout callout--warn">${icon('alert')}<div><strong>Interface rebuilt.</strong> This control was built from an older command manifest. Nothing was executed.</div></div>`;
        return;
      }
      if (resultHost) {
        resultHost.innerHTML = `<div class="callout callout--danger">${icon('alert')}<div><strong>Not executed</strong><div class="tiny">${esc(err.message)}${err.code ? ` · <span class="mono">${esc(err.code)}</span>` : ''}</div></div></div>`;
      }
    } finally {
      setButtonLoading(button, false);
    }
  };

  if (resultHost) {
    resultHost.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-command-cancel-job]');
      if (!button) return;
      const id = button.dataset.commandCancelJob;
      setButtonLoading(button, true);
      try {
        const response = await api.cancelCommandJob(id);
        const note = response && response.note ? response.note : 'Cancellation detaches this view; the backend may still be running.';
        if (resultHost) resultHost.innerHTML = `<div class="callout callout--warn" data-command-result-body><div><strong>Cancel requested</strong><div class="tiny">${esc(note)}</div>${response && response.job ? `<div class="tiny muted">job ${esc(response.job.state)} · handler stopped: no</div>` : ''}</div></div>`;
        activeJob = null;
      } catch (err) {
        toast({ type: 'error', title: 'Cancel failed', message: err.message });
      } finally {
        setButtonLoading(button, false);
      }
    });
  }
  form.addEventListener('submit', submit);
  const resetButton = form.querySelector('[data-command-reset]');
  if (resetButton) resetButton.addEventListener('click', reset);
  const stopButton = form.querySelector('[data-command-stop]');
  if (stopButton) {
    stopButton.addEventListener('click', async () => {
      const values = readValues(form);
      const bot = values.bot && !['all', 'fleet', 'team'].includes(values.bot) ? values.bot : null;
      if (!bot) {
        toast({ type: 'warning', title: 'Choose one bot', message: 'A stop action names a single bot; fleet stop is a separate command.' });
        return;
      }
      const args = (command.stopAction.args || []).map((arg) => (arg === '{bot}' ? bot : arg));
      setButtonLoading(stopButton, true);
      try {
        const result = await runCommand({ name: command.stopAction.name, args, manifestVersion: (state.manifest && state.manifest.revision) || null }, { confirm: true });
        if (resultHost) resultHost.innerHTML = resultHtml(result, { line: previewLine({ name: command.stopAction.name }, args) });
        if (activeJob) await api.cancelCommandJob(activeJob).catch(() => {});
      } catch (err) {
        toast({ type: 'error', title: 'Stop failed', message: err.message });
      } finally {
        setButtonLoading(stopButton, false);
      }
    });
  }
  const variantSelect = form.querySelector('[data-command-variant]');
  if (variantSelect) {
    variantSelect.addEventListener('change', () => {
      form.dataset.variant = variantSelect.value;
      const fields = buildFields(command, variantSelect.value).fields;
      const values = defaultValues(command, fields, { bot: leaderName(), position: livePosition(leaderName()) });
      const host = form.querySelector('[data-command-fields]');
      if (host) {
        host.innerHTML = fields.map((field) => fieldHtml(command, field, values, { idPrefix: prefix, botOptionsHtml: (field, value) => botOptions(command, value) })).join('');
        bindInputs();
      }
      schedulePreview();
    });
  }
  bindInputs();
  refreshPreview({ server: true }).catch(() => {});
}

/** Mount every generated form inside a rendered container. */
export function mountCommandForms(root) {
  if (!root) return;
  for (const form of root.querySelectorAll('[data-command-form]')) {
    const command = findManifestCommand(form.dataset.commandForm);
    if (command) mountCommandForm(form, command);
  }
}

/** Open the generated interface for one command in a dialog. */
export function openCommandDialog(name, { onResult = null } = {}) {
  const command = findManifestCommand(name);
  if (!command) {
    toast({ type: 'error', title: 'Unknown command', message: `“${name}” is not in the current command manifest.` });
    return null;
  }
  const close = openModal({
    title: `Run ${command.name}`,
    description: command.summary || '',
    label: `${command.name} command`,
    wide: true,
    body: `<div class="command-dialog">${commandFormHtml(command)}</div>`,
    footer: `<button class="button button--ghost" type="button" data-command-dialog-close>Close</button>`,
    onMount: (modal, closeFn) => {
      const form = modal.querySelector('[data-command-form]');
      if (form) mountCommandForm(form, command, { onResult: (result, extra) => { if (onResult) onResult(result, extra); } });
      const closeButton = modal.querySelector('[data-command-dialog-close]');
      if (closeButton) closeButton.addEventListener('click', closeFn);
    }
  });
  return close;
}

/**
 * Page-level dock: every command whose authored page is this route, rendered
 * from the manifest. Commands are collapsed by default and mounted lazily, so
 * a page with many commands stays cheap and never duplicates execution logic.
 */
export function renderCommandDock(page) {
  const commands = searchCommands(manifestCommands(), '', { includeInternal: false }).filter((command) => command.page === page);
  if (!commands.length) return '';
  return `<section class="card command-dock" data-command-dock="${esc(page)}">
    <div class="card-header"><div class="card-title">${icon('terminal')} Commands for this page</div><span class="tiny muted">generated from the backend manifest · ${commands.length}</span></div>
    <div class="card-body">
      <div class="stack gap-2">
        ${commands.map((command) => `<details class="command-dock-item" data-command-dock-item="${esc(command.name)}">
          <summary class="command-dock-summary">
            <span class="command-form-title">${icon(command.uiIcon || 'terminal')}<span class="mono">${esc(command.name)}</span></span>
            <span class="chips">
              ${command.availability && !command.availability.available ? badge(`unavailable · ${command.availability.code}`, 'warning') : badge('available', 'ok')}
              ${command.dangerous ? badge('dangerous', 'danger') : ''}
              ${command.cancellable ? badge('long-running', 'info') : ''}
            </span>
          </summary>
          <div class="command-dock-body" data-command-form-host="${esc(command.name)}"><div class="tiny muted">Opening…</div></div>
        </details>`).join('')}
      </div>
    </div>
  </section>`;
}

export function mountCommandDock(root) {
  if (!root) return;
  for (const details of root.querySelectorAll('[data-command-dock-item]')) {
    const name = details.dataset.commandDockItem;
    const host = details.querySelector('[data-command-form-host]');
    if (!host) continue;
    const mount = () => {
      if (host.dataset.mounted === 'true') return;
      const command = findManifestCommand(name);
      if (!command) { host.innerHTML = `<div class="callout callout--danger">Command not in manifest</div>`; return; }
      host.dataset.mounted = 'true';
      host.innerHTML = commandFormHtml(command, { compact: false });
      const form = host.querySelector('[data-command-form]');
      if (form) mountCommandForm(form, command);
    };
    if (details.open) mount();
    details.addEventListener('toggle', () => { if (details.open) mount(); });
  }
}

export { resultHtml as commandResultHtml };
