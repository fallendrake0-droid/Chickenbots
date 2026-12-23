import { icon } from './icons.js';
import { loadAssets } from './assets.js';
import { esc, timeAgo, humanize } from './utils.js';
import { openModal, isModalOpen, confirmDialog, toast, resultMessage, setButtonLoading } from './ui.js';
import {
  init, state, prefs, savePrefs, subscribe, unreadNotifications, notifications,
  markNotificationsRead, serverInfo, fleetHealth, runCommand, runBotAction, runQueueAction,
  fetchLogs, refreshCommands, payloadOf, frontendBuild
} from './store.js';
import { resolveRoute, renderNav, NAV_ITEMS } from './router.js';
import { hasCommand, parseCommandLine, requiresConfirmation } from './commands.js';
import { openAssignDialog, openPriorityDialog, openCreateDialog, openObjectiveDialog, findTask } from './taskActions.js';
import { renderCommandDock, mountCommandDock, openCommandDialog } from './commandForm.js';
import { applyDocumentPrefs } from './pages/system.js';

const dom = {};
let currentRoute = null;
let pending = false;
let lastLiveRender = 0;

function cacheDom() {
  for (const id of ['app', 'sidebar', 'nav', 'sidebar-status', 'sidebar-collapse', 'menu-toggle', 'sidebar-backdrop', 'breadcrumbs', 'server-host', 'server-status', 'fleet-count', 'notifications-toggle', 'notification-dot', 'notifications-panel', 'command-trigger', 'view', 'main', 'toasts', 'modal-root', 'build-badge', 'build-label', 'mission-fleet', 'mission-tasks', 'mission-objective', 'mission-build', 'mission-time', 'mission-date']) {
    dom[id] = document.getElementById(id);
  }
}

function hydrateIcons(root = document) {
  for (const slot of root.querySelectorAll('[data-icon]')) {
    const name = slot.dataset.icon;
    if (!name) continue;
    const wrapper = document.createElement('span');
    wrapper.innerHTML = icon(name);
    const svg = wrapper.querySelector('svg');
    if (slot.classList.contains('icon') && svg) {
      slot.replaceChildren(svg);
      slot.removeAttribute('data-icon');
    } else {
      slot.replaceWith(wrapper.firstElementChild);
    }
  }
}

function applySidebarState() {
  document.documentElement.classList.toggle('sidebar-collapsed', Boolean(prefs.sidebarCollapsed));
  document.body.classList.toggle('sidebar-collapsed', Boolean(prefs.sidebarCollapsed));
  const collapse = dom['sidebar-collapse'];
  if (!collapse) return;
  collapse.setAttribute('aria-expanded', String(!prefs.sidebarCollapsed));
  collapse.setAttribute('aria-label', prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
  const label = collapse.querySelector('.sidebar-collapse-label');
  if (label) label.textContent = prefs.sidebarCollapsed ? 'Expand' : 'Collapse';
}

function buildShell() {
  applySidebarState();
  dom.nav.innerHTML = renderNav('');
  applyNavGroupState();
  hydrateIcons(document);
  applyDocumentPrefs();
}

function applyNavGroupState() {
  const collapsed = Array.isArray(prefs.collapsedGroups) ? prefs.collapsedGroups : [];
  for (const group of dom.nav.querySelectorAll('[data-nav-group]')) {
    const label = group.dataset.navGroup;
    const isCollapsed = collapsed.includes(label);
    group.classList.toggle('is-collapsed', isCollapsed);
    const toggle = group.querySelector('[data-nav-group-toggle]');
    if (toggle) toggle.setAttribute('aria-expanded', String(!isCollapsed));
  }
}

function setActiveNav(path) {
  for (const link of dom.nav.querySelectorAll('[data-nav]')) {
    const active = link.dataset.nav === path;
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function updateMissionRail(fleet) {
  const snap = state.snapshot || {};
  const taskManager = snap.taskManager || {};
  const tasks = Array.isArray(taskManager.tasks) ? taskManager.tasks : [];
  const activeTasks = tasks.filter((task) => task.status === 'ACTIVE' || task.status === 'CLAIMED').length;
  const objective = (Array.isArray(taskManager.objectives) ? taskManager.objectives : [])
    .find((entry) => entry.status === 'ACTIVE');
  if (dom['mission-fleet']) {
    const tone = fleet.total && fleet.online === fleet.total ? 'ok' : fleet.online ? 'warn' : 'danger';
    dom['mission-fleet'].innerHTML = `<span class="status-dot status-dot--${tone}"></span> ${fleet.online} / ${fleet.total}`;
  }
  if (dom['mission-tasks']) {
    const pending = tasks.filter((task) => task.status === 'PENDING').length;
    dom['mission-tasks'].textContent = `${activeTasks} active · ${pending} queued`;
  }
  if (dom['mission-objective']) {
    dom['mission-objective'].textContent = objective
      ? `${objective.title}${objective.progress && objective.progress.target ? ` — ${Math.round((objective.progress.current / objective.progress.target) * 100)}%` : ''}`
      : 'No active objective';
  }
  if (dom['mission-build']) {
    const build = state.build;
    dom['mission-build'].textContent = build
      ? `${build.gitShort || 'nogit'} · ${String(build.frontendHash || '').slice(0, 7)}`
      : 'checking';
  }
}

function tickClock() {
  const now = new Date();
  if (dom['mission-time']) {
    dom['mission-time'].textContent = now.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  if (dom['mission-date']) {
    dom['mission-date'].textContent = now.toLocaleDateString([], { weekday: 'short', day: '2-digit', month: 'short' }).toUpperCase();
  }
}

function startClock() {
  tickClock();
  setInterval(tickClock, 1000);
}

function updateChrome(route) {
  setActiveNav(route.key === 'not-found' ? '' : route.key);
  const crumbs = `<a href="#/">Chickenbots</a> <span aria-hidden="true">/</span> <span>${esc(route.group)}</span> <span aria-hidden="true">/</span> <strong>${esc(route.label)}</strong>`;
  dom.breadcrumbs.innerHTML = crumbs;
  const info = serverInfo();
  if (dom['server-host']) dom['server-host'].textContent = info ? `${info.host}:${info.port}` : 'server not configured';
  const status = dom['server-status'];
  if (status) {
    const tone = state.connection === 'live' ? 'ok' : state.connection === 'offline' ? 'danger' : 'warn';
    status.innerHTML = `<span class="status-dot status-dot--${tone}"></span> ${esc(state.connection === 'live' ? 'telemetry live' : state.connection === 'offline' ? 'telemetry offline' : 'telemetry ' + state.connection)}`;
    status.title = state.connectionDetail || 'Dashboard live-update connection';
  }
  const fleet = fleetHealth();
  if (dom['fleet-count']) dom['fleet-count'].textContent = `${fleet.online} / ${fleet.total}`;
  updateMissionRail(fleet);
  const unread = unreadNotifications();
  if (dom['notification-dot']) {
    dom['notification-dot'].hidden = unread === 0;
    dom['notification-dot'].textContent = unread > 9 ? '9+' : String(unread || '');
  }
  if (dom['notifications-toggle']) dom['notifications-toggle'].setAttribute('aria-label', unread ? `Notifications, ${unread} unread` : 'Notifications');
  const sidebar = dom['sidebar-status'];
  if (sidebar) {
    const tone = state.connection === 'live' ? 'ok' : state.connection === 'offline' ? 'danger' : 'warn';
    const freshness = state.lastStateAt ? ` · updated ${timeAgo(state.lastStateAt)}` : '';
    sidebar.innerHTML = `<span class="status-dot status-dot--${tone}${tone === 'ok' ? ' status-dot--pulse' : ''}"></span><span>${esc(state.connection === 'live' ? `Live · ${fleet.online}/${fleet.total} online${freshness}` : state.connectionDetail)}</span>`;
    sidebar.title = state.connection === 'live' ? `Telemetry received ${state.lastStateAt ? new Date(state.lastStateAt).toLocaleTimeString() : 'never'}` : (state.connectionDetail || 'Telemetry unavailable');
  }
  const build = state.build;
  if (dom['build-label']) {
    const label = build
      ? `${build.gitShort || 'nogit'} · ${String(build.frontendHash || '').slice(0, 7)}`
      : `${String(frontendBuild.buildId || 'loading').split('+')[0]} · checking`;
    dom['build-label'].textContent = label;
  }
  if (dom['build-badge'] && build) {
    const manifest = state.manifest;
    const manifestText = manifest
      ? `manifest ${manifest.version} (schema ${manifest.schemaVersion}, revision ${String(manifest.revision).slice(0, 12)})`
      : 'manifest pending';
    dom['build-badge'].title = `Frontend ${build.frontendHash} · backend ${build.backendHash} · ${manifestText} · built ${new Date(build.builtAt).toLocaleString()}`;
  }
  document.title = `${route.label} · Chickenbots`;
  updateBanner();
  updateBuildBanner();
}

/**
 * A shell cached before asset fingerprinting can pair an old meta build with a
 * new backend. Make that visible instead of silently letting the tab operate on
 * mismatched interfaces.
 */
function updateBuildBanner() {
  const main = dom.main;
  if (!main) return;
  const backend = state.build;
  const current = document.getElementById('build-banner');
  const mismatched = Boolean(backend && frontendBuild.buildId && backend.buildId !== frontendBuild.buildId);
  if (!mismatched) {
    if (current) current.remove();
    return;
  }
  if (!current) {
    const banner = document.createElement('div');
    banner.id = 'build-banner';
    banner.className = 'callout callout--warn global-banner';
    banner.setAttribute('role', 'alert');
    banner.innerHTML = `${icon('alert')}<div><strong>Dashboard build changed.</strong> This tab loaded <span class="mono">${esc(frontendBuild.buildId || 'unknown')}</span>, but the server is serving <span class="mono">${esc(backend.buildId)}</span>. <button class="button button--sm" type="button" data-reload-app>Reload latest</button></div>`;
    main.insertBefore(banner, document.getElementById('view'));
  }
}

function updateBanner() {
  const main = dom.main;
  if (!main) return;
  let banner = document.getElementById('connection-banner');
  const degraded = state.connection === 'offline' || state.connection === 'reconnecting';
  if (!degraded) {
    if (banner) banner.remove();
    return;
  }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'connection-banner';
    banner.className = 'callout callout--warn global-banner';
    banner.setAttribute('role', 'status');
    const anchor = document.getElementById('view');
    main.insertBefore(banner, anchor);
  }
  banner.innerHTML = `${icon('wifi-off')}<div><strong>${state.connection === 'offline' ? 'Backend unreachable' : 'Reconnecting'}</strong> ${esc(state.connectionDetail)}${state.lastStateAt ? ` Last state ${esc(timeAgo(state.lastStateAt))}.` : ''}</div>`;
}

function captureForms(root) {
  return [...root.querySelectorAll('input, select, textarea')].map((element) => ({
    value: element.value,
    checked: element.checked
  }));
}

function restoreForms(root, saved) {
  const elements = [...root.querySelectorAll('input, select, textarea')];
  saved.forEach((entry, index) => {
    const element = elements[index];
    if (!element) return;
    if (element.type === 'checkbox' || element.type === 'radio') element.checked = entry.checked;
    else if (element.value !== entry.value) element.value = entry.value;
  });
}

function focusedFormIndex(root) {
  const active = document.activeElement;
  if (!active || !root.contains(active)) return -1;
  if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) return -1;
  return [...root.querySelectorAll('input, select, textarea')].indexOf(active);
}

function cssEscape(value) {
  if (window.CSS && CSS.escape) return CSS.escape(value);
  return String(value).replace(/["\\]/g, '\\$&');
}

function isTypingInsideView() {
  const active = document.activeElement;
  if (!active || !dom.view.contains(active)) return false;
  return ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
}

/* --------------------------------------------------------- live DOM morph */

const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

function childKey(node) {
  if (node.nodeType === 3) return '#text';
  if (node.nodeType !== 1) return '#other';
  const tag = node.tagName;
  const id = node.id ? `#${node.id}` : '';
  let signature = '';
  for (const attribute of node.attributes) {
    if (attribute.name.startsWith('data-') && attribute.name !== 'data-icon' && attribute.name !== 'data-busy') {
      signature = `[${attribute.name}=${attribute.value}]`;
      break;
    }
  }
  return `${tag}${id}${signature}.${node.className || ''}`;
}

function canMorph(oldNode, newNode) {
  if (oldNode.nodeType !== newNode.nodeType) return false;
  if (oldNode.nodeType === 1 && oldNode.tagName !== newNode.tagName) return false;
  return true;
}

function morphElement(oldNode, newNode) {
  if (oldNode.nodeType === 1 && oldNode.classList.contains('icon')) {
    if (oldNode.innerHTML !== newNode.innerHTML) oldNode.innerHTML = newNode.innerHTML;
    return oldNode;
  }
  if (oldNode.nodeType === 1 && newNode.nodeType === 1) {
    if (newNode.hasAttribute('data-preserve-children') || oldNode.hasAttribute('data-preserve-children')) return oldNode;
    const oldForm = FORM_TAGS.has(oldNode.tagName);
    for (const attribute of [...newNode.attributes]) {
      if (oldForm && (attribute.name === 'value' || attribute.name === 'checked')) continue;
      if (oldNode.getAttribute(attribute.name) !== attribute.value) oldNode.setAttribute(attribute.name, attribute.value);
    }
    for (const attribute of [...oldNode.attributes]) {
      if (!newNode.hasAttribute(attribute.name) && !(oldForm && attribute.name === 'value')) oldNode.removeAttribute(attribute.name);
    }
  }
  if (oldNode.nodeType === 3) {
    if (oldNode.nodeValue !== newNode.nodeValue) oldNode.nodeValue = newNode.nodeValue;
    return oldNode;
  }
  if (oldNode.nodeType !== 1) return oldNode;
  morphChildren(oldNode, newNode);
  return oldNode;
}

function morphChildren(oldParent, newParent) {
  if (newParent.hasAttribute && newParent.hasAttribute('data-preserve-children')) return;
  const pools = new Map();
  for (const child of [...oldParent.childNodes]) {
    const key = childKey(child);
    if (!pools.has(key)) pools.set(key, []);
    pools.get(key).push(child);
  }
  let cursor = 0;
  for (const newChild of [...newParent.childNodes]) {
    const key = childKey(newChild);
    const pool = pools.get(key) || [];
    const match = pool.shift();
    let node;
    if (match && canMorph(match, newChild)) {
      const busy = match.nodeType === 1 && (match.dataset.busy === 'true' || match.classList.contains('is-loading'));
      node = busy ? match : morphElement(match, newChild);
    } else node = document.importNode(newChild, true);
    if (node.parentNode === oldParent) {
      const current = oldParent.childNodes[cursor];
      if (current !== node) oldParent.insertBefore(node, current || null);
    } else {
      oldParent.insertBefore(node, oldParent.childNodes[cursor] || null);
    }
    cursor++;
  }
  while (oldParent.childNodes.length > cursor) oldParent.removeChild(oldParent.lastChild);
}

function liveMorph(holder) {
  const existing = dom.view.querySelector('.view-inner');
  if (!existing) return false;
  if (existing.hasAttribute('data-page-key') && holder.getAttribute('data-page-key') !== existing.getAttribute('data-page-key')) return false;
  morphChildren(existing, holder);
  return true;
}

function render(options = {}) {
  const { routeChange = false, force = false } = options;
  if (!force && isModalOpen()) return;
  if (!force && !routeChange && isTypingInsideView()) return;
  const route = resolveRoute();
  const sameRoute = currentRoute && currentRoute.key === route.key && JSON.stringify(currentRoute.params) === JSON.stringify(route.params);
  if (currentRoute && !sameRoute && currentRoute.page && typeof currentRoute.page.unmount === 'function') {
    try { currentRoute.page.unmount(); } catch (err) { console.error('unmount failed', err); }
  }
  if (!routeChange && !force && sameRoute && Date.now() - lastLiveRender < 350) return;
  lastLiveRender = Date.now();
  const scrollY = window.scrollY;
  const formIndex = focusedFormIndex(dom.view);
  const forms = !routeChange && sameRoute ? captureForms(dom.view) : null;
  const holder = document.createElement('div');
  holder.className = 'view-inner';
  holder.setAttribute('data-page-key', `${route.key}:${(route.params || []).join('/')}`);
  let html = '';
  try {
    html = route.page.render({ params: route.params || [], query: route.query || {}, route });
  } catch (err) {
    console.error('render failed', err);
    html = `<div class="page"><div class="card"><div class="empty-state"><strong>This view failed to render</strong><p>${esc(err.message)}</p><button class="button" type="button" data-refresh-view>Reload view</button></div></div></div>`;
  }
  holder.innerHTML = html;
  // Every page gets the manifest-driven command dock for its own commands. It
  // is generated here, once, rather than by editing each page: a new backend
  // command with `page: '<route>'` appears on that page automatically.
  const dock = renderCommandDock(route.key);
  if (dock) {
    const pageRoot = holder.querySelector('.page') || holder;
    pageRoot.insertAdjacentHTML('beforeend', dock);
  }
  const live = sameRoute && !routeChange && !force && liveMorph(holder);
  if (!live) {
    dom.view.replaceChildren(holder);
    try {
      if (route.page.mount) route.page.mount(holder, route.params || [], route.query || {});
    } catch (err) {
      console.error('mount failed', err);
    }
    mountCommandDock(holder);
    hydrateIcons(holder);
    if (forms) {
      restoreForms(holder, forms);
      if (formIndex >= 0) {
        const focusTarget = [...holder.querySelectorAll('input, select, textarea')][formIndex];
        if (focusTarget) focusTarget.focus({ preventScroll: true });
      }
    }
  }
  if (live && route.page.update) {
    try { route.page.update(dom.view.querySelector('.view-inner'), route.params || [], route.query || {}); }
    catch (err) { console.error('update failed', err); }
  }
  if (live) mountCommandDock(dom.view.querySelector('.view-inner'));
  currentRoute = route;
  updateChrome(route);
  if (routeChange) {
    window.scrollTo(0, 0);
    closeNotifications();
    closeDropdowns();
  } else {
    window.scrollTo({ top: scrollY, left: 0 });
  }
}

function scheduleRender(options = {}) {
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    render(options);
  }, 120);
}

function loadingView() {
  dom.view.innerHTML = `
    <div class="page">
      <div class="skeleton skeleton--title"></div>
      <div class="skeleton skeleton--line short"></div>
      <div class="grid grid--stats" style="margin-top:20px">${Array.from({ length: 4 }, () => '<div class="card skeleton-card"><div class="skeleton skeleton--line short"></div><div class="skeleton skeleton--title"></div><div class="skeleton skeleton--line"></div></div>').join('')}</div>
      <div class="grid grid--2" style="margin-top:16px">${Array.from({ length: 2 }, () => '<div class="card skeleton-card"><div class="skeleton skeleton--title"></div><div class="skeleton skeleton--line"></div><div class="skeleton skeleton--line"></div><div class="skeleton skeleton--line short"></div></div>').join('')}</div>
    </div>`;
}

/* ---------------------------------------------------------------- toasts */

function notify(type, title, message, duration) {
  toast({ type, title, message, duration });
}

/* ------------------------------------------------------------ command run */

async function executeLine(line, { danger = false, confirmTitle = 'Confirm command', confirmMessage = '', successTitle = null } = {}) {
  // Ask for confirmation before the first attempt whenever the registry says
  // this exact invocation is destructive. The backend still enforces it; this
  // only avoids a guaranteed round-trip rejection.
  let needsConfirmation = danger;
  try {
    const parsed = parseCommandLine(line);
    if (parsed.name && requiresConfirmation(parsed.name, parsed.args)) needsConfirmation = true;
  } catch (_) { /* the backend reports tokenizer errors */ }
  if (needsConfirmation) {
    const ok = await confirmDialog({
      title: confirmTitle,
      message: confirmMessage || `Run “${line}”?`,
      confirmLabel: 'Run command',
      details: 'This command changes live team or world state and cannot be undone from the dashboard.'
    });
    if (!ok) return null;
  }
  const result = await runCommand(line, { confirm: needsConfirmation });
  const payload = payloadOf(result);
  if (payload && payload.requiresConfirmation) {
    const ok = await confirmDialog({
      title: 'Backend confirmation required',
      message: payload.error || 'This action requires explicit confirmation.',
      confirmLabel: 'Confirm and run',
      details: 'The backend rejected the first attempt and asked for explicit confirmation.'
    });
    if (!ok) return null;
    const retried = await runCommand(line, { confirm: true });
    const message = resultMessage(retried);
    notify(message.type, successTitle || message.title, message.message, message.type === 'error' ? 8000 : 4200);
    return retried;
  }
  const message = resultMessage(result);
  notify(message.type, successTitle || message.title, message.message, message.type === 'error' ? 8000 : 4200);
  return result;
}

async function onCommandButton(button) {
  if (button.dataset.busy === 'true') return;
  const line = button.dataset.command || '';
  try {
    const parsed = parseCommandLine(line);
    if (!parsed.name || !hasCommand(parsed.name)) {
      notify('error', 'Command unavailable', `“${parsed.name || line}” is not in the backend command catalogue. The control was not executed.`, 9000);
      return;
    }
    button.dataset.busy = 'true';
    setButtonLoading(button, true);
    await executeLine(line, {
      danger: button.dataset.danger === 'true',
      confirmTitle: button.dataset.confirmTitle || 'Confirm command',
      confirmMessage: button.dataset.confirmMessage || '',
      successTitle: button.dataset.successTitle || null
    });
    refreshCommands();
  } catch (err) {
    notify('error', 'Command failed', err.message || 'The backend rejected the command.', 8000);
  } finally {
    button.dataset.busy = 'false';
    setButtonLoading(button, false);
  }
}

async function onFleetCommand(button) {
  const base = button.dataset.fleetCommand;
  if (!base) return;
  if (button.dataset.danger === 'true') {
    const ok = await confirmDialog({
      title: button.dataset.confirmTitle || 'Confirm fleet command',
      message: button.dataset.confirmMessage || `Run “${base}” for every bot?`,
      confirmLabel: 'Run for all bots',
      details: 'Each bot receives the command individually. Failures are reported per bot.'
    });
    if (!ok) return;
  }
  setButtonLoading(button, true);
  const failures = [];
  let ok = 0;
  let line = base;
  try {
    // One command reaches the whole fleet. The registry fans out with bounded
    // concurrency and returns a structured row per bot; the browser must not
    // issue ten separate commands (that is what "one command per bot" means).
    const [verb, ...rest] = base.split(/\s+/);
    if (!hasCommand(verb)) {
      failures.push(`“${verb}” is not in the backend command catalogue`);
      setButtonLoading(button, false);
      notify('error', 'Fleet command unavailable', failures[0], 9000);
      return;
    }
    if (rest.length && ['all', 'fleet', 'team'].includes(String(rest[0]).toLowerCase())) {
      setButtonLoading(button, false);
      notify('error', 'Invalid fleet control', `data-fleet-command must carry the verb only; “${base}” would have produced “${verb} all all …”.`, 9000);
      return;
    }
    line = `${verb} all${rest.length ? ` ${rest.join(' ')}` : ''}`;
    const result = await runCommand(line);
    const payload = payloadOf(result);
    const rows = Array.isArray(payload && payload.results) ? payload.results : [];
    for (const row of rows) {
      if (row && row.ok === false) failures.push(`${row.bot || 'fleet'}: ${row.error || row.code || 'rejected'}`);
      else if (row && row.ok === true) ok++;
    }
    if (!rows.length && payload && payload.ok === false) failures.push(payload.error || 'rejected');
    if (!rows.length && payload && payload.ok !== false) {
      notify('info', 'Fleet command accepted', `The backend accepted “${line}”. No per-bot rows were returned, so completion is not claimed.`, 6000);
      fetchLogs();
      return;
    }
  } catch (err) {
    failures.push(err.message);
  }
  setButtonLoading(button, false);
  if (failures.length) notify('warn', `${ok} accepted · ${failures.length} failed`, failures.slice(0, 3).join(' · '), 9000);
  else notify('success', 'Fleet command accepted', `${ok} bot${ok === 1 ? '' : 's'} accepted “${line}”. Accepted is not the same as completed.`);
  fetchLogs();
}

async function onBotAction(button) {
  const name = button.dataset.bot;
  const action = button.dataset.botAction;
  if (!name || !action) return;
  if (action === 'disconnect') {
    const ok = await confirmDialog({
      title: `Disconnect ${name}`,
      message: `Disconnect the session for ${name}?`,
      confirmLabel: 'Disconnect',
      details: 'The bot will leave the server. Autonomy may reconnect it depending on the connection gate.'
    });
    if (!ok) return;
  }
  setButtonLoading(button, true);
  try {
    const result = await runBotAction(name, action);
    if (result && result.ok === false) notify('error', 'Action failed', result.error || 'Backend rejected the action.', 8000);
    else notify('success', `${humanize(action)} ${action === 'state' ? 'read' : 'requested'}`, `${name}: ${result && result.text ? result.text : 'backend confirmed'}`, 4500);
  } catch (err) {
    notify('error', 'Action failed', err.message, 8000);
  } finally {
    setButtonLoading(button, false);
  }
}

async function onQueueAction(button) {
  const action = button.dataset.queueAction;
  if (!action) return;
  if (action === 'reset-cooldown') {
    const ok = await confirmDialog({
      title: 'Clear join queue cooldown',
      message: 'Clear the fleet-wide join cooldown and throttle strike counter?',
      confirmLabel: 'Clear cooldown',
      details: 'Only do this when you know the server throttle has expired. Hammering a live throttle can extend it.'
    });
    if (!ok) return;
  }
  setButtonLoading(button, true);
  try {
    const result = await runQueueAction(action);
    if (result && result.ok === false) notify('error', 'Queue action failed', result.error || 'Backend rejected the action.', 8000);
    else notify('success', 'Join queue updated', action === 'retry-all' ? `${result.queued || 0} reconnect(s) queued` : 'Cooldown cleared', 4500);
  } catch (err) {
    notify('error', 'Queue action failed', err.message, 8000);
  } finally {
    setButtonLoading(button, false);
  }
}

/* --------------------------------------------------------------- dropdown */

function closeDropdowns(except = null) {
  for (const menu of document.querySelectorAll('.dropdown-menu')) {
    if (menu === except) continue;
    menu.hidden = true;
    const trigger = document.querySelector(`[data-dropdown="${cssEscape(menu.id)}"]`);
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
  }
}

function toggleDropdown(trigger) {
  const id = trigger.dataset.dropdown;
  const menu = document.getElementById(id);
  if (!menu) return;
  const willOpen = menu.hidden;
  closeDropdowns(menu);
  menu.hidden = !willOpen;
  trigger.setAttribute('aria-expanded', String(willOpen));
  if (willOpen) {
    const first = menu.querySelector('button, a');
    if (first) setTimeout(() => first.focus(), 20);
  }
}

/* ------------------------------------------------------------ notifications */

function openNotifications() {
  const panel = dom['notifications-panel'];
  if (!panel) return;
  const items = notifications();
  panel.innerHTML = `
    <div class="panel-header">
      <div><strong>Notifications</strong><span class="tiny muted">${unreadNotifications()} unread</span></div>
      <button class="icon-button" type="button" data-panel-close aria-label="Close notifications">${icon('x')}</button>
    </div>
    <div class="panel-body">
      ${items.length ? items.slice(0, 18).map((item) => `<div class="notification-row ${item.at > (prefs.notificationsReadAt || 0) ? 'is-unread' : ''}">
        <span class="notification-icon notification-icon--${item.level === 'error' ? 'danger' : item.level === 'warn' ? 'warn' : 'info'}">${icon(item.level === 'error' ? 'alert-circle' : item.level === 'warn' ? 'alert' : 'info')}</span>
        <div class="notification-main"><div class="notification-title">${esc(item.title)}</div><div class="notification-detail">${esc(item.detail)} · ${item.at ? esc(timeAgo(item.at)) : ''}</div></div>
      </div>`).join('') : `<div class="empty-state" style="padding:26px"><strong>No notifications</strong><p>Fleet alerts and warning/error entries appear here.</p></div>`}
    </div>
    <div class="panel-footer">
      <button class="button button--sm" type="button" data-panel-read>${icon('check')} Mark all read</button>
      <a class="button button--sm button--primary" href="#/notifications">View all</a>
    </div>`;
  panel.hidden = false;
  dom['notifications-toggle'].setAttribute('aria-expanded', 'true');
  panel.querySelector('[data-panel-close]').addEventListener('click', closeNotifications);
  panel.querySelector('[data-panel-read]').addEventListener('click', () => {
    markNotificationsRead();
    openNotifications();
    updateChrome(currentRoute || resolveRoute());
  });
}

function closeNotifications() {
  const panel = dom['notifications-panel'];
  if (!panel) return;
  panel.hidden = true;
  if (dom['notifications-toggle']) dom['notifications-toggle'].setAttribute('aria-expanded', 'false');
}

function toggleNotifications() {
  const panel = dom['notifications-panel'];
  if (!panel) return;
  if (panel.hidden) openNotifications();
  else closeNotifications();
}

/* --------------------------------------------------------------- palette */

function openPalette() {
  const navItems = NAV_ITEMS.map((item) => ({ type: 'nav', id: item.path, label: item.label, meta: item.group, icon: item.icon }));
  const commandItems = state.commands.filter((command) => command.palette !== false).map((command) => ({
    type: 'command', id: command.name, label: command.name,
    meta: [humanize(command.category || 'command'), command.summary].filter(Boolean).join(' · '),
    keywords: [command.category, ...(command.aliases || []), command.usage, ...(command.requiredArgs || [])].filter(Boolean).join(' '),
    usage: command.usage, dangerous: command.dangerous,
    readOnly: command.readOnly === true,
    confirmation: command.confirmation || (command.requiresConfirmation ? 'always' : 'never'),
    requiredArgs: command.requiredArgs || [],
    icon: 'terminal'
  }));
  let filtered = [];
  let index = 0;
  const close = openModal({
    title: 'Command palette',
    label: 'Command palette',
    body: `
      <div class="palette">
        <div class="palette-input">${icon('search')}<input class="input" type="text" data-palette-input autofocus placeholder="Search pages or type a command…" aria-label="Search pages or type a command" autocomplete="off" spellcheck="false"></div>
        <div class="palette-list" data-palette-list role="listbox" aria-label="Results"></div>
        <div class="palette-hint"><kbd>↑</kbd><kbd>↓</kbd> navigate · <kbd>Enter</kbd> select · <kbd>Esc</kbd> close</div>
      </div>`,
    wide: false,
    onMount: (modal, closeFn) => {
      const input = modal.querySelector('[data-palette-input]');
      const list = modal.querySelector('[data-palette-list]');
      const runText = (text) => {
        if (!text.trim()) return;
        closeFn();
        const name = text.trim().split(/\s+/)[0].toLowerCase();
        const meta = state.commands.find((command) => command.name === name || (command.aliases || []).includes(name));
        if (meta) {
          const recent = [meta.name, ...(Array.isArray(prefs.recentCommands) ? prefs.recentCommands : []).filter((entry) => entry !== meta.name)].slice(0, 6);
          savePrefs({ recentCommands: recent });
        }
        executeLine(text.trim(), meta && meta.dangerous ? { danger: true, confirmTitle: `Run ${name}`, confirmMessage: `Run “${text.trim()}”?` } : {})
          .catch((err) => notify('error', 'Command failed', err.message, 8000));
      };
      const renderList = () => {
        const query = input.value.trim().toLowerCase();
        const rank = (items, extra) => items
          .map((item) => ({ item, score: fuzzyScore(`${item.label} ${item.meta} ${item.keywords || ''} ${extra ? extra(item) : ''}`, query) }))
          .filter((entry) => entry.score >= 0)
          .sort((left, right) => right.score - left.score)
          .map((entry) => entry.item);
        const navMatches = rank(navItems).slice(0, 8);
        const recentNames = Array.isArray(prefs.recentCommands) ? prefs.recentCommands : [];
        const recentMatches = query ? [] : recentNames.map((name) => commandItems.find((item) => item.id === name)).filter(Boolean);
        const cmdMatches = rank(commandItems, (item) => item.usage || '').filter((item) => !recentMatches.includes(item)).slice(0, 12);
        filtered = [];
        let html = '';
        if (query) {
          filtered.push({ type: 'run', id: input.value.trim() });
          html += paletteRow({ type: 'run', label: `Run “${input.value.trim()}”`, meta: 'Send this exact line to the backend', icon: 'terminal', index: filtered.length - 1, active: index === filtered.length - 1 });
        }
        if (recentMatches.length) {
          html += `<div class="palette-section">Recent commands</div>`;
          for (const item of recentMatches) {
            filtered.push(item);
            html += paletteRow({ ...item, index: filtered.length - 1, active: index === filtered.length - 1 });
          }
        }
        if (navMatches.length) {
          html += `<div class="palette-section">Pages</div>`;
          for (const item of navMatches) {
            filtered.push(item);
            html += paletteRow({ ...item, index: filtered.length - 1, active: index === filtered.length - 1 });
          }
        }
        if (cmdMatches.length) {
          html += `<div class="palette-section">Commands</div>`;
          for (const item of cmdMatches) {
            filtered.push(item);
            html += paletteRow({ ...item, usage: item.usage, index: filtered.length - 1, active: index === filtered.length - 1 });
          }
        }
        list.innerHTML = html || `<div class="palette-empty">No matches. Type a full command to run it.</div>`;
        list.querySelectorAll('[data-palette-index]').forEach((row) => row.addEventListener('click', () => activate(Number(row.dataset.paletteIndex))));
      };
      const activate = (at) => {
        const item = filtered[at];
        if (!item) return;
        if (item.type === 'run') runText(item.id);
        else if (item.type === 'nav') { closeFn(); location.hash = `#/${item.id}`; }
        else {
          // Selecting a command opens the generated interface for its schema.
          // The palette never assembles a command line from a label; the form
          // owns argument order, validation and the canonical preview.
          closeFn();
          openCommandDialog(item.id);
        }
      };
      const keydown = (event) => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          index = Math.min(filtered.length - 1, index + 1);
          renderList();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          index = Math.max(0, index - 1);
          renderList();
        } else if (event.key === 'Enter') {
          event.preventDefault();
          if (filtered[index]) activate(index);
          else if (input.value.trim()) runText(input.value);
        }
      };
      input.addEventListener('input', () => { index = 0; renderList(); });
      input.addEventListener('keydown', keydown);
      renderList();
      setTimeout(() => input.focus(), 40);
    }
  });
  return close;
}

function fuzzyScore(text, query) {
  const haystack = String(text || '').toLowerCase();
  if (!query) return 1;
  const direct = haystack.indexOf(query);
  if (direct >= 0) return 1000 - direct + query.length * 8;
  let at = 0;
  let score = 0;
  let streak = 0;
  for (const char of query) {
    if (char === ' ') continue;
    const found = haystack.indexOf(char, at);
    if (found < 0) return -1;
    streak = found === at ? streak + 1 : 0;
    score += 10 + streak * 6;
    at = found + 1;
  }
  return score - Math.min(80, at);
}

function paletteRow(item) {
  return `<button class="palette-row${item.active ? ' is-active' : ''}" type="button" role="option" aria-selected="${Boolean(item.active)}" data-palette-index="${item.index}">
    <span class="palette-icon">${icon(item.icon || 'chevron-right')}</span>
    <span class="palette-main"><span class="palette-label">${esc(item.label)}</span><span class="palette-meta">${esc(item.meta || '')}</span>${item.usage ? `<span class="palette-usage mono">${esc(item.usage)}</span>` : ''}</span>
    ${item.dangerous ? '<span class="badge badge--danger">dangerous</span>' : ''}
    ${item.readOnly ? '<span class="badge badge--outline">read-only</span>' : ''}
    ${!item.readOnly && item.confirmation && item.confirmation !== 'never' ? '<span class="badge badge--warn">confirm</span>' : ''}
    ${item.requiredArgs && item.requiredArgs.length ? `<span class="badge badge--outline">${item.requiredArgs.length} required</span>` : ''}
    ${item.type === 'nav' ? '<span class="palette-key">go</span>' : '<span class="palette-key">↵</span>'}
  </button>`;
}

/* ---------------------------------------------------------------- wiring */

function wireShell() {
  const shortcut = document.querySelector('#command-trigger kbd');
  if (shortcut) shortcut.textContent = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘K' : 'Ctrl K';
  const menu = dom['menu-toggle'];
  if (menu) menu.addEventListener('click', () => {
    const open = !document.body.classList.contains('sidebar-open');
    document.body.classList.toggle('sidebar-open', open);
    dom['sidebar-backdrop'].hidden = !open;
    menu.setAttribute('aria-expanded', String(open));
  });
  if (dom['sidebar-backdrop']) dom['sidebar-backdrop'].addEventListener('click', () => {
    document.body.classList.remove('sidebar-open');
    dom['sidebar-backdrop'].hidden = true;
    dom['menu-toggle'].setAttribute('aria-expanded', 'false');
  });
  const collapse = dom['sidebar-collapse'];
  if (collapse) collapse.addEventListener('click', () => {
    savePrefs({ sidebarCollapsed: !prefs.sidebarCollapsed });
    applySidebarState();
  });
  if (dom['command-trigger']) dom['command-trigger'].addEventListener('click', openPalette);
  if (dom['notifications-toggle']) dom['notifications-toggle'].addEventListener('click', (event) => {
    event.stopPropagation();
    toggleNotifications();
  });
  dom.nav.addEventListener('click', (event) => {
    const groupToggle = event.target.closest('[data-nav-group-toggle]');
    if (groupToggle) {
      const label = groupToggle.dataset.navGroupToggle;
      const collapsed = new Set(Array.isArray(prefs.collapsedGroups) ? prefs.collapsedGroups : []);
      if (collapsed.has(label)) collapsed.delete(label);
      else collapsed.add(label);
      savePrefs({ collapsedGroups: [...collapsed] });
      applyNavGroupState();
      return;
    }
    const link = event.target.closest('[data-nav]');
    if (!link) return;
    if (window.innerWidth <= 780) {
      document.body.classList.remove('sidebar-open');
      dom['sidebar-backdrop'].hidden = true;
      dom['menu-toggle'].setAttribute('aria-expanded', 'false');
    }
  });
  document.addEventListener('click', (event) => {
    const dropdownTrigger = event.target.closest('[data-dropdown]');
    if (dropdownTrigger) {
      event.preventDefault();
      toggleDropdown(dropdownTrigger);
      return;
    }
    if (!event.target.closest('.dropdown-menu')) closeDropdowns();
    if (!event.target.closest('#notifications-panel') && !event.target.closest('#notifications-toggle')) closeNotifications();
  });
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (!isModalOpen()) openPalette();
    }
    if (event.key === 'Escape') {
      closeNotifications();
      closeDropdowns();
      if (document.body.classList.contains('sidebar-open')) {
        document.body.classList.remove('sidebar-open');
        dom['sidebar-backdrop'].hidden = true;
        dom['menu-toggle'].setAttribute('aria-expanded', 'false');
        dom['menu-toggle'].focus();
      }
    }
    if (event.key === '/' && !isModalOpen() && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      event.preventDefault();
      openPalette();
    }
  });
  dom['server-chip'] && dom['server-chip'].addEventListener('click', () => { location.hash = '#/connections'; });
  dom['fleet-chip'] && dom['fleet-chip'].addEventListener('click', () => { location.hash = '#/bots'; });
}

function wireGlobalActions() {
  document.addEventListener('click', async (event) => {
    const commandButton = event.target.closest('[data-command]');
    if (commandButton) {
      event.preventDefault();
      closeDropdowns();
      await onCommandButton(commandButton);
      return;
    }
    const openCommand = event.target.closest('[data-command-open]');
    if (openCommand) {
      event.preventDefault();
      closeDropdowns();
      openCommandDialog(openCommand.dataset.commandOpen);
      return;
    }
    const fleetButton = event.target.closest('[data-fleet-command]');
    if (fleetButton) {
      event.preventDefault();
      await onFleetCommand(fleetButton);
      return;
    }
    const botAction = event.target.closest('[data-bot-action]');
    if (botAction) {
      event.preventDefault();
      await onBotAction(botAction);
      return;
    }
    const queueAction = event.target.closest('[data-queue-action]');
    if (queueAction) {
      event.preventDefault();
      await onQueueAction(queueAction);
      return;
    }
    const assign = event.target.closest('[data-task-assign]');
    if (assign) {
      const task = findTask(assign.dataset.taskAssign);
      if (task) openAssignDialog(task);
      else notify('warn', 'Task not found', 'The task board changed before the dialog opened.');
      return;
    }
    const priority = event.target.closest('[data-task-priority]');
    if (priority) {
      const task = findTask(priority.dataset.taskPriority);
      if (task) openPriorityDialog(task);
      return;
    }
    if (event.target.closest('[data-new-task]')) {
      openCreateDialog();
      return;
    }
    if (event.target.closest('[data-new-objective]')) {
      event.preventDefault();
      openObjectiveDialog();
      return;
    }
    if (event.target.closest('[data-command-palette]')) {
      openPalette();
      return;
    }
    if (event.target.closest('[data-refresh-logs]')) {
      fetchLogs();
      notify('info', 'Logs refreshed', 'Requested the latest log entries from the backend.', 2500);
      return;
    }
    if (event.target.closest('[data-refresh-view]')) {
      render({ force: true, routeChange: true });
      return;
    }
    if (event.target.closest('[data-reload-app]')) {
      event.preventDefault();
      location.reload();
    }
  });
}

/**
 * A typed URL such as /players or /bots/Bobthechicken is served the shell by the
 * backend so a refresh does not 404. Move that route into the hash before the
 * first render, otherwise the operator would land on Overview and lose context.
 */
function adoptPathDeepLink() {
  if (location.hash) return;
  const segments = location.pathname.split('/').filter(Boolean);
  if (!segments.length || (segments.length === 1 && segments[0] === 'index.html')) return;
  let target = '/#/';
  try {
    target = `/#/${segments.map((segment) => encodeURIComponent(decodeURIComponent(segment))).join('/')}${location.search}`;
  } catch (_) {
    target = `/#/${segments.join('/')}${location.search}`;
  }
  try { history.replaceState(null, '', target); } catch (_) { /* history can be restricted */ }
}

function start() {
  adoptPathDeepLink();
  cacheDom();
  startClock();
  buildShell();
  wireShell();
  wireGlobalActions();
  loadingView();
  subscribe((kind) => {
    if (kind === 'logs') scheduleRender();
    else if (kind === 'state' || kind === 'connection' || kind === 'init' || kind === 'commands' || kind === 'notifications') scheduleRender();
    else if (kind === 'manifest' || kind === 'manifest-sync') scheduleRender();
    else if (kind === 'prefs') scheduleRender();
    // The Live World page owns its own world-triggered refetch. Other pages
    // (Overview) still need a morph when a new world delta lands.
    else if (kind === 'world' && (!currentRoute || currentRoute.key !== 'world')) scheduleRender();
  });
  window.addEventListener('hashchange', () => render({ routeChange: true, force: true }));
  document.addEventListener('app:rerender', () => render({ force: true }));
  document.addEventListener('app:sidebar-pref', applySidebarState);
  init().then(() => {
    render({ force: true, routeChange: true });
    refreshCommands();
    // Downloaded icons arrive after the first paint; re-render once so the
    // sidebar and page headers pick them up (a missing asset keeps the inline
    // SVG, so this is purely additive).
    loadAssets().then(() => render({ force: true }));
  }).catch((err) => {
    console.error(err);
    render({ force: true, routeChange: true });
    notify('error', 'Startup failed', err.message || 'Unable to reach the backend.', 10000);
  });
}

start();
