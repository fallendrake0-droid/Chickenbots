import { icon } from '../icons.js';
import { esc, num } from '../utils.js';
import { pageHeader, statCard, badge, emptyState } from '../ui.js';
import { state, botNames, bots, subscribe } from '../store.js';
import { botOnline } from '../botStatus.js';
import { createWorldViewer } from '../viewer3d.js';
import { api } from '../api.js';

const STORE_KEY = 'chickenbots.world.view.v7';
const RADIUS_OPTIONS = [8, 12, 16, 20, 24, 28, 32];
const HEIGHT_OPTIONS = [16, 24, 32, 48, 64];
const VOXEL_MAX_RADIUS = 20;
const VOXEL_MAX_HEIGHT = 32;
const STALE_AFTER_MS = 20000;
const SSE_MIN_INTERVAL_MS = 1600;

function storedPrefs() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (_) { return {}; }
}

function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      selected: view.selected,
      radius: view.radius,
      height: view.height,
      mode: view.mode,
      follow: view.follow,
      overlayLabels: view.overlayLabels,
      overlayEntities: view.overlayEntities,
      overlayHealth: view.overlayHealth,
      overlayTasks: view.overlayTasks,
      overlayBorders: view.overlayBorders,
      overlayGrid: view.overlayGrid
    }));
  } catch (_) { /* storage can be disabled */ }
}

const initial = storedPrefs();
const view = {
  selected: initial.selected || null,
  radius: clampRadius(initial.radius, initial.mode),
  height: clampHeight(initial.height, initial.mode),
  mode: initial.mode === 'voxel' ? 'voxel' : 'surface',
  follow: initial.follow !== false,
  showEntities: true,
  overlayLabels: initial.overlayLabels !== false,
  overlayEntities: initial.overlayEntities !== false,
  overlayHealth: initial.overlayHealth !== false,
  overlayTasks: initial.overlayTasks === true,
  overlayBorders: initial.overlayBorders !== false,
  overlayGrid: initial.overlayGrid === true,
  viewer: null,
  viewerCanvas: null,
  data: null,
  error: null,
  loading: false,
  lastFetch: 0,
  lastPulseAt: 0,
  stats: null,
  root: null,
  timer: null,
  ageTimer: null,
  unsubscribe: null,
  generation: 0,
  controller: null,
  pendingFetch: false,
  notice: null,
  noticeTimer: null,
  inspected: null,
  mounted: false
};

function clampRadius(value, mode = 'surface') {
  const n = Math.floor(Number(value));
  const max = mode === 'voxel' ? VOXEL_MAX_RADIUS : 32;
  return Number.isFinite(n) ? Math.max(4, Math.min(max, n)) : 20;
}

function clampHeight(value, mode = 'surface') {
  const n = Math.floor(Number(value));
  const max = mode === 'voxel' ? VOXEL_MAX_HEIGHT : 64;
  return Number.isFinite(n) ? Math.max(8, Math.min(max, n)) : 32;
}

function rosterNames() {
  const names = botNames();
  const fromData = ((view.data && view.data.bots) || []).map((bot) => bot.name);
  const all = [...names];
  for (const name of fromData) if (name && !all.includes(name)) all.push(name);
  return all;
}

function defaultBot() {
  const online = bots().filter((bot) => botOnline(bot));
  const leader = state.snapshot && state.snapshot.overview && state.snapshot.overview.leader;
  if (leader && online.some((bot) => bot.name === leader)) return leader;
  return (online[0] && online[0].name) || rosterNames()[0] || null;
}

function ensureSelection() {
  const names = rosterNames();
  if (!names.length) return;
  if (!view.selected || !names.includes(view.selected)) view.selected = defaultBot() || names[0];
}

function timeLabel(time) {
  if (!time || !Number.isFinite(Number(time.timeOfDay))) return '—';
  const day = Number(time.day) || 1;
  const hours = (((Number(time.timeOfDay) / 1000) + 6) % 24 + 24) % 24;
  const hh = String(Math.floor(hours)).padStart(2, '0');
  const mm = String(Math.floor((hours % 1) * 60)).padStart(2, '0');
  return `day ${day} · ${hh}:${mm}`;
}

function timeAgo(ms) {
  if (!ms) return '—';
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 2) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

function recoveryFor(name) {
  const list = (state.snapshot && state.snapshot.recovery) || [];
  return list.find((entry) => entry.bot === name) || null;
}

function selectedBotPayload() {
  if (!view.data) return null;
  return (view.data.bots || []).find((bot) => bot.name === (view.selected || view.data.bot)) || null;
}

function inspectedPayload() {
  if (!view.inspected) return null;
  if (view.inspected.kind === 'block') return view.inspected.data || null;
  if (view.inspected.kind === 'bot') return (view.data && view.data.bots || []).find((bot) => bot.name === view.inspected.id) || null;
  return (view.data && view.data.entities || []).find((entity) => String(entity.id) === String(view.inspected.id)) || null;
}

/**
 * Honest freshness: a cached snapshot is never presented as a current live
 * observation, and a data frame whose source is a simulator is never LIVE.
 */
function freshness() {
  if (view.loading && !view.data) return { state: 'LOADING', tone: 'neutral', detail: 'Requesting a bounded world snapshot' };
  if (!view.data) {
    if (view.error) {
      const offline = ['BOT_OFFLINE', 'BOT_NOT_FOUND', 'BOT_NOT_READY', 'NO_POSITION', 'NO_BOT'].includes(view.error.code);
      return { state: offline ? 'OFFLINE' : 'UNKNOWN', tone: offline ? 'danger' : 'warning', detail: view.error.message };
    }
    return { state: 'UNKNOWN', tone: 'neutral', detail: 'No snapshot has been received yet' };
  }
  if (view.error) {
    const offline = ['BOT_OFFLINE', 'BOT_NOT_FOUND', 'BOT_NOT_READY', 'NO_POSITION', 'NO_BOT'].includes(view.error.code);
    return { state: offline ? 'OFFLINE' : 'STALE', tone: offline ? 'danger' : 'warning', detail: view.error.message };
  }
  const age = Date.now() - (view.lastFetch || 0);
  if (state.connection === 'reconnecting' || state.connection === 'connecting') {
    return { state: 'RECONNECTING', tone: 'warning', detail: 'The live state stream is reconnecting; the map may be behind' };
  }
  if (age > STALE_AFTER_MS) return { state: 'STALE', tone: 'warning', detail: `The newest snapshot is ${Math.round(age / 1000)}s old` };
  if (view.data.source === 'simulation') return { state: 'SIMULATION', tone: 'info', detail: 'Synthetic simulator data, explicitly labelled' };
  if (view.data.freshness && view.data.freshness.cached) {
    return { state: 'STALE', tone: 'warning', detail: 'Served from a short-lived cached observation, not a new scan' };
  }
  if (view.data.freshness && view.data.freshness.state === 'STALE') {
    return { state: 'STALE', tone: 'warning', detail: 'The terrain changed during the scan; this frame was not cached' };
  }
  return { state: 'LIVE', tone: 'success', detail: 'Fresh observation from the connected bot' };
}

function freshnessBadge(extraClass = '') {
  const fresh = freshness();
  const tone = fresh.tone === 'success' ? 'success' : fresh.tone === 'danger' ? 'danger' : fresh.tone === 'warning' ? 'warn' : fresh.tone === 'info' ? 'info' : 'neutral';
  return `<span class="world-fresh world-fresh--${tone}${extraClass ? ` ${extraClass}` : ''}" data-world-fresh title="${esc(fresh.detail)}"><span class="world-fresh-dot"></span>${esc(fresh.state)}</span>`;
}

function statusSummary() {
  const fresh = freshness();
  const source = (view.data && view.data.source) || (state.snapshot && state.snapshot.mode) || '—';
  const sourceLabel = source === 'simulation' ? 'simulator data' : source === 'live' ? 'real backend' : 'source unknown';
  return `
    <div class="world-status-main">
      ${freshnessBadge()}
      ${badge(sourceLabel, source === 'simulation' ? 'info' : 'outline', { mono: true })}
      <span class="tiny muted" data-world-age>${view.lastFetch ? `updated ${timeAgo(view.lastFetch)}` : 'no snapshot yet'}</span>
    </div>
    <div class="world-status-detail tiny muted" data-world-fresh-detail>${esc(fresh.detail)}</div>`;
}

function botStatusTone(bot) {
  if (!bot) return 'neutral';
  if (bot.status === 'OFFLINE') return 'danger';
  if (bot.status === 'DEAD') return 'danger';
  if (bot.status === 'JOINING') return 'warn';
  return 'success';
}

function rosterHtml() {
  const names = rosterNames();
  if (!names.length) return emptyState('No configured bots', 'The backend roster is empty.', 'users');
  const payloads = new Map(((view.data && view.data.bots) || []).map((bot) => [bot.name, bot]));
  const snapshot = new Map(bots().map((bot) => [bot.name, bot]));
  return `<div class="world-roster">${names.map((name) => {
    const live = payloads.get(name);
    const snap = snapshot.get(name);
    const online = live ? live.online : (snap ? botOnline(snap) : false);
    const status = live ? live.status : (online ? 'LIVE' : 'OFFLINE');
    const health = live && live.health !== null ? live.health : (snap && Number.isFinite(Number(snap.health)) ? Number(snap.health) : null);
    const food = live && live.food !== null ? live.food : (snap && Number.isFinite(Number(snap.food)) ? Number(snap.food) : null);
    const dimension = live ? live.dimension : (snap && snap.dimension) || '—';
    const color = live ? live.color : 0x8a97a8;
    const coords = live && live.position ? live.position.map((value) => Math.round(value)).join(', ') : 'not on this map';
    const task = live && live.task ? live.task.type : (snap && snap.task ? snap.task : null);
    return `<button class="world-bot${name === view.selected ? ' is-active' : ''}${online ? '' : ' is-offline'}" type="button" data-world-bot="${esc(name)}" aria-pressed="${name === view.selected}">
      <span class="world-bot-swatch" style="--bot-color:${'#' + Number(color).toString(16).padStart(6, '0')}"></span>
      <span class="world-bot-main">
        <span class="world-bot-name">${esc(name)} <span class="tiny muted">· ${esc(dimension)}</span></span>
        <span class="tiny muted">${esc(status)} · ${health === null ? 'health —' : `health ${num(health)}`}${food === null ? '' : ` · food ${num(food)}`}${live && live.movement ? ` · ${esc(live.movement)}` : ''}</span>
        <span class="world-bot-coords mono tiny">${esc(coords)}</span>
        ${task ? `<span class="world-bot-task tiny">${esc(typeof task === 'string' ? task : JSON.stringify(task))}</span>` : ''}
      </span>
      <span class="status-dot status-dot--${botStatusTone(live || { status: online ? 'LIVE' : 'OFFLINE' })}"></span>
    </button>`;
  }).join('')}</div>`;
}

function entitiesHtml() {
  if (!view.data) return emptyState('No snapshot yet', 'Entities appear after a real world observation arrives.', 'eye');
  const entities = view.data.entities || [];
  if (!entities.length) return emptyState('No entities observed', 'No mob or player was returned in the bounded radius. This is not proof the area is empty.', 'eye');
  return `<div class="world-entity-list">${entities.map((entity) => `
    <button class="world-entity${entity.hostile ? ' is-hostile' : ''}${view.inspected && String(view.inspected.id) === String(entity.id) ? ' is-active' : ''}" type="button" data-world-entity="${esc(String(entity.id))}">
      <span class="world-entity-dot" style="--entity-color:${'#' + Number(entity.color || 0x999999).toString(16).padStart(6, '0')}"></span>
      <span class="world-entity-main"><strong>${esc(entity.name)}</strong><span class="tiny muted">${esc(entity.category)} · ${esc(entity.dimension)} · ${num(entity.distance)}m</span></span>
      <span class="tiny mono muted">${(entity.position || []).map((value) => Math.round(value)).join(', ')}</span>
    </button>`).join('')}</div>`;
}

function inspectorHtml() {
  const payload = inspectedPayload();
  const bot = selectedBotPayload();
  const inspected = payload || (view.inspected && view.inspected.kind === 'entity' ? null : bot);
  if (!inspected) {
    return `<div class="world-inspector-empty tiny muted">Select a bot or an entity on the map. The inspector only shows values returned by the backend; it does not infer unseen blocks or mobs.</div>`;
  }
  const isBlock = inspected.kind === 'block';
  const isBot = !isBlock && !Object.prototype.hasOwnProperty.call(inspected, 'category');
  const task = inspected.task;
  const recovery = isBot ? recoveryFor(inspected.name) : null;
  const rows = isBlock
    ? [
      ['Block', inspected.name || 'unknown'],
      ['Dimension', (view.data && view.data.dimension) || '—'],
      ['World position', (inspected.position || []).join(', ')],
      ['Local position', (inspected.local || []).join(', ')],
      ...(inspected.faces ? [['Visible faces', num(inspected.faces)]] : []),
      ['Snapshot', view.data ? `revision ${String(view.data.revision || '—').slice(0, 10)} · ${view.data.mode}` : '—'],
      ['Source', 'loaded block from the current snapshot']
    ]
    : [
      ['Identity', isBot ? inspected.name : `${inspected.name} (${inspected.category})`],
      ['Dimension', inspected.dimension || '—'],
      ['Position', inspected.position ? inspected.position.map((value) => value.toFixed(1)).join(', ') : 'not in view'],
      ['Distance', inspected.distance !== undefined && inspected.distance !== null ? `${num(inspected.distance)} m` : '—'],
      ['Health', inspected.health === null || inspected.health === undefined ? '—' : num(inspected.health)],
      ...(isBot ? [['Food', inspected.food === null ? '—' : num(inspected.food)], ['Status', inspected.status], ['Movement', inspected.movement || '—'], ['Last telemetry', timeAgo(inspected.lastTelemetryAt)], ['Activity', inspected.activity || '—']] : [['Type', inspected.type || '—']]),
      ...(task && isBot ? [['Task', typeof task === 'string' ? task : `${task.type || task.id || 'assigned'}${task.label ? ` · ${task.label}` : ''}`]] : [])
    ];
  return `<div class="kv">${rows.map(([key, value]) => `<div class="kv-row"><span class="kv-key">${esc(key)}</span><span class="kv-value">${esc(String(value))}</span></div>`).join('')}</div>
    ${recovery && recovery.state !== 'ACTIVE' ? `<div class="callout callout--warn" style="margin-top:10px">${icon('alert')}<div><strong>Recovery ${esc(recovery.state)}.</strong> ${esc(recovery.reason || '')}</div></div>` : ''}
    ${!isBot && inspected.hostile ? `<div class="callout callout--danger" style="margin-top:10px">${icon('alert')}<div><strong>Hostile entity.</strong> Treat this as a threat indicator, not an automatic combat order.</div></div>` : ''}`;
}

function diagnosticsHtml() {
  if (!view.data) return `<div class="tiny muted">Diagnostics appear after the first successful snapshot.</div>`;
  const data = view.data;
  const scan = data.scan || {};
  const coverage = data.coverage || {};
  const chunkSources = {};
  for (const chunk of data.chunks || []) chunkSources[chunk.source || 'unknown'] = (chunkSources[chunk.source || 'unknown'] || 0) + 1;
  const warnings = data.warnings || [];
  return `
    <div class="world-diag-grid">
      <span>Source</span><strong>${esc(data.source)}</strong>
      <span>Mode</span><strong>${esc(data.mode)}</strong>
      <span>Bot</span><strong class="mono">${esc(data.bot)}</strong>
      <span>Dimension</span><strong>${esc(data.dimension)}</strong>
      <span>Y limits</span><strong>${num(data.dimensionBounds && data.dimensionBounds.minY)} … ${num(data.dimensionBounds && data.dimensionBounds.maxY)}</strong>
      <span>Centre</span><strong class="mono">${num(data.center.x)}, ${num(data.center.y)}, ${num(data.center.z)}</strong>
      <span>Observed</span><strong>${esc(data.generatedAt ? new Date(data.generatedAt).toLocaleTimeString() : '—')}</strong>
      <span>Age</span><strong>${view.lastFetch ? `${Math.round((Date.now() - view.lastFetch) / 1000)}s` : '—'}</strong>
      <span>Cache</span><strong>${data.freshness && data.freshness.cached ? `cached ${num(data.freshness.cacheAgeMs || 0)}ms` : 'fresh scan'}</strong>
      <span>Revision</span><strong class="mono" title="${esc(data.revision || '')}">${esc(String(data.revision || '—').slice(0, 10))}</strong>
      <span>World rev</span><strong class="mono">${num(data.worldRevision)}</strong>
      <span>Chunks</span><strong>${num(data.counts.loadedChunks)} loaded / ${num(data.counts.unloadedChunks)} unloaded</strong>
      <span>Columns</span><strong>${num(coverage.surfaceColumns)} surface / ${num(coverage.unknownColumns)} unknown / ${num(coverage.unloadedColumns)} unloaded</strong>
      <span>Scan</span><strong>${num(scan.blockLookups)} reads · ${num(scan.yields)} yields · ${num(scan.durationMs)}ms</strong>
      <span>Budget</span><strong>${scan.truncated ? 'truncated at safe budget' : 'within safe budget'} · ${num(scan.maxBlockLookups)} max</strong>
      <span>Chunk state</span><strong>${Object.entries(chunkSources).map(([source, count]) => `${esc(source)}: ${count}`).join(' · ') || '—'}</strong>
    </div>
    ${warnings.length ? `<div class="world-warnings">${warnings.map((warning) => `<div class="callout callout--warn">${icon('alert')}<div>${esc(warning)}</div></div>`).join('')}</div>` : `<div class="tiny muted" style="margin-top:8px">No coverage warnings. Unloaded chunks are never drawn as air.</div>`}
    <div class="world-chunk-list">${(data.chunks || []).slice(0, 16).map((chunk) => `<span class="world-chunk${chunk.loaded ? ' is-loaded' : ' is-unloaded'}" title="chunk ${chunk.x},${chunk.z} · ${esc(chunk.source)} · ${chunk.surface} surfaces">${chunk.x},${chunk.z}</span>`).join('')}</div>
    <div class="tiny muted" style="margin-top:8px">${(data.chunks || []).length > 16 ? `${(data.chunks || []).length - 16} more chunks in the snapshot.` : 'Chunk lifecycle is reported by the adapter; no surface is invented for an unloaded chunk.'}</div>`;
}

function header() {
  return pageHeader({
    eyebrow: 'General',
    title: 'Live World',
    description: 'A bounded, real observation of the selected bot’s dimension. Surface mode renders one exposed block per column; voxel mode renders exposed faces inside a safe window so caves and overhangs are visible. Unloaded chunks are reported, never drawn as air.',
    actions: `<button class="button" type="button" data-world-reset>${icon('compass')} Reset camera</button><button class="button" type="button" data-world-fullscreen>${icon('scan')} Fullscreen</button><button class="button button--primary" type="button" data-world-refresh>${icon('refresh')} Refresh now</button>`
  });
}

function stageHtml() {
  const data = view.data;
  return `
    <section class="card world-stage${data ? '' : ' is-empty'}" data-world-stage>
      <div class="world-stage-head">
        <div class="world-controls" role="group" aria-label="World observation controls">
          <label class="field-label" for="world-bot">Centre</label>
          <select class="select select--sm" id="world-bot" data-world-bot-select>
            ${rosterNames().map((name) => `<option value="${esc(name)}"${name === view.selected ? ' selected' : ''}>${esc(name)}</option>`).join('')}
          </select>
          <label class="field-label" for="world-mode">Mode</label>
          <select class="select select--sm" id="world-mode" data-world-mode>
            <option value="surface"${view.mode === 'surface' ? ' selected' : ''}>Surface</option>
            <option value="voxel"${view.mode === 'voxel' ? ' selected' : ''}>Voxel / caves</option>
          </select>
          <label class="field-label" for="world-radius">Radius</label>
          <select class="select select--sm" id="world-radius" data-world-radius>
            ${RADIUS_OPTIONS.filter((value) => view.mode !== 'voxel' || value <= VOXEL_MAX_RADIUS).map((value) => `<option value="${value}"${value === view.radius ? ' selected' : ''}>${value}m</option>`).join('')}
          </select>
          <label class="field-label" for="world-height">Height</label>
          <select class="select select--sm" id="world-height" data-world-height>
            ${HEIGHT_OPTIONS.filter((value) => view.mode !== 'voxel' || value <= VOXEL_MAX_HEIGHT).map((value) => `<option value="${value}"${value === view.height ? ' selected' : ''}>${value}</option>`).join('')}
          </select>
          <button class="button button--sm${view.follow ? ' button--primary' : ''}" type="button" data-world-follow aria-pressed="${view.follow}">${icon('target')} Follow</button>
        </div>
        <div class="world-controls">
          <button class="button button--sm" type="button" data-world-toggle="labels" aria-pressed="${view.overlayLabels}">${icon('eye')} Names</button>
          <button class="button button--sm" type="button" data-world-toggle="entities" aria-pressed="${view.overlayEntities}">${icon('users')} Mobs</button>
          <button class="button button--sm" type="button" data-world-toggle="health" aria-pressed="${view.overlayHealth}">${icon('heart')} Health</button>
          <button class="button button--sm" type="button" data-world-toggle="tasks" aria-pressed="${view.overlayTasks}">${icon('list')} Tasks</button>
          <button class="button button--sm" type="button" data-world-toggle="borders" aria-pressed="${view.overlayBorders}">${icon('grid')} Chunks</button>
          <button class="button button--sm" type="button" data-world-toggle="grid" aria-pressed="${view.overlayGrid}">${icon('layers')} Grid</button>
        </div>
      </div>
      <div class="world-canvas-wrap" data-world-canvas-wrap>
        <canvas class="world-canvas" id="world-canvas" tabindex="0" aria-label="Interactive 3D Minecraft world. Drag to orbit, shift-drag to pan, use the arrow keys to orbit, plus and minus to zoom, and R to reset."></canvas>
        <canvas class="world-overlay" id="world-overlay" aria-hidden="true"></canvas>
        <div class="world-hud">
          <div class="world-hud-title">${icon('cube')} <span data-world-hud-bot>${esc(view.selected || '—')}</span> <span class="badge badge--outline" data-world-hud-dim>${esc((view.data && view.data.dimension) || '—')}</span></div>
          <div class="world-hud-grid">
            <span>Centre</span><strong data-world-hud-center>—</strong>
            <span>Time</span><strong data-world-hud-time>—</strong>
            <span>Radius</span><strong data-world-hud-radius>${num(view.radius)}m</strong>
            <span>Entities</span><strong data-world-hud-entities>0</strong>
          </div>
        </div>
        <div class="world-compass" data-world-compass aria-hidden="true"><span>N</span><i></i></div>
        <div class="world-freshness" data-world-freshness>${freshnessBadge()}</div>
        <div class="world-loading" data-world-loading ${view.loading && !view.data ? '' : 'hidden'}>${icon('refresh')} Observing the loaded world…</div>
        <div class="world-error" data-world-error ${view.error ? '' : 'hidden'}>${view.error ? `<strong>World view unavailable.</strong> ${esc(view.error.message)}` : ''}</div>
        <div class="world-empty" data-world-empty ${!view.data && !view.error && !view.loading ? '' : 'hidden'}>
          ${emptyState('No world drawn yet', 'Choose an online bot and refresh. The map refuses to fabricate terrain if no loaded block data is available.', 'globe')}
        </div>
        <div class="world-notice" data-world-notice ${view.notice ? '' : 'hidden'}>${esc(view.notice || '')}</div>
        <div class="world-float-tools" role="toolbar" aria-label="Camera and view controls">
          <button class="button button--sm" type="button" data-world-fit title="Fit the observed terrain">${icon('scan')} Fit</button>
          <button class="button button--sm" type="button" data-world-centre title="Centre the selected bot (C)">${icon('target')} Centre</button>
          <button class="button button--sm" type="button" data-world-preset="top" title="Top-down view (T)">${icon('grid')} Top</button>
          <button class="button button--sm" type="button" data-world-preset="angled" title="Angled view (A)">${icon('compass')} Angled</button>
          <button class="button button--sm" type="button" data-world-preset="north" title="North-aligned view (N)">${icon('map')} North</button>
          <span class="world-zoom-group"><button class="button button--sm" type="button" data-world-zoom="in" title="Zoom in">+</button><button class="button button--sm" type="button" data-world-zoom="out" title="Zoom out">−</button></span>
        </div>
        <div class="world-help">Drag orbit · Shift-drag pan · Wheel pinch zoom · Click select · Arrows orbit · R reset · F fit</div>
      </div>
    </section>`;
}

function sideHtml() {
  const data = view.data;
  return `
    <aside class="world-side">
      <section class="card world-status-card">
        <div class="card-header"><div class="card-title">${icon('activity')} Observation</div>${freshnessBadge()}</div>
        <div class="card-body">
          ${statusSummary()}
          <div class="world-keyline tiny muted">Last update <span data-world-updated>${view.lastFetch ? timeAgo(view.lastFetch) : '—'}</span> · <span data-world-source>${esc((data && data.source) || '—')}</span></div>
          <div class="divider"></div>
          <div class="world-mini-grid">
            <div><span class="tiny muted">Dimension</span><strong data-world-dimension>${esc((data && data.dimension) || '—')}</strong></div>
            <div><span class="tiny muted">Revision</span><strong class="mono" data-world-revision>${esc(String((data && data.revision) || '—').slice(0, 10))}</strong></div>
            <div><span class="tiny muted">Loaded chunks</span><strong data-world-loaded-chunks>${num(data ? data.counts.loadedChunks : 0)}</strong></div>
            <div><span class="tiny muted">Unloaded chunks</span><strong data-world-unloaded-chunks>${num(data ? data.counts.unloadedChunks : 0)}</strong></div>
          </div>
          <div class="divider"></div>
          <div class="world-controls world-controls--stack">
            <button class="button button--sm" type="button" data-world-copy-center>${icon('copy')} Copy centre</button>
            <a class="button button--sm" href="#/commands">${icon('terminal')} Commands</a>
          </div>
          <div class="tiny muted" style="margin-top:8px">The terminal and this page use the same live bot objects and command registry. Camera controls are local view state; every terrain request goes to <span class="mono">/api/world</span>.</div>
        </div>
      </section>
      <section class="card">
        <div class="card-header"><div class="card-title">${icon('users')} Fleet</div><span class="tiny muted" data-world-fleet-count>${rosterNames().length} configured</span></div>
        <div class="card-body card-body--tight" data-world-roster>${rosterHtml()}</div>
      </section>
      <section class="card">
        <div class="card-header"><div class="card-title">${icon('eye')} Nearby entities</div><span class="tiny muted" data-world-entity-count>${data ? data.entities.length : 0}</span></div>
        <div class="card-body card-body--tight" data-world-entities>${entitiesHtml()}</div>
      </section>
      <section class="card">
        <div class="card-header"><div class="card-title">${icon('search')} Inspector</div><span class="tiny muted">read-only</span></div>
        <div class="card-body" data-world-inspect>${inspectorHtml()}</div>
      </section>
      <section class="card">
        <div class="card-header"><div class="card-title">${icon('scan')} Coverage & diagnostics</div><span class="badge badge--outline">${esc((data && data.mode) || '—')}</span></div>
        <div class="card-body" data-world-diagnostics>${diagnosticsHtml()}</div>
      </section>
      <section class="card">
        <div class="card-header"><div class="card-title">${icon('compass')} Controls</div><span class="tiny muted">keyboard · touch</span></div>
        <div class="card-body">
          <div class="world-keys">
            <span><kbd>drag</kbd> orbit</span><span><kbd>shift</kbd>+drag pan</span><span><kbd>wheel</kbd> zoom</span>
            <span><kbd>←↑↓→</kbd> orbit</span><span><kbd>shift</kbd>+<kbd>←↑↓→</kbd> pan</span><span><kbd>+</kbd>/<kbd>−</kbd> zoom</span>
            <span><kbd>R</kbd> reset</span><span><kbd>F</kbd> fit</span><span><kbd>T</kbd> top</span><span><kbd>A</kbd> angled</span><span><kbd>N</kbd> north</span><span><kbd>C</kbd> centre</span><span><kbd>G</kbd> grid</span>
          </div>
          <div class="tiny muted" style="margin-top:8px">On touch, drag to orbit, two-finger pinch to zoom, two-finger drag to pan. Offline bots are selectable so the backend can report the exact reason instead of silently substituting another bot.</div>
        </div>
      </section>
    </aside>`;
}

export const worldPage = {
  title: 'Live World',
  render() {
    ensureSelection();
    const data = view.data;
    const fresh = freshness();
    return `
      <div class="page page--world">
        ${header()}
        <div class="card world-statusbar" data-world-statusbar>${statusSummary()}</div>
        <div class="grid grid--stats">
          ${statCard({ label: 'Fleet online', value: `<span data-world-stat-value="online">${num(bots().filter((bot) => botOnline(bot)).length)}</span><small> / ${num(rosterNames().length)}</small>`, iconName: 'users', tone: bots().filter((bot) => botOnline(bot)).length === rosterNames().length ? 'success' : bots().filter((bot) => botOnline(bot)).length ? 'warning' : 'danger', context: 'Configured roster and spawn state' })}
          ${statCard({ label: 'Freshness', value: `<span data-world-stat-value="freshness">${esc(fresh.state)}</span>`, iconName: 'activity', tone: fresh.tone === 'success' ? 'success' : fresh.tone === 'danger' ? 'danger' : fresh.tone === 'warning' ? 'warning' : 'info', context: `<span data-world-stat-context>${esc(fresh.detail)}</span>` })}
          ${statCard({ label: view.mode === 'voxel' ? 'Exposed blocks' : 'Surface columns', value: `<span data-world-stat-value="terrain">${num(data ? (view.mode === 'voxel' ? data.counts.blocks : data.counts.columns) : 0)}</span>`, iconName: 'layers', tone: 'info', context: `<span data-world-stat-context>${data ? `${num(data.counts.loadedChunks)} loaded · ${num(data.counts.unloadedChunks)} unloaded chunks` : 'No observation yet'}</span>` })}
          ${statCard({ label: 'Render', value: `<span data-world-stat-value="fps">${view.stats ? num(view.stats.fps) : '—'}</span><small>${view.stats ? ' fps' : ''}</small>`, iconName: 'activity', tone: view.stats && view.stats.fps >= 30 ? 'success' : 'warning', context: `<span data-world-stat-context>${view.stats ? `${num(view.stats.triangles)} triangles · ${num(view.stats.drawCalls)} draws · ${esc(view.stats.mode)}` : 'Waiting for the first frames'}</span>` })}
        </div>
        <div class="world-layout">
          ${stageHtml()}
          ${sideHtml()}
        </div>
      </div>`;
  },
  mount(root) {
    if (view.viewer && view.viewerCanvas && !root.contains(view.viewerCanvas)) {
      try { view.viewer.dispose(); } catch (_) { /* already gone */ }
      view.viewer = null;
      view.viewerCanvas = null;
    }
    view.root = root;
    view.mounted = true;
    ensureSelection();
    const canvas = root.querySelector('#world-canvas');
    const overlay = root.querySelector('#world-overlay');
    if (canvas && (!view.viewer || view.viewerCanvas !== canvas)) {
      if (view.viewer) { try { view.viewer.dispose(); } catch (_) { /* ignore */ } }
      try {
        view.viewer = createWorldViewer({
          canvas,
          overlay,
          onSelect: (hit) => {
            if (hit.kind === 'bot') {
              selectBot(hit.name);
            } else if (hit.kind === 'entity') {
              view.inspected = { kind: 'entity', id: hit.id };
              const entity = inspectedPayload();
              if (entity && view.viewer) view.viewer.focusEntity(entity);
              updateDom();
            } else if (hit.kind === 'block') {
              view.inspected = { kind: 'block', data: hit };
              updateDom();
            }
          },
          onStats: (stats) => updateStats(stats),
          onNotice: (message) => showNotice(message),
          onFollowChange: (value) => {
            view.follow = Boolean(value);
            syncFollowButton();
            persist();
          }
        });
        view.viewerCanvas = canvas;
        view.viewer.setFollow(view.follow);
        view.viewer.setOverlay({
          labels: view.overlayLabels, entities: view.overlayEntities, health: view.overlayHealth,
          tasks: view.overlayTasks, chunkBorders: view.overlayBorders, grid: view.overlayGrid
        });
        if (view.data) view.viewer.setData(view.data);
      } catch (err) {
        view.error = { code: 'VIEWER_FAILED', message: err.message || 'the viewer could not initialise' };
      }
    }
    if (root.dataset.worldBound !== '1') {
      root.dataset.worldBound = '1';
      root.addEventListener('change', onRootChange);
      root.addEventListener('click', onRootClick);
      root.addEventListener('fullscreenchange', () => { /* the browser keeps the canvas sized through ResizeObserver */ });
    }
    bindStore();
    if (view.timer) clearInterval(view.timer);
    view.timer = setInterval(() => {
      if (!view.mounted || document.hidden) return;
      fetchWorld({ reason: 'timer' });
    }, 5000);
    if (view.ageTimer) clearInterval(view.ageTimer);
    view.ageTimer = setInterval(() => { if (!document.hidden) updateAgeOnly(); }, 1000);
    document.addEventListener('visibilitychange', onVisibility);
    updateDom();
    fetchWorld({ reason: 'mount', force: true });
  },
  update(root) {
    if (!view.mounted) return;
    if (root !== view.root) view.root = root;
    const canvas = root.querySelector('#world-canvas');
    if (canvas && view.viewerCanvas !== canvas) {
      if (view.viewer) { try { view.viewer.dispose(); } catch (_) { /* ignore */ } }
      view.viewer = null;
      view.viewerCanvas = null;
      worldPage.mount(root);
      return;
    }
    // The app's live morph removes attributes the new markup does not repeat
    // (including canvas width/height set by the renderer). Reassert the
    // backing-store size without touching the camera or the GL context.
    if (view.viewer && typeof view.viewer.resize === 'function') view.viewer.resize();
  },
  unmount() {
    view.mounted = false;
    view.generation += 1;
    if (view.controller) { try { view.controller.abort(); } catch (_) { /* ignore */ } view.controller = null; }
    if (view.timer) clearInterval(view.timer);
    view.timer = null;
    if (view.ageTimer) clearInterval(view.ageTimer);
    view.ageTimer = null;
    if (view.noticeTimer) clearTimeout(view.noticeTimer);
    view.noticeTimer = null;
    if (view.unsubscribe) view.unsubscribe();
    view.unsubscribe = null;
    document.removeEventListener('visibilitychange', onVisibility);
    if (view.viewer) { try { view.viewer.dispose(); } catch (_) { /* ignore */ } }
    view.viewer = null;
    view.viewerCanvas = null;
    view.root = null;
  }
};

function bindStore() {
  if (view.unsubscribe) return;
  view.unsubscribe = subscribe((kind) => {
    if (!view.mounted) return;
    if (kind === 'world') onWorldPulse();
    if (kind === 'connection') updateAgeOnly();
    if (kind === 'state') updateAgeOnly();
  });
}

function onWorldPulse() {
  if (!view.mounted || document.hidden) return;
  const pulse = state.worldEvent;
  view.lastPulseAt = Date.now();
  if (!pulse || !pulse.revision) return;
  if (Date.now() - view.lastFetch < SSE_MIN_INTERVAL_MS) return;
  if (!view.data) {
    fetchWorld({ reason: 'sse' });
    return;
  }
  const selectedPulse = (pulse.bots || []).find((bot) => bot.name === view.selected);
  const dimensionChanged = selectedPulse && selectedPulse.dimension && selectedPulse.dimension !== view.data.dimension;
  const worldChanged = selectedPulse && Number.isFinite(Number(selectedPulse.worldRevision))
    && Number(selectedPulse.worldRevision) !== Number(view.data.worldRevision);
  const sourceChanged = pulse.source && pulse.source !== view.data.source;
  // The pulse is a delta hint, not a full observation. Fleet movement alone
  // must not force a 300ms terrain rescan; the 5s fallback refreshes entity
  // and roster telemetry, while terrain changes fetch immediately.
  if (dimensionChanged || worldChanged || sourceChanged || Date.now() - view.lastFetch > 8000) {
    fetchWorld({ reason: 'sse' });
  }
}

function onVisibility() {
  if (!view.mounted) return;
  if (document.hidden) return;
  updateAgeOnly();
  if (Date.now() - view.lastFetch > 2500) fetchWorld({ reason: 'visible' });
}

async function fetchWorld({ force = false, reason = 'timer' } = {}) {
  if (!view.mounted) return;
  if (document.hidden && reason !== 'mount') return;
  if (view.controller) {
    if (!force) return;
    try { view.controller.abort(); } catch (_) { /* ignore */ }
  }
  if (!force && view.lastFetch && Date.now() - view.lastFetch < 1500) return;
  ensureSelection();
  if (!view.selected) {
    view.error = { code: 'NO_BOT', message: 'No configured bot is available to centre the world view.' };
    updateDom();
    return;
  }
  const generation = ++view.generation;
  const controller = new AbortController();
  view.controller = controller;
  view.loading = true;
  view.error = null;
  updateLoading();
  try {
    const payload = await api.world({
      bot: view.selected,
      radius: view.radius,
      height: view.height,
      mode: view.mode,
      signal: controller.signal
    });
    if (generation !== view.generation || !view.mounted) return;
    if (!payload || payload.ok !== true) {
      const code = payload && payload.code;
      throw Object.assign(new Error((payload && payload.error) || 'the world endpoint returned no data'), { code });
    }
    if (payload.bot !== view.selected) {
      throw Object.assign(new Error('the backend returned a different bot than requested'), { code: 'BOT_MISMATCH' });
    }
    const previousTerrain = view.data && view.data.terrainRevision;
    view.data = payload;
    view.lastFetch = Date.now();
    view.error = null;
    if (view.inspected && view.inspected.kind === 'block' && previousTerrain !== payload.terrainRevision) {
      // A picked block belongs to one terrain revision. Never keep showing the
      // old block after the chunk or world has changed beneath it.
      view.inspected = { kind: 'bot', id: view.selected };
    }
    if (view.viewer) {
      view.viewer.setData(payload);
      view.viewer.setSelected(view.selected);
      view.viewer.setFollow(view.follow);
    }
    if (!view.inspected) view.inspected = { kind: 'bot', id: view.selected };
    updateDom();
  } catch (err) {
    if (generation !== view.generation || !view.mounted) return;
    if (err.code === 'ABORTED') return;
    const code = err.code || (err.payload && err.payload.code) || 'WORLD_FAILED';
    view.error = { code, message: err.message || 'world request failed' };
    if (['BOT_NOT_FOUND', 'BOT_OFFLINE', 'BOT_NOT_READY', 'NO_POSITION', 'NO_BOT', 'BOT_MISMATCH'].includes(code)) {
      view.data = null;
      if (view.viewer) view.viewer.clear();
    }
    view.lastFetch = Date.now();
    updateDom();
  } finally {
    if (generation === view.generation) {
      view.loading = false;
      view.controller = null;
      updateLoading();
      updateDom();
    }
    if (view.pendingFetch) {
      view.pendingFetch = false;
      fetchWorld({ force: true, reason: 'queued' });
    }
  }
}

function syncFollowButton() {
  if (!view.root) return;
  const button = view.root.querySelector('[data-world-follow]');
  if (!button) return;
  button.classList.toggle('button--primary', view.follow);
  button.setAttribute('aria-pressed', String(view.follow));
}

function selectBot(name) {
  if (!name || name === view.selected) return;
  view.selected = name;
  view.inspected = { kind: 'bot', id: name };
  view.data = null;
  view.error = null;
  view.stats = null;
  if (view.controller) { try { view.controller.abort(); } catch (_) { /* ignore */ } view.controller = null; }
  if (view.viewer) view.viewer.clear();
  persist();
  const select = view.root && view.root.querySelector('[data-world-bot-select]');
  if (select) select.value = name;
  view.root && view.root.querySelectorAll('[data-world-bot]').forEach((button) => {
    button.classList.toggle('is-active', button.dataset.worldBot === name);
    button.setAttribute('aria-pressed', String(button.dataset.worldBot === name));
  });
  updateDom();
  fetchWorld({ force: true, reason: 'bot-change' });
}

function setObservationChange(patch) {
  Object.assign(view, patch);
  view.inspected = { kind: 'bot', id: view.selected };
  view.data = null;
  view.error = null;
  view.stats = null;
  if (view.controller) { try { view.controller.abort(); } catch (_) { /* ignore */ } view.controller = null; }
  if (view.viewer) view.viewer.clear();
  persist();
  updateDom();
  fetchWorld({ force: true, reason: 'parameter' });
}

function onRootChange(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.matches('[data-world-bot-select]')) selectBot(target.value);
  else if (target.matches('[data-world-radius]')) setObservationChange({ radius: clampRadius(target.value) });
  else if (target.matches('[data-world-height]')) setObservationChange({ height: clampHeight(target.value) });
  else if (target.matches('[data-world-mode]')) {
    const mode = target.value === 'voxel' ? 'voxel' : 'surface';
    setObservationChange({
      mode,
      radius: clampRadius(view.radius, mode),
      height: clampHeight(view.height, mode)
    });
  }
}

function onRootClick(event) {
  const target = event.target.closest('button, a');
  if (!target || !view.root || !view.root.contains(target)) return;
  if (target.matches('[data-world-bot]')) { selectBot(target.dataset.worldBot); return; }
  if (target.matches('[data-world-entity]')) {
    view.inspected = { kind: 'entity', id: target.dataset.worldEntity };
    const entity = inspectedPayload();
    if (entity && view.viewer) view.viewer.focusEntity(entity);
    updateDom();
    return;
  }
  if (target.matches('[data-world-refresh]')) { fetchWorld({ force: true, reason: 'manual' }); return; }
  if (target.matches('[data-world-follow]')) {
    view.follow = !view.follow;
    syncFollowButton();
    if (view.viewer) view.viewer.setFollow(view.follow);
    persist();
    return;
  }
  if (target.matches('[data-world-reset]')) { view.viewer && view.viewer.resetCamera(); return; }
  if (target.matches('[data-world-fit]')) { view.viewer && view.viewer.fitView(); return; }
  if (target.matches('[data-world-centre]')) {
    const moved = view.viewer && view.viewer.centreOnSelected(true);
    if (!moved) showNotice('The selected bot is not on this map.');
    return;
  }
  if (target.matches('[data-world-preset]')) { view.viewer && view.viewer.preset(target.dataset.worldPreset); return; }
  if (target.matches('[data-world-zoom]')) {
    if (view.viewer) view.viewer.zoomBy(target.dataset.worldZoom === 'in' ? 0.8 : 1.25);
    return;
  }
  if (target.matches('[data-world-toggle]')) {
    const key = target.dataset.worldToggle;
    const toggles = {
      labels: ['overlayLabels', 'labels'],
      entities: ['overlayEntities', 'entities'],
      health: ['overlayHealth', 'health'],
      tasks: ['overlayTasks', 'tasks'],
      borders: ['overlayBorders', 'chunkBorders'],
      grid: ['overlayGrid', 'grid']
    };
    const toggle = toggles[key];
    if (toggle) {
      const [stateKey, overlayKey] = toggle;
      view[stateKey] = !view[stateKey];
      target.setAttribute('aria-pressed', String(view[stateKey]));
      if (view.viewer) view.viewer.setOverlay({ [overlayKey]: view[stateKey] });
      persist();
    }
    return;
  }
  if (target.matches('[data-world-copy-center]')) {
    const centre = view.data && view.data.center;
    if (!centre) { showNotice('There is no observed centre to copy yet.'); return; }
    const text = `${centre.x} ${centre.y} ${centre.z}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showNotice(`Copied centre ${text}`)).catch(() => showNotice(text));
    } else showNotice(text);
    return;
  }
  if (target.matches('[data-world-fullscreen]')) {
    const stage = view.root.querySelector('[data-world-stage]');
    if (!stage) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => null);
    else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => showNotice('Fullscreen was refused by the browser.'));
  }
}


function setStatTone(selector, tone) {
  if (!view.root) return;
  const value = view.root.querySelector(selector);
  const card = value && value.closest('.stat-card');
  if (!card) return;
  const next = ['success', 'warning', 'danger', 'info', 'neutral'].includes(tone) ? tone : 'neutral';
  card.dataset.tone = next;
  const icon = card.querySelector('.stat-icon');
  if (icon) icon.className = `stat-icon${next === 'neutral' ? '' : ` stat-icon--${next}`}`;
}

function updateLoading() {
  if (!view.root) return;
  const loading = view.root.querySelector('[data-world-loading]');
  if (loading) loading.hidden = !(view.loading && !view.data);
  const empty = view.root.querySelector('[data-world-empty]');
  if (empty) empty.hidden = Boolean(view.data || view.error || (view.loading && !view.data));
}

function showNotice(message) {
  if (!view.root) return;
  view.notice = message;
  const el = view.root.querySelector('[data-world-notice]');
  if (el) {
    el.textContent = message;
    el.hidden = false;
  }
  if (view.noticeTimer) clearTimeout(view.noticeTimer);
  view.noticeTimer = setTimeout(() => {
    view.notice = null;
    const current = view.root && view.root.querySelector('[data-world-notice]');
    if (current) current.hidden = true;
  }, 5000);
}

function updateAgeOnly() {
  if (!view.root) return;
  const fresh = freshness();
  const el = view.root.querySelector('[data-world-freshness]');
  if (el) el.innerHTML = freshnessBadge();
  const status = view.root.querySelector('[data-world-statusbar]');
  if (status) status.innerHTML = statusSummary();
  const card = view.root.querySelector('[data-world-stat-value="freshness"]');
  if (card) card.textContent = fresh.state;
  const context = view.root.querySelectorAll('[data-world-stat-context]');
  if (context[1]) context[1].textContent = fresh.detail;
  const age = view.root.querySelector('[data-world-age]');
  if (age) age.textContent = view.lastFetch ? `updated ${timeAgo(view.lastFetch)}` : 'no snapshot yet';
  const diagAge = view.root.querySelector('[data-world-diagnostics] .world-diag-grid');
  if (diagAge && view.data) {
    // The age row is the 8th pair in diagnosticsHtml; updating it in place
    // avoids rebuilding the whole diagnostics card every second.
    const strongs = diagAge.querySelectorAll('strong');
    if (strongs[7]) strongs[7].textContent = `${Math.round((Date.now() - view.lastFetch) / 1000)}s`;
  }
}

function updateDom() {
  if (!view.root) return;
  const data = view.data;
  const fresh = freshness();
  const set = (selector, value) => {
    const el = view.root.querySelector(selector);
    if (el) el.textContent = value;
  };
  const html = (selector, value) => {
    const el = view.root.querySelector(selector);
    if (el) el.innerHTML = value;
  };
  const modeSelect = view.root.querySelector('[data-world-mode]');
  if (modeSelect) modeSelect.value = view.mode;
  const radiusSelect = view.root.querySelector('[data-world-radius]');
  if (radiusSelect) radiusSelect.value = String(view.radius);
  const heightSelect = view.root.querySelector('[data-world-height]');
  if (heightSelect) heightSelect.value = String(view.height);
  const botSelect = view.root.querySelector('[data-world-bot-select]');
  if (botSelect && view.selected) botSelect.value = view.selected;
  set('[data-world-hud-bot]', data ? data.bot : (view.selected || '—'));
  set('[data-world-hud-dim]', (data && data.dimension) || '—');
  set('[data-world-hud-center]', data ? `${data.center.x}, ${data.center.y}, ${data.center.z}` : '—');
  set('[data-world-hud-time]', data ? timeLabel(data.time) : '—');
  set('[data-world-hud-radius]', `${num(view.radius)}m`);
  set('[data-world-hud-entities]', String(data ? data.entities.length : 0));
  set('[data-world-dimension]', (data && data.dimension) || '—');
  set('[data-world-revision]', String((data && data.revision) || '—').slice(0, 10));
  set('[data-world-loaded-chunks]', String(data ? data.counts.loadedChunks : 0));
  set('[data-world-unloaded-chunks]', String(data ? data.counts.unloadedChunks : 0));
  set('[data-world-entity-count]', String(data ? data.entities.length : 0));
  set('[data-world-fleet-count]', `${rosterNames().length} configured`);
  set('[data-world-source]', (data && data.source) || '—');
  set('[data-world-updated]', view.lastFetch ? timeAgo(view.lastFetch) : '—');
  set('[data-world-stat-value="terrain"]', String(data ? (view.mode === 'voxel' ? data.counts.blocks : data.counts.columns) : 0));
  set('[data-world-stat-value="freshness"]', fresh.state);
  setStatTone('[data-world-stat-value="freshness"]', fresh.tone);
  const onlineCount = bots().filter((bot) => botOnline(bot)).length;
  set('[data-world-stat-value="online"]', String(onlineCount));
  setStatTone('[data-world-stat-value="online"]', onlineCount === rosterNames().length ? 'success' : onlineCount ? 'warning' : 'danger');
  const statContexts = view.root.querySelectorAll('[data-world-stat-context]');
  if (statContexts[0]) statContexts[0].textContent = `${bots().filter((bot) => botOnline(bot)).length} of ${rosterNames().length} configured bots spawn-ready`;
  if (statContexts[1]) statContexts[1].textContent = fresh.detail;
  if (statContexts[2]) statContexts[2].textContent = data ? `${num(data.counts.loadedChunks)} loaded · ${num(data.counts.unloadedChunks)} unloaded chunks` : 'No observation yet';
  html('[data-world-freshness]', freshnessBadge());
  html('[data-world-statusbar]', statusSummary());
  html('[data-world-roster]', rosterHtml());
  html('[data-world-entities]', entitiesHtml());
  html('[data-world-inspect]', inspectorHtml());
  html('[data-world-diagnostics]', diagnosticsHtml());
  const error = view.root.querySelector('[data-world-error]');
  if (error) {
    error.hidden = !view.error;
    if (view.error) error.innerHTML = `<strong>World view unavailable.</strong> ${esc(view.error.message)}${view.error.code ? ` <span class="mono tiny">[${esc(view.error.code)}]</span>` : ''}`;
  }
  const empty = view.root.querySelector('[data-world-empty]');
  if (empty) empty.hidden = Boolean(data || view.error || (view.loading && !data));
  const stage = view.root.querySelector('[data-world-stage]');
  if (stage) {
    stage.classList.toggle('is-empty', !data);
    stage.classList.toggle('is-stale', fresh.state === 'STALE' || fresh.state === 'RECONNECTING');
    stage.classList.toggle('is-simulation', fresh.state === 'SIMULATION');
  }
  updateLoading();
}

function updateStats(stats) {
  view.stats = stats;
  if (!view.root) return;
  const set = (selector, value) => {
    const el = view.root.querySelector(selector);
    if (el) el.textContent = value;
  };
  set('[data-world-stat-value="fps"]', String(stats.fps));
  setStatTone('[data-world-stat-value="fps"]', stats.fps >= 30 ? 'success' : 'warning');
  const compass = view.root.querySelector('[data-world-compass]');
  if (compass && stats.camera && Number.isFinite(Number(stats.camera.yaw))) {
    const degrees = 90 - (Number(stats.camera.yaw) * 180) / Math.PI;
    compass.style.setProperty('--world-compass-rotation', `${degrees.toFixed(1)}deg`);
  }
  const context = view.root.querySelectorAll('[data-world-stat-context]');
  if (context[3]) context[3].textContent = `${num(stats.triangles)} triangles · ${num(stats.drawCalls)} draws · ${stats.mode}`;
}
