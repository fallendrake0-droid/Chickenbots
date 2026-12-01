import { state, runCommand, payloadOf, refreshState } from '../store.js';
import { icon } from '../icons.js';
import { esc, num, timeAgo, formatTime } from '../utils.js';
import { badge, kvRows, emptyState, pageHeader, statCard, toast, setButtonLoading } from '../ui.js';
import { bots, botNames } from './shared.js';
import { commandFormHtml, mountCommandForm, findManifestCommand } from '../commandForm.js';

let routePreview = null;

function navigationData() {
  return (state.snapshot && state.snapshot.navigation) || {};
}

function perBotNavigation() {
  return bots().map((bot) => ({ bot, navigation: (bot && bot.navigation) || null }));
}

function positionText(position) {
  if (!position) return '—';
  return `${Math.round(position.x)}, ${Math.round(position.y)}, ${Math.round(position.z)}`;
}

function telemetryOf(navigation) {
  return (navigation && navigation.telemetry) || {};
}

function targetText(navigation) {
  const active = telemetryOf(navigation).active;
  if (!active) return '—';
  const target = active.target || active.goal;
  return target ? positionText(target) : '—';
}

function recentEvents(rows) {
  return rows.flatMap(({ bot, navigation }) => {
    const events = telemetryOf(navigation).events || [];
    return events.map((event) => ({ ...event, bot: bot.name }));
  }).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 14);
}

function routeMapHtml(payload) {
  const path = Array.isArray(payload.path) ? payload.path : [];
  const from = payload.from;
  const goal = payload.goal || payload.target;
  const points = [];
  if (from) points.push({ x: from.x, z: from.z, kind: 'from' });
  for (let i = 0; i < path.length; i += Math.max(1, Math.ceil(path.length / 120))) points.push({ x: path[i].x, z: path[i].z, kind: 'path' });
  if (goal) points.push({ x: goal.x, z: goal.z, kind: 'goal' });
  if (points.length < 2) return '';
  const xs = points.map((point) => Number(point.x));
  const zs = points.map((point) => Number(point.z));
  const minX = Math.min(...xs); const maxX = Math.max(...xs);
  const minZ = Math.min(...zs); const maxZ = Math.max(...zs);
  const span = Math.max(1, maxX - minX, maxZ - minZ);
  const xy = (point) => [10 + ((point.x - minX) / span) * 240, 10 + ((point.z - minZ) / span) * 140];
  const line = points.map((point) => xy(point).map((n) => n.toFixed(1)).join(',')).join(' ');
  const start = xy(points[0]); const end = xy(points[points.length - 1]);
  return `<svg class="route-preview-map" viewBox="0 0 260 160" role="img" aria-label="Top-down preview of the planned route">
    <rect x="0" y="0" width="260" height="160" rx="8" fill="rgba(15,23,42,0.35)"></rect>
    <polyline points="${line}" fill="none" stroke="#38bdf8" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></polyline>
    <circle cx="${start[0].toFixed(1)}" cy="${start[1].toFixed(1)}" r="4" fill="#fbbf24"></circle>
    <circle cx="${end[0].toFixed(1)}" cy="${end[1].toFixed(1)}" r="4" fill="#4ade80"></circle>
  </svg><div class="tiny muted" style="margin-top:4px">Top-down X/Z preview · amber start, green goal · ${num(payload.steps || path.length || 0)} waypoints</div>`;
}

function routeResultHtml(payload, request) {
  if (!payload) return `<div class="callout callout--warn">${icon('alert')}<div>The command returned no route result.</div></div>`;
  if (payload.ok === false) {
    const closest = payload.closest
      ? `<div class="tiny muted" style="margin-top:6px">Closest reachable stance: <span class="mono">${esc(positionText(payload.closest))}</span>${payload.closestDistance === null || payload.closestDistance === undefined ? '' : ` (${num(Math.round(payload.closestDistance * 10) / 10)} blocks short)`}.</div>`
      : '';
    return `<div class="callout callout--danger">${icon('x-circle')}<div><strong>No route.</strong> ${esc(payload.error || payload.reason || payload.code || 'The planner rejected the destination.')}${closest}</div></div>`;
  }
  const path = Array.isArray(payload.path) ? payload.path : [];
  const points = path.slice(0, 24).map((point) => `${point.x},${point.y},${point.z}`);
  const terrain = payload.terrain || {};
  const terrainRows = [
    ['Walk / diagonal', `${num(terrain.walk || 0)} / ${num(terrain.diagonal || 0)}`],
    ['Step up / jump / drop', `${num(terrain.stepUp || 0)} / ${num(terrain.jump || 0)} / ${num(terrain.drop || 0)}`],
    ['Water / climb', `${num(terrain.waterSteps || 0)} / ${num(terrain.climb || 0)}`],
    ['Doors / narrow', `${num(terrain.doors || 0)} / ${num(terrain.narrowSteps || 0)}`],
    ['Max drop / vertical', `${num(terrain.maxDrop || 0)} / ${terrain.vertical === undefined ? '—' : num(terrain.vertical)}`]
  ];
  const failureNote = payload.closest
    ? `<div class="tiny muted" style="margin-top:8px">Closest reachable stance: <span class="mono">${esc(positionText(payload.closest))}</span> (${payload.closestDistance === null || payload.closestDistance === undefined ? '—' : num(Math.round(payload.closestDistance * 10) / 10)} blocks from the goal).</div>`
    : '';
  // Planning is sliced so the five client tick loops keep running. Show the
  // measured slice health instead of only the total planning time.
  const planning = payload.planning || null;
  const planningNote = planning
    ? `<div class="tiny muted" style="margin-top:8px">Planning: ${num(planning.slices || 0)} slice(s) of ${num(planning.sliceMs || 0)} ms · slowest ${planning.maxSliceMs === null || planning.maxSliceMs === undefined ? '—' : `${num(planning.maxSliceMs)} ms`} · loop latency ${planning.yieldLatencyMaxMs === null || planning.yieldLatencyMaxMs === undefined ? '—' : `${num(planning.yieldLatencyMaxMs)} ms`} · budget ${num(planning.budgetMs || 0)} ms</div>`
    : '';
  return `
    <div class="callout callout--info">${icon('check-circle')}<div><strong>Route found.</strong> ${num(payload.steps || path.length || 0)} steps · cost ${payload.distance === null || payload.distance === undefined ? '—' : num(Math.round(payload.distance * 10) / 10)} · ${num(payload.expanded)} nodes expanded in ${num(payload.ms)} ms. Mode ${esc(payload.mode || 'BALANCED')}. Preview only; the bot has not moved.</div></div>
    <div class="chips" style="margin-top:10px">
      ${badge(payload.reachable ? 'reachable' : 'unreachable', payload.reachable ? 'ok' : 'danger')}
      ${badge(payload.mode || 'BALANCED', 'info')}
      ${badge(`goal ${positionText(payload.goal)}`, 'neutral', { mono: true })}
      ${badge(`from ${positionText(payload.from)}`, 'neutral', { mono: true })}
      ${planning ? badge(`planning ${num(planning.slices || 0)}x · max ${planning.maxSliceMs === null || planning.maxSliceMs === undefined ? '—' : `${num(planning.maxSliceMs)}ms`}`, 'neutral') : ''}
    </div>
    <div style="margin-top:10px">${kvRows(terrainRows)}</div>
    ${planningNote}
    ${failureNote}
    ${routeMapHtml(payload)}
    ${points.length ? `<div class="path-waypoints" aria-label="Route waypoints">${points.map((point, index) => `<span class="path-waypoint"><span class="tiny muted">${index + 1}</span><span class="mono">${esc(point)}</span></span>`).join('')}</div>` : '<div class="tiny muted" style="margin-top:10px">No waypoints: the bot is already at the resolved stance.</div>'}
    <div class="toolbar" style="margin-top:12px">
      <button class="button button--primary button--sm" type="button" data-route-go data-bot="${esc(request.bot)}" data-x="${esc(request.x)}" data-y="${esc(request.y)}" data-z="${esc(request.z)}">${icon('navigation')} Walk this route</button>
      <span class="tiny muted">Operator goto is owned by the movement arbiter; a task path cannot override it.</span>
    </div>`;
}

/**
 * Structured execution for controls whose target is a live row (a table button
 * rather than a form). The registry still validates, serialises and executes;
 * the UI only selects the command and its already-typed arguments.
 */
function runCommandBoth(payload) {
  return runCommand(payload, { confirm: true });
}

export const navigationPage = {
  title: 'Navigation & Pathfinding',
  render() {
    const data = navigationData();
    const policy = data.policy || {};
    const totals = data.totals || {};
    const fleet = { active: [], conflicts: 0, relocations: 0, ...(data.fleet || {}) };
    const rows = perBotNavigation();
    const events = recentEvents(rows);
    const moving = rows.filter(({ navigation }) => navigation && navigation.active);
    const pathCommand = findManifestCommand('path');
    const gotoCommand = findManifestCommand('goto');
    return `
      <div class="page">
        ${pageHeader({
          eyebrow: 'Fleet', title: 'Navigation & Pathfinding',
          description: 'The single movement owner every autonomous task and operator command goes through. Preview a real route, inspect per-bot telemetry and see the exact policy the live pathfinder is using.',
          actions: `<button class="button" type="button" data-refresh-state>${icon('refresh')} Refresh</button><a class="button button--primary" href="#/world">${icon('map')} Live World</a>`
        })}
        <div class="grid grid--stats">
          ${statCard({ label: 'Moving now', value: `${num(totals.moving || 0)}<small> / ${rows.length}</small>`, iconName: 'navigation', tone: (totals.moving || 0) ? 'accent' : 'neutral', context: moving.length ? moving.map(({ bot }) => bot.name).join(', ') : 'No active path' })}
          ${statCard({ label: 'Attempts', value: num(totals.attempts || 0), iconName: 'route', tone: 'info', context: `${num(totals.success || 0)} arrived · ${num(totals.failed || 0)} failed` })}
          ${statCard({ label: 'Success rate', value: totals.successRate === null || totals.successRate === undefined ? '—' : `${totals.successRate}%`, iconName: 'check-circle', tone: totals.successRate === null || totals.successRate === undefined ? 'neutral' : totals.successRate >= 90 ? 'success' : totals.successRate >= 70 ? 'warning' : 'danger', context: 'Arrivals / attempted moves' })}
          ${statCard({ label: 'Stuck / no path', value: `${num(totals.stuck || 0)}<small> / ${num(totals.noPath || 0)}</small>`, iconName: 'alert', tone: (totals.stuck || totals.noPath) ? 'warning' : 'success', context: `${num(totals.arrivalUnverified || 0)} arrival checks failed` })}
          ${statCard({ label: 'Plan p95', value: totals.p95Ms === null || totals.p95Ms === undefined ? '—' : `${num(Math.round(totals.p95Ms))}<small> ms</small>`, iconName: 'clock', tone: 'neutral', context: 'Observed movement duration p95' })}
          ${statCard({ label: 'Recovery', value: num(totals.recoveries || 0), iconName: 'shield', tone: (totals.recoveries || 0) ? 'warning' : 'success', context: `${num(totals.recoveryFailures || 0)} remembered failure cell(s)` })}
        </div>

        <div class="grid grid--main-side">
          <div class="stack gap-4">
            <section class="card">
              <div class="card-header"><div class="card-title">${icon('route')} Preview route <span class="mono tiny muted">path</span></div><span class="badge badge--outline">preview only · no movement</span></div>
              <div class="card-body">
                ${pathCommand
    ? commandFormHtml(pathCommand, { compact: true })
    : '<div class="callout callout--warn">The command manifest has not loaded yet. The preview interface is generated from <span class="mono">path</span> and will appear when it arrives.</div>'}
                <div data-route-result style="margin-top:12px">${routePreview ? routeResultHtml(routePreview.payload, routePreview.request) : emptyState('No route preview yet', 'Plan a route to see the real backend path, terrain cost and planning health. This never moves a bot.', 'route')}</div>
              </div>
            </section>

            <section class="card">
              <div class="card-header"><div class="card-title">${icon('navigation')} Execute movement <span class="mono tiny muted">goto</span></div>${gotoCommand && gotoCommand.availability && !gotoCommand.availability.available ? badge(`unavailable · ${gotoCommand.availability.code}`, 'warning') : badge('moves the selected bot', 'accent')}</div>
              <div class="card-body">
                ${gotoCommand
    ? commandFormHtml(gotoCommand, { compact: true })
    : '<div class="callout callout--warn">The execute interface appears when the command manifest loads.</div>'}
                <div class="tiny muted" style="margin-top:8px">Execution is a separate backend command with its own arrival evidence. A successful preview is not movement: this panel reports what the movement handler actually returned, including <span class="mono">moved</span>, <span class="mono">distanceAfter</span> and failure codes.</div>
              </div>
            </section>

            <section class="card">
              <div class="card-header"><div class="card-title">${icon('sliders')} Movement controls</div><span class="tiny muted">generated interfaces</span></div>
              <div class="card-body">
                <div class="toolbar">
                  <button class="button button--sm" type="button" data-command-open="bot">${icon('map-pin')} Inspect / come / follow / stop a bot</button>
                  <button class="button button--sm" type="button" data-command-open="follow">${icon('user-plus')} Follow a player</button>
                  <button class="button button--sm" type="button" data-command-open="return">${icon('home')} Return home</button>
                  <button class="button button--sm" type="button" data-command-open="team">${icon('users')} Regroup / formation</button>
                  <button class="button button--sm button--ghost" type="button" data-command-open="path">${icon('route')} Inspect navigation status</button>
                </div>
                <div class="tiny muted" style="margin-top:8px">These buttons open the same schema-driven interface used by the palette and the Command Centre. No button carries a hard-coded command line.</div>
              </div>
            </section>

          </div>

          <aside class="stack gap-4">
            <section class="card">
              <div class="card-header"><div class="card-title">${icon('shield')} Movement policy</div></div>
              <div class="card-body">${kvRows([
                ['Route mode', policy.routeMode || 'BALANCED'],
                ['Dimension', policy.dimension ? `${policy.dimension.name} · Y ${policy.dimension.minY}..${policy.dimension.maxY} · max drop ${policy.dimension.maxDrop}` : '—'],
                ['World loading', `${num(totals.worldStages || 0)} frontier stage(s)`],
                ['Server corrections', `${num(totals.serverCorrections || 0)} re-anchored, retried`],
                ['Modes used', Object.keys(totals.modes || {}).length ? Object.entries(totals.modes).map(([mode, count]) => `${mode} ${num(count)}`).join(' · ') : '—'],
                ['Strict destinations', policy.strictDestinations ? 'on' : 'off'],
                ['Max safe drop', `${policy.maxDrop ?? '—'} blocks`],
                ['Water', policy.allowWater ? 'allowed' : 'refused'],
                ['Task attempts', num(policy.taskAttempts)],
                ['Operator attempts', num(policy.operatorAttempts)],
                ['Stuck window', policy.stuckWindowMs ? `${num(policy.stuckWindowMs)} ms` : '—'],
                ['Adaptive search', policy.adaptiveSearchRadius ? `on · ${num(policy.baseSearchRadius)} base / ${num(policy.searchRadiusMax)} cap` : 'off'],
                ['Think / tick budget', `${num(policy.thinkTimeoutMs)} / ${num(policy.tickTimeoutMs)} ms`],
                ['Sprint', policy.sprint ? 'on' : 'off'],
                ['Parkour jumps', policy.allowParkour ? 'on · landing verified' : 'off'],
                ['Doors', policy.openDoors ? 'openable • closed doors still solid' : 'closed doors solid'],
                ['Dig / scaffold', `${policy.allowDig ? 'dig' : 'no dig'} / ${policy.allowScaffold ? 'scaffold' : 'no scaffold'}`]
              ])}</div>
            </section>

            <section class="card">
              <div class="card-header"><div class="card-title">${icon('map-pin')} Stance claims</div>${badge(`${fleet.active.length}`, fleet.active.length ? 'accent' : 'neutral')}</div>
              <div class="card-body">
                ${fleet.active.length ? `<div class="stack gap-2">${fleet.active.map((claim) => `<div class="list-item"><span class="list-icon">${icon('map-pin')}</span><div class="list-main"><div class="list-title">${esc(claim.owner)} <span class="mono tiny">${esc(positionText(claim.position))}</span></div><div class="list-sub">${esc(claim.kind || 'task')} · expires ${claim.expiresAt ? esc(formatTime(claim.expiresAt)) : '—'}</div></div></div>`).join('')}</div>` : '<div class="muted small">No bot currently holds a stance claim.</div>'}
                ${kvRows([
                  ['Conflicts relocated', num(fleet.relocations)],
                  ['Conflicts observed', num(fleet.conflicts)],
                  ['Active corridors', num((fleet.corridors || []).length)],
                  ['Claim radius', fleet.radius === undefined ? '—' : `${fleet.radius} blocks`]
                ])}
              </div>
            </section>

            <section class="card">
              <div class="card-header"><div class="card-title">${icon('shield')} Recovery ladder</div><span class="tiny muted">${num(totals.recoveries || 0)} total</span></div>
              <div class="card-body">
                ${(() => {
                  const items = rows
                    .filter(({ navigation }) => navigation && navigation.recovery && navigation.recovery.last)
                    .map(({ bot, navigation }) => {
                      const last = navigation.recovery.last;
                      return `<div class="list-item"><span class="list-icon">${icon('shield')}</span><div class="list-main"><div class="list-title">${esc(bot.name)} <span class="tiny muted">${esc(last.strategy || 'retry')}</span></div><div class="list-sub">${esc(last.reason || 'movement retry')}${last.attempt === undefined ? '' : ` · attempt ${num(last.attempt)}`}${(navigation.recovery.failures || []).length ? ` · ${num(navigation.recovery.failures.length)} remembered cell(s)` : ''}</div></div></div>`;
                    });
                  return items.length ? `<div class="stack gap-2">${items.join('')}</div>` : '<div class="muted small">No recovery has been needed since this runtime started.</div>';
                })()}
              </div>
            </section>

          </aside>
        </div>

            <section class="card">
          <div class="card-header"><div class="card-title">${icon('users')} Fleet paths</div><span class="tiny muted">${rows.length} reported</span></div>
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Bot</th><th>Position</th><th>Movement</th><th>Mode</th><th>Target</th><th>Attempts</th><th>Success</th><th>Stuck / no path</th><th>Last failure</th><th>Actions</th></tr></thead>
            <tbody>
              ${rows.length ? rows.map(({ bot, navigation }) => {
            const telemetry = telemetryOf(navigation);
            const nav = navigation || {};
            const stateBadge = nav.active
              ? badge(`moving · ${nav.owner || nav.priority || 'path'}`, 'accent', { dot: true })
              : badge(navigation && navigation.error ? 'status error' : 'idle', navigation && navigation.error ? 'danger' : 'neutral', { dot: true });
            return `<tr>
              <td><a class="link" href="#/bots/${encodeURIComponent(bot.name)}/navigation">${esc(bot.name)}</a></td>
              <td class="mono tiny">${esc(positionText(bot.position))}</td>
              <td>${stateBadge}</td>
              <td class="tiny">${esc(nav.mode || 'BALANCED')}</td>
              <td class="mono tiny">${esc(targetText(navigation))}</td>
              <td class="mono">${num(telemetry.attempts || 0)}</td>
              <td class="mono">${telemetry.successRate === null || telemetry.successRate === undefined ? '—' : `${telemetry.successRate}%`}</td>
              <td class="mono">${num(telemetry.stuck || 0)} / ${num(telemetry.noPath || 0)}</td>
              <td class="tiny truncate" style="max-width:220px" title="${esc(telemetry.lastError || '')}">${esc(telemetry.lastError || '—')}</td>
              <td><div class="row gap-2">
                <button class="button button--sm" type="button" data-nav-return="${esc(bot.name)}">${icon('home')} Home</button>
                <button class="button button--sm button--ghost" type="button" data-nav-stop="${esc(bot.name)}">${icon('stop')} Stop</button>
              </div></td>
            </tr>`;
              }).join('') : `<tr><td colspan="10">${emptyState('No navigation state', 'The runtime has not reported a navigation manager yet.', 'navigation')}</td></tr>`}
            </tbody>
          </table></div>
            </section>

        <section class="card">
          <div class="card-header"><div class="card-title">${icon('activity')} Recent movement events</div><span class="tiny muted">local observations</span></div>
          <div class="activity-list">
            ${events.length ? events.map((event) => `<div class="activity-item">
              <span class="activity-icon">${icon(event.kind === 'stuck' ? 'alert' : event.kind === 'arrived' ? 'check-circle' : event.kind === 'cancelled' ? 'stop' : 'route')}</span>
              <div class="activity-main">
            <div>${esc(event.kind)}${event.owner ? ` · ${esc(event.owner)}` : ''}${event.code ? ` · ${esc(event.code)}` : ''}</div>
            <div class="mono">${esc(event.bot)} · ${event.at ? esc(timeAgo(event.at)) : ''}${event.error ? ` · ${esc(event.error)}` : ''}</div>
              </div>
            </div>`).join('') : '<div class="muted small" style="padding:8px">No movement events yet. Events appear after a bot plans or follows a path.</div>'}
          </div>
            </section>

        <section class="card">
          <div class="card-header"><div class="card-title">${icon('info')} How it works</div></div>
          <div class="card-body tiny muted">
            Every autonomous task calls the same manager: destination validation, weighted route modes, fleet stance and corridor claims, one motion owner per bot, bounded attempts, goal-progress stuck detection, a five-step recovery ladder, arrival evidence and telemetry. Closed doors and unloaded chunks are obstacles; a fall is validated through every intermediate cell. Mining and woodcutting dig their own access; routine travel never digs or scaffolds. Safety, operator and emergency moves outrank task movement.
          </div>
        </section>
      </div>`;
  },
  mount(root) {
    const refresh = root.querySelector('[data-refresh-state]');
    if (refresh) refresh.addEventListener('click', () => refreshState().catch(() => {}));
    const pathCommand = findManifestCommand('path');
    const gotoCommand = findManifestCommand('goto');
    const previewForm = root.querySelector('[data-command-form="path"]');
    if (previewForm && pathCommand) {
      mountCommandForm(previewForm, pathCommand, {
        onResult: (entry) => {
          const payload = payloadOf(entry);
          const fields = previewForm.querySelectorAll('[data-field]');
          const values = {};
          for (const input of fields) values[input.dataset.field] = input.value;
          const request = {
            bot: values.bot || botNames()[0] || null,
            x: values.x, y: values.y, z: values.z,
            mode: values.mode || null, tolerance: values.tolerance === '' ? null : values.tolerance
          };
          routePreview = { payload, request };
          const host = root.querySelector('[data-route-result]');
          if (host) host.innerHTML = routeResultHtml(payload, request);
        }
      });
    }
    const executeForm = root.querySelector('[data-command-form="goto"]');
    if (executeForm && gotoCommand) {
      mountCommandForm(executeForm, gotoCommand, {
        onResult: (entry) => {
          const payload = payloadOf(entry);
          if (!payload) return;
          if (payload.ok === false) {
            toast({
              type: 'error',
              title: 'Movement not confirmed',
              message: `${payload.code ? `${payload.code}: ` : ''}${payload.error || 'The movement handler did not report an arrival.'}`
            });
            return;
          }
          // Never turn "the handler resolved" into "the bot walked". Only the
          // measured post-move position and distance are reported.
          const after = payload.distanceAfter;
          const at = payload.position ? positionText(payload.position) : 'the reported destination';
          toast({
            type: 'success',
            title: 'Movement reported',
            message: `${payload.bot || 'The bot'} reported ${at}${after === null || after === undefined ? '' : ` (${num(after)} blocks from the requested stance)`}.`
          });
        }
      });
    }
    // The result panel is replaced with innerHTML after planning, so its
    // buttons cannot own listeners attached during mount. Delegate from the
    // page root; this also survives the live-morph renderer.
    root.addEventListener('click', async (event) => {
      const go = event.target.closest('[data-route-go]');
      if (go) {
        setButtonLoading(go, true);
        try {
          // Structured execution through the registry; never a hand-built line.
          const entry = await runCommandBoth({ name: 'goto', args: [go.dataset.bot, go.dataset.x, go.dataset.y, go.dataset.z] });
          const payload = payloadOf(entry);
          if (payload && payload.ok === false) {
            toast({
              type: 'error',
              title: 'Navigation failed',
              message: `${payload.code ? `${payload.code}: ` : ''}${payload.error || `${go.dataset.bot} did not arrive.`}`
            });
          } else {
            const after = payload && payload.distanceAfter;
            const at = payload && payload.position ? positionText(payload.position) : 'the destination';
            toast({
              type: 'success',
              title: 'Arrived',
              message: `${go.dataset.bot} is at ${at}${after === null || after === undefined ? '' : ` (${num(after)} blocks from the requested stance)`}.`
            });
          }
        } catch (err) {
          toast({ type: 'error', title: 'Navigation failed', message: err.message });
        } finally {
          setButtonLoading(go, false);
        }
        return;
      }
      const stop = event.target.closest('[data-nav-stop]');
      if (stop) {
        setButtonLoading(stop, true);
        try {
          const entry = await runCommandBoth({ name: 'bot', args: [stop.dataset.navStop, 'stop'] });
          const payload = payloadOf(entry);
          toast({
            type: payload && payload.ok === false ? 'error' : 'success',
            title: payload && payload.moving ? 'Stop reported, still moving' : 'Stop reported',
            message: payload && payload.moving ? `${stop.dataset.navStop} still reports an active path.` : `${stop.dataset.navStop} reports no active path.`
          });
        } catch (err) {
          toast({ type: 'error', title: 'Stop failed', message: err.message });
        } finally {
          setButtonLoading(stop, false);
        }
        return;
      }
      const home = event.target.closest('[data-nav-return]');
      if (home) {
        setButtonLoading(home, true);
        try {
          const entry = await runCommandBoth({ name: 'return', args: ['home', home.dataset.navReturn] });
          const payload = payloadOf(entry);
          toast({
            type: payload && payload.ok === false ? 'error' : 'success',
            title: payload && payload.ok === false ? 'Return failed' : 'Return reported',
            message: payload && payload.ok === false
              ? `${payload.error || 'The bot did not return home.'}`
              : `${home.dataset.navReturn} reported home movement.`
          });
        } catch (err) {
          toast({ type: 'error', title: 'Return failed', message: err.message });
        } finally {
          setButtonLoading(home, false);
        }
      }
    });
  }
};
