import { state } from '../store.js';
import { icon } from '../icons.js';
import { esc, num, sum } from '../utils.js';
import { badge, emptyState, pageHeader, statCard } from '../ui.js';
import { botNames } from './shared.js';

function rows() {
  return (state.snapshot && state.snapshot.trading) || [];
}

/** One dashboard button that issues a command line through the shell. */
function runButton(value, label, iconName, { danger = false, primary = false } = {}) {
  const classes = ['button', 'button--sm'];
  if (primary) classes.push('button--primary');
  if (danger) classes.push('button--danger-ghost');
  return `<button class="${classes.join(' ')}" type="button" data-command="${esc(value)}"${danger ? ' data-danger="true" data-confirm-title="Stop auto trading" data-confirm-message="Disarm the auto trading loop for this bot? A pass already in flight stops at its next checkpoint."' : ''}>${icon(iconName)}${esc(label)}</button>`;
}

function stateTone(row) {
  if (!row.enabled) return ['DISARMED', 'neutral'];
  if (row.running) return [String(row.state || 'running').toUpperCase(), 'info'];
  if (row.lastCycle && row.lastCycle.ok === false) return ['WAITING', 'warn'];
  return [String(row.state || 'ready').toUpperCase(), 'ok'];
}

function waitText(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '—';
  if (value < 1000) return '<1s';
  return `${Math.round(value / 1000)}s`;
}

/**
 * Auto Trading.
 *
 * One bot loop: ask the server for string (`/strings`), sell it to the nearest
 * villager that buys string for emeralds, bank the emeralds in the nearest
 * chest, wait 65 seconds, repeat. Every number on this page comes from the live
 * controller: a pass only counts trades and emeralds that the inventory and the
 * chest actually showed.
 */
export const autoTradingPage = {
  title: 'Auto Trading',
  render() {
    const list = rows();
    const names = botNames();
    const armed = list.filter((row) => row.enabled).length;
    const strings = sum(list, (row) => row.strings || 0);
    const emeralds = sum(list, (row) => row.emeralds || 0);
    const earned = sum(list, (row) => (row.stats && row.stats.emeraldsEarned) || 0);
    const banked = sum(list, (row) => (row.stats && row.stats.emeraldsDeposited) || 0);
    const trades = sum(list, (row) => (row.stats && row.stats.trades) || 0);
    // Count down from the pass timestamp, so a cached status that is a few
    // seconds old still shows the right number.
    const until = (row) => (row.enabled && row.nextRunAt ? Math.max(0, row.nextRunAt - Date.now()) : null);
    const nextRun = list
      .map(until)
      .filter((value) => value !== null)
      .sort((a, b) => a - b)[0];
    const sample = list[0] || null;
    const villagerRadius = sum(list, (row) => row.villagerRadius || 0) ? Math.max(...list.map((row) => row.villagerRadius || 0)) : 32;
    const chestRadius = sum(list, (row) => row.chestRadius || 0) ? Math.max(...list.map((row) => row.chestRadius || 0)) : 16;
    const command = (sample && sample.command) || '/strings';
    // A transient failure (recovery running, a stall that paused movement)
    // retries on a short backoff; the page says so instead of just counting down
    // the 65 s interval.
    const retryCode = sample && sample.lastCycle && sample.lastCycle.retry ? sample.lastCycle.code : null;
    const interval = Math.round(((sample && sample.intervalMs) || 65000) / 1000);
    return `
      <div class="page">
        ${pageHeader({
          eyebrow: 'Automation', title: 'Auto Trading',
          description: `One loop, one bot: type ${esc(command)} for string, sell it to the nearest fisherman villager within ${num(villagerRadius)} blocks for emeralds, bank them in the nearest chest within ${num(chestRadius)} blocks, then wait ${interval} seconds and start again. A pass only counts what the inventory and the chest actually confirm, and it looks before it types.`,
          actions: `<button class="button button--primary" type="button" data-command="trade on">${icon('play')} Arm all</button><button class="button" type="button" data-command="trade run">${icon('refresh')} Run one pass</button><button class="button button--danger-ghost" type="button" data-command="trade off" data-danger="true" data-confirm-title="Disarm auto trading" data-confirm-message="Stop the auto trading loop on every bot?">${icon('stop')} Disarm all</button>`
        })}
        <div class="grid grid--stats">
          ${statCard({ label: 'Armed bots', value: `${num(armed)}<small> / ${names.length}</small>`, iconName: 'boxes', tone: armed ? 'success' : 'neutral', context: armed ? 'Loop runs until disarmed' : 'Disarmed — nothing trades' })}
          ${statCard({ label: 'String held', value: num(strings), iconName: 'package', tone: strings ? 'accent' : 'neutral', context: `Bought with ${esc(command)}` })}
          ${statCard({ label: 'Emeralds held', value: num(emeralds), iconName: 'database', tone: emeralds ? 'warning' : 'success', context: emeralds ? 'Waiting for a chest' : 'Nothing pending' })}
          ${statCard({ label: 'Trades', value: num(trades), iconName: 'refresh', tone: trades ? 'info' : 'neutral', context: 'Verified villager trades' })}
          ${statCard({ label: 'Earned / banked', value: `${num(earned)}<small> / ${num(banked)}</small>`, iconName: 'award', tone: banked ? 'success' : 'neutral', context: 'Emeralds earned · deposited in a chest' })}
          ${statCard({ label: 'Next pass', value: armed ? waitText(nextRun) : '—', iconName: 'clock', tone: armed ? (retryCode ? 'warning' : 'info') : 'neutral', context: retryCode ? `Retrying after ${esc(retryCode)}` : `Fixed ${interval}s wait between passes` })}
        </div>
        <section class="card">
          <div class="card-header"><div class="card-title">${icon('boxes')} The loop</div><span class="tiny muted">${interval}s per pass</span></div>
          <div class="card-body">
            <ol class="tiny muted" style="margin:0;padding-left:18px;display:grid;gap:6px">
              <li>The bot looks first: no villager within ${num(villagerRadius)} blocks means it does not type the command at all, and the row says what it saw instead.</li>
              <li>Type <span class="mono">${esc(command)}</span> and wait for the ${esc((sample && sample.stringItem) || 'string')} to reach the inventory.</li>
              <li>Walk to the nearest villager whose trades buy ${esc((sample && sample.stringItem) || 'string')} for ${esc((sample && sample.currencyItem) || 'emerald')}.</li>
              <li>Trade, then verify the ${esc((sample && sample.currencyItem) || 'emerald')} count rose before counting it.</li>
              <li>Deposit the ${esc((sample && sample.currencyItem) || 'emerald')} in the nearest chest within ${num(chestRadius)} blocks.</li>
              <li>Wait ${interval} seconds, then start again. A failed pass also waits ${interval} seconds and reports why.</li>
            </ol>
          </div>
        </section>
        <section class="card">
          <div class="card-header"><div class="card-title">${icon('refresh')} Per-bot status</div><span class="tiny muted">${list.length} bot${list.length === 1 ? '' : 's'}</span></div>
          <div class="table-wrap"><table class="table">
            <thead><tr><th>Bot</th><th>State</th><th>Villagers seen</th><th>String</th><th>Emeralds</th><th>Last pass</th><th>Trades</th><th>Banked</th><th>Next pass</th><th>Actions</th></tr></thead>
            <tbody>${list.length ? list.map((row) => {
              const [label, tone] = stateTone(row);
              const last = row.lastCycle || null;
              const lastLabel = last
                ? `${last.ok ? 'ok' : 'failed'}${last.code ? ` · ${last.code}` : ''}`
                : '—';
              return `<tr>
                <td><a class="link" href="#/bots/${encodeURIComponent(row.bot)}">${esc(row.bot)}</a></td>
                <td>${badge(label, tone)}</td>
                <td class="tiny" title="${row.scan ? `scanned ${num(row.scan.radius)} blocks` : 'no scan yet'}">${row.scan ? `${num(row.scan.villagers)} / ${num(row.scan.entities)}` : '—'}${row.scan && row.scan.nearest ? `<div class="tiny muted">nearest ${num(row.scan.nearest.distance)} blocks</div>` : ''}</td>
                <td class="mono">${num(row.strings)}</td>
                <td class="mono">${num(row.emeralds)}</td>
                <td class="tiny">${esc(lastLabel)}${last && last.error ? `<div class="tiny muted">${esc(last.error)}</div>` : ''}${!last && row.lastError ? `<div class="tiny muted">${esc(row.lastError)}</div>` : ''}</td>
                <td class="mono">${num(last && last.trades)}</td>
                <td class="mono">${num(last && last.emeraldsDeposited)}</td>
                <td class="mono">${row.enabled ? waitText(until(row)) : '—'}</td>
                <td><div class="row gap-1">
                  ${runButton(`trade on ${row.bot}`, 'Arm', 'play')}
                  ${runButton(`trade scan ${row.bot}`, 'Scan', 'search')}
                  ${runButton(`trade run ${row.bot}`, 'Pass', 'refresh')}
                  ${runButton(`trade off ${row.bot}`, 'Stop', 'stop', { danger: true })}
                </div></td>
              </tr>`;
            }).join('') : `<tr><td colspan="9">${emptyState('No trading status', 'The auto trading controller has not reported yet. Arm it with “trade on”.', 'boxes')}</td></tr>`}</tbody>
          </table></div>
        </section>
      </div>`;
  }
};

export default autoTradingPage;
