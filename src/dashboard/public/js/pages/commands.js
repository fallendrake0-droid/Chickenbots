import { state, refreshManifest } from '../store.js';
import { icon } from '../icons.js';
import { esc, humanize, num, timeAgo } from '../utils.js';
import { badge, pageHeader, statCard, emptyState, toast, setButtonLoading } from '../ui.js';
import { commandFormHtml, mountCommandForm } from '../commandForm.js';
import { groupByCategory } from '../commandSchema.js';

/**
 * Command Centre.
 *
 * This page is the proof that the website is generated, not hand-written: the
 * categories, counts, search index, documentation and every run interface come
 * from `/api/commands/manifest`. Adding a command to the backend registry adds
 * it here (and to the palette and page docks) with no frontend edit.
 */

function manifest() {
  return state.manifest || null;
}

function syncBadge() {
  const sync = state.manifestSync || {};
  if (sync.state === 'error') return badge(`manifest error · ${sync.error || 'unavailable'}`, 'danger');
  if (sync.state === 'pending') return badge('manifest pending', 'neutral');
  if (sync.state === 'unchanged') return badge('manifest up to date', 'ok');
  return badge('manifest synced', 'ok');
}

function commandRow(command, { internal = false } = {}) {
  const availability = command.availability || {};
  const args = (command.arguments || command.argumentSchema || []).map((arg) => `${arg.name}${arg.required ? '' : '?'}`).join(' ');
  return `<tr data-command-row="${esc(command.name)}" data-category="${esc(command.category)}" data-visibility="${esc(command.uiVisibility || 'public')}" data-search="${esc([command.name, ...(command.aliases || []), command.summary, command.category, command.usage].join(' ').toLowerCase())}">
    <td>
      <div class="row gap-2" style="align-items:center">
        <span class="command-row-icon">${icon(command.uiIcon || 'terminal')}</span>
        <div>
          <div class="mono">${esc(command.name)}${(command.aliases || []).length ? ` <span class="tiny muted">(${esc((command.aliases || []).join(', '))})</span>` : ''}</div>
          <div class="tiny muted">${esc(command.summary || '')}</div>
        </div>
      </div>
    </td>
    <td>${badge(humanize(command.uiGroup || command.category), 'neutral')}</td>
    <td class="tiny mono">${esc(command.usage)}</td>
    <td>${availability.available ? badge('available', 'ok', { dot: true }) : badge(`${availability.code || 'unavailable'}`, 'warning', { dot: true })}</td>
    <td class="chips">
      ${command.dangerous ? badge('dangerous', 'danger') : ''}
      ${command.readOnly ? badge('read-only', 'info') : badge('mutates', 'neutral')}
      ${command.supportsFleet ? badge('fleet', 'accent') : ''}
      ${command.cancellable ? badge('long-running', 'info') : ''}
      ${command.requiresConfirmation ? badge('confirm', 'warn') : ''}
      ${internal ? badge('internal', 'neutral') : ''}
    </td>
    <td class="tiny">${esc(args || '—')}${command.options && command.options.length ? ` <span class="mono">${esc(command.options.map((option) => option.flag).join(' '))}</span>` : ''}</td>
    <td>
      <div class="row gap-2">
        <button class="button button--sm button--primary" type="button" data-command-open="${esc(command.name)}">${icon('play')} Open interface</button>
        <details class="command-doc"><summary class="tiny muted">Docs</summary>
          <div class="command-doc-body tiny">
            <div><strong>Usage</strong> <span class="mono">${esc(command.usage)}</span></div>
            <div><strong>Page</strong> ${esc(command.page || '—')} · <strong>scope</strong> ${esc(command.scope)} · <strong>output</strong> ${esc(command.outputType)}</div>
            <div><strong>Requirements</strong> ${esc(command.requirements && command.requirements.readyBot ? 'ready bot' : 'none')}${command.requirements && command.requirements.world ? ' · loaded world' : ''}${command.requirements && command.requirements.playerTarget ? ' · player target' : ''}</div>
            ${(command.examples || []).length ? `<div><strong>Examples</strong> ${command.examples.map((example) => `<code class="mono">${esc(example)}</code>`).join(' ')}</div>` : ''}
            ${(command.subcommands || []).length ? `<div><strong>Subcommands</strong> ${esc(command.subcommands.map((entry) => (typeof entry === 'string' ? entry : entry.name)).join(', '))}</div>` : ''}
            ${(command.capabilities || []).length ? `<div><strong>Capabilities</strong> ${esc(command.capabilities.join(', '))}</div>` : ''}
            ${(command.errorCodes || []).length ? `<div><strong>Error codes</strong> <span class="mono">${esc(command.errorCodes.join(', '))}</span></div>` : ''}
            <div class="mono tiny muted">version ${esc(String(command.version))} · schema ${esc(String((manifest() || {}).schemaVersion))} · ${esc(command.uiVisibility)}</div>
          </div>
        </details>
      </div>
    </td>
  </tr>`;
}

function tableFor(commands, options = {}) {
  if (!commands.length) return emptyState('No commands', 'No command matches this filter.', 'terminal');
  return `<div class="table-wrap"><table class="table command-table">
    <thead><tr><th>Command</th><th>Group</th><th>Usage</th><th>Available</th><th>Flags</th><th>Arguments</th><th>Interface</th></tr></thead>
    <tbody>${commands.map((command) => commandRow(command, options)).join('')}</tbody>
  </table></div>`;
}

export const commandsCentrePage = {
  title: 'Command Centre',
  render() {
    const data = manifest();
    const commands = data ? data.commands : (Array.isArray(state.commands) ? state.commands : []);
    const publicCommands = commands.filter((command) => (command.uiVisibility || 'public') !== 'internal');
    const internal = commands.filter((command) => command.uiVisibility === 'internal');
    const groups = groupByCategory(publicCommands, data ? data.categories : []);
    const available = commands.filter((command) => command.availability && command.availability.available).length;
    const build = (data && data.build) || {};
    const sync = state.manifestSync || {};
    const totals = (data && data.totals) || {};
    const first = publicCommands.find((command) => command.availability && command.availability.available) || publicCommands[0];
    return `<div class="page command-centre">
      ${pageHeader({
    eyebrow: 'System',
    title: 'Command Centre',
    description: 'Every command the backend can execute, generated from the registry manifest. Search, filter, read the authored schema and run the exact interface the CLI would use. Availability is live: an offline bot disables a control, it never removes it.',
    actions: `<button class="button" type="button" data-manifest-refresh>${icon('refresh')} Re-check manifest</button><a class="button button--primary" href="#/logs">${icon('terminal')} Terminal</a>`
  })}
      <div class="grid grid--stats">
        ${statCard({ label: 'Commands', value: num(totals.commands || commands.length), iconName: 'terminal', tone: 'info', context: `${num(totals.publicCommands || publicCommands.length)} public · ${num(totals.internalCommands || internal.length)} internal` })}
        ${statCard({ label: 'Available now', value: `${num(available)}<small> / ${num(commands.length)}</small>`, iconName: 'check-circle', tone: available === commands.length ? 'success' : available ? 'warning' : 'danger', context: 'Backend-enforced availability' })}
        ${statCard({ label: 'Categories', value: num(groups.length), iconName: 'layers', tone: 'neutral', context: 'Generated groups' })}
        ${statCard({ label: 'Manifest revision', value: `<span class="mono" style="font-size:14px">${esc((data && (data.version || data.revision)) || 'pending')}</span>`, iconName: 'git-branch', tone: sync.state === 'error' ? 'danger' : 'success', context: sync.state === 'error' ? sync.error : `synced ${sync.at ? timeAgo(sync.at) : '—'}` })}
      </div>

      <section class="card">
        <div class="card-header"><div class="card-title">${icon('info')} Build &amp; manifest identity</div><div class="chips">${syncBadge()}</div></div>
        <div class="card-body">
          <div class="kv-grid">
            <div class="kv"><span class="kv-label">Schema version</span><span class="kv-value mono">${esc(String((data && data.schemaVersion) || '—'))}</span></div>
            <div class="kv"><span class="kv-label">Registry revision</span><span class="kv-value mono tiny">${esc((data && data.revision) || '—')}</span></div>
            <div class="kv"><span class="kv-label">Backend build</span><span class="kv-value mono tiny">${esc(build.buildId || (state.build && state.build.buildId) || '—')}</span></div>
            <div class="kv"><span class="kv-label">Frontend hash</span><span class="kv-value mono tiny">${esc(build.frontendHash || (state.build && state.build.frontendHash) || '—')}</span></div>
            <div class="kv"><span class="kv-label">Frontend loaded</span><span class="kv-value mono tiny">${esc((typeof document !== 'undefined' && document.querySelector('meta[name="chickenbots-frontend"]')?.getAttribute('content')) || '—')}</span></div>
            <div class="kv"><span class="kv-label">Manifest capabilities</span><span class="kv-value tiny">${esc(Object.keys((data && data.capabilities) || {}).filter((key) => data.capabilities[key]).join(', ') || '—')}</span></div>
          </div>
          <div class="callout callout--info" style="margin-top:10px">${icon('shield')}<div>Every control on this page is generated from this manifest. The browser never invents a command, argument or default; execution goes through <span class="mono">POST /api/command</span> with the manifest revision, so a stale tab is refused instead of running old grammar.</div></div>
        </div>
      </section>

      <section class="card">
        <div class="card-header"><div class="card-title">${icon('search')} Find a command</div><span class="tiny muted">search · aliases · categories · docs · palette</span></div>
        <div class="card-body">
          <div class="toolbar command-toolbar">
            <input class="input" type="search" placeholder="Search commands, aliases, usage…" aria-label="Search commands" data-command-search autocomplete="off">
            <select class="select" data-command-filter aria-label="Filter by category">
              <option value="">All categories</option>
              ${groups.map((group) => `<option value="${esc(group.id)}">${esc(group.label)} (${group.commands.length})</option>`).join('')}
            </select>
            <label class="checkbox tiny"><input type="checkbox" data-command-internal> Include internal commands</label>
            <span class="tiny muted" data-command-count>${commands.length} commands</span>
          </div>
          ${groups.map((group) => `<div class="command-group" data-command-group="${esc(group.id)}">
            <div class="command-group-head"><span>${icon(group.icon)} ${esc(group.label)}</span><span class="tiny muted">${group.commands.length}</span></div>
            ${tableFor(group.commands)}
          </div>`).join('')}
          <div class="command-group" data-command-group="internal" data-internal-group hidden>
            <div class="command-group-head"><span>${icon('lock')} Internal commands</span><span class="tiny muted">${internal.length}</span></div>
            ${tableFor(internal, { internal: true })}
          </div>
        </div>
      </section>

      ${first ? `<section class="card" data-command-featured>
        <div class="card-header"><div class="card-title">${icon('zap')} Quick interface</div><span class="tiny muted">generated from <span class="mono">${esc(first.name)}</span> schema</span></div>
        <div class="card-body">${commandFormHtml(first, { compact: false })}</div>
      </section>` : ''}
    </div>`;
  },
  mount(root) {
    const refresh = root.querySelector('[data-manifest-refresh]');
    if (refresh) {
      refresh.addEventListener('click', async () => {
        setButtonLoading(refresh, true);
        try {
          await refreshManifest({ force: true });
          toast({ type: 'success', title: 'Manifest checked', message: 'The command surface is up to date.' });
        } catch (err) {
          toast({ type: 'error', title: 'Manifest unavailable', message: err.message });
        } finally {
          setButtonLoading(refresh, false);
        }
      });
    }
    const featured = root.querySelector('[data-command-featured] [data-command-form]');
    if (featured) {
      const command = (state.manifest && state.manifest.commands || []).find((entry) => entry.name === featured.dataset.commandForm);
      if (command) mountCommandForm(featured, command);
    }
    const search = root.querySelector('[data-command-search]');
    const filter = root.querySelector('[data-command-filter]');
    const internalToggle = root.querySelector('[data-command-internal]');
    const count = root.querySelector('[data-command-count]');
    const internalGroup = root.querySelector('[data-internal-group]');
    const apply = () => {
      const query = String((search && search.value) || '').trim().toLowerCase();
      const category = filter ? filter.value : '';
      const includeInternal = Boolean(internalToggle && internalToggle.checked);
      if (internalGroup) internalGroup.hidden = !includeInternal;
      let visible = 0;
      for (const row of root.querySelectorAll('[data-command-row]')) {
        const matchesQuery = !query || row.dataset.search.includes(query);
        const matchesCategory = !category || row.dataset.category === category;
        const matchesInternal = includeInternal || row.dataset.visibility !== 'internal';
        const show = matchesQuery && matchesCategory && matchesInternal;
        row.hidden = !show;
        if (show) visible += 1;
      }
      for (const group of root.querySelectorAll('[data-command-group]')) {
        if (group === internalGroup) continue;
        const any = [...group.querySelectorAll('[data-command-row]')].some((row) => !row.hidden);
        group.hidden = !any;
      }
      if (count) count.textContent = `${visible} command${visible === 1 ? '' : 's'}`;
    };
    if (search) search.addEventListener('input', apply);
    if (filter) filter.addEventListener('change', apply);
    if (internalToggle) internalToggle.addEventListener('change', apply);
    // `[data-command-open]` is handled once, globally, by app.js. Opening
    // resolves the command by name at click time, so a rebuilt manifest can
    // never leave a button pointing at a removed command.
    apply();
  }
};

export default commandsCentrePage;
