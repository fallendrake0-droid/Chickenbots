'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = path.join(__dirname, '..', 'src', 'dashboard', 'public', 'js', 'pages', 'trading.js');

/**
 * Render a browser page module in Node.
 *
 * The dashboard pages are ESM whose relative imports only resolve in a browser.
 * Dropping the import lines and defining the same helper names as local stubs
 * keeps the page's own logic under test, which is where a real bug lived: the
 * page declared a local `const command` (the configured command string) that
 * shadowed the module-level `command()` button helper, so `render()` threw
 * "command is not a function" and the shell showed its error card instead of the
 * Auto Trading section.
 */
async function renderTradingPage(snapshot) {
  const source = fs.readFileSync(PAGE, 'utf8').replace(/^\s*import\s.*;\s*$/gm, '');
  const prelude = `
const state = { snapshot: ${JSON.stringify(snapshot)} };
const esc = (value) => String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const num = (value, fallback = '—') => (value === undefined || value === null || value === '' || Number.isNaN(Number(value)) ? fallback : String(value));
const sum = (items, pick) => (items || []).reduce((total, item) => total + (Number(pick(item)) || 0), 0);
const icon = (name) => '<svg data-icon="' + name + '"></svg>';
const badge = (label, tone) => '<span class="badge badge--' + tone + '">' + label + '</span>';
const pageHeader = (o) => '<header>' + o.title + '</header>';
const statCard = (o) => '<div class="stat"><b>' + o.label + '</b>' + o.value + (o.context ? '<small>' + o.context + '</small>' : '') + '</div>';
const emptyState = (title, text) => '<div class="empty">' + title + ' ' + text + '</div>';
const botNames = () => ['Bobthechicken'];
`;
  const url = `data:text/javascript;base64,${Buffer.from(prelude + source).toString('base64')}`;
  const mod = await import(url);
  return { page: mod.autoTradingPage, html: mod.autoTradingPage.render() };
}

function row(overrides = {}) {
  return {
    bot: 'Bobthechicken',
    enabled: false,
    state: 'disabled',
    running: false,
    intervalMs: 65000,
    command: '/strings',
    stringItem: 'string',
    currencyItem: 'emerald',
    strings: 0,
    emeralds: 0,
    villagerRadius: 32,
    chestRadius: 16,
    searchRadius: 64,
    scan: null,
    nextRunAt: null,
    waitMs: 0,
    lastCycle: null,
    lastError: null,
    lastCode: null,
    stats: { cycles: 0, completed: 0, failed: 0, stringsRequested: 0, stringsReceived: 0, trades: 0, emeraldsEarned: 0, emeraldsDeposited: 0 },
    ...overrides
  };
}

test('the Auto Trading page renders while the controller has not reported yet', async () => {
  const { page, html } = await renderTradingPage({ trading: [] });
  assert.equal(page.title, 'Auto Trading');
  assert.match(html, /Auto Trading/);
  assert.match(html, /No trading status/);
  assert.match(html, /\/strings/, 'the loop description names the real command');
  assert.match(html, /65 seconds|65s/, 'the 65 second wait is stated');
  assert.match(html, /Disarmed — nothing trades/);
  assert.match(html, /Villagers seen/, 'the page shows what the bot can see');
});

test('a disarmed bot renders its per-bot controls and the loop steps', async () => {
  const { html } = await renderTradingPage({ trading: [row()] });
  assert.match(html, /DISARMED/);
  assert.match(html, /data-command="trade on Bobthechicken"/);
  assert.match(html, /data-command="trade run Bobthechicken"/);
  assert.match(html, /data-command="trade scan Bobthechicken"/);
  assert.match(html, /data-command="trade off Bobthechicken"/);
  assert.match(html, /Bobthechicken/);
  // The five documented loop steps, in order.
  const steps = ['looks first', 'Type', 'nearest villager', 'verify the', 'Deposit the', 'Wait 65 seconds'];
  let cursor = -1;
  for (const step of steps) {
    const at = html.indexOf(step);
    assert.ok(at > cursor, `loop step "${step}" is missing or out of order`);
    cursor = at;
  }
});

test('an armed bot with a verified pass renders its counts and countdown', async () => {
  const nextRunAt = Date.now() + 42000;
  const { html } = await renderTradingPage({
    trading: [row({
      enabled: true,
      state: 'cooldown',
      strings: 16,
      emeralds: 0,
      nextRunAt,
      waitMs: 42000,
      lastCycle: { ok: true, code: 'TRADED', trades: 3, emeraldsEarned: 3, emeraldsDeposited: 3, error: null },
      stats: { cycles: 4, completed: 4, failed: 0, stringsRequested: 6, stringsReceived: 96, trades: 9, emeraldsEarned: 9, emeraldsDeposited: 9 }
    })]
  });
  assert.match(html, /COOLDOWN/);
  assert.match(html, /ok · TRADED/);
  assert.doesNotMatch(html, /Disarmed — nothing trades/);
  // "Next pass" counts down from the pass timestamp rather than echoing a status
  // field that can be a few seconds stale.
  assert.match(html, /<td class="mono">42s<\/td>/);
  assert.match(html, /<td class="mono">3<\/td>/, 'the verified trade count from the last pass is shown');
  assert.match(html, /<td class="mono">3<\/td>[\s\S]*<td class="mono">3<\/td>/, 'trades and banked emeralds are both shown');
});

test('the scan column names how many villagers the bot saw and how far the nearest one is', async () => {
  const { html } = await renderTradingPage({
    trading: [row({
      enabled: true,
      state: 'cooldown',
      nextRunAt: Date.now() + 65000,
      scan: { at: Date.now(), radius: 64, entities: 7, villagers: 1, nearest: { id: 91, distance: 41 } },
      lastCycle: { ok: false, code: 'NO_FISHERMAN', error: 'the nearest villager is 41 blocks away, outside the 32-block trade radius (raise MC_TRADE_VILLAGER_RADIUS)', trades: 0, emeraldsEarned: 0, emeraldsDeposited: 0 }
    })]
  });
  assert.match(html, /1 \/ 7/, 'villagers seen / entities seen');
  assert.match(html, /nearest 41 blocks/);
  assert.match(html, /raise MC_TRADE_VILLAGER_RADIUS/);
});

test('a failed pass renders its code and reason instead of a blank cell', async () => {
  const { html } = await renderTradingPage({
    trading: [row({
      enabled: true,
      state: 'cooldown',
      nextRunAt: Date.now() + 65000,
      lastCycle: { ok: false, code: 'NO_FISHERMAN', error: 'no villager within 24 blocks buys string for emerald', trades: 0, emeraldsEarned: 0, emeraldsDeposited: 0 },
      lastError: 'no villager within 24 blocks buys string for emerald',
      lastCode: 'NO_FISHERMAN'
    })]
  });
  assert.match(html, /failed · NO_FISHERMAN/);
  assert.match(html, /no villager within 24 blocks buys string for emerald/);
});
