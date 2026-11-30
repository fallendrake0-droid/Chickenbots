'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC_JS = path.join(__dirname, '..', 'src', 'dashboard', 'public', 'js');
const cache = new Map();

async function moduleUrl(file) {
  const absolute = path.resolve(file);
  if (cache.has(absolute)) return cache.get(absolute);
  let source = fs.readFileSync(absolute, 'utf8');
  for (const match of source.matchAll(/from\s+(['"])(\.\.?\/[^'"]+)\1/g)) {
    const target = path.resolve(path.dirname(absolute), match[2]);
    if (absolute === path.join(PUBLIC_JS, 'store.js') && match[2] === './api.js') continue;
    const url = await moduleUrl(target);
    source = source.split(match[0]).join(`from ${JSON.stringify(url)}`);
  }
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  cache.set(absolute, url);
  return url;
}

let storeInstance = 0;

async function loadStore() {
  const stub = `
    export class ApiError extends Error {}
    export const api = globalThis.__CB_STUB_API__;
  `;
  const stubUrl = `data:text/javascript;base64,${Buffer.from(stub).toString('base64')}`;
  const storeSource = fs.readFileSync(path.join(PUBLIC_JS, 'store.js'), 'utf8')
    .replace("from './api.js'", `from ${JSON.stringify(stubUrl)}`);
  // Resolve the remaining relative imports through the shared loader.
  let source = storeSource;
  for (const match of storeSource.matchAll(/from\s+(['"])(\.\.?\/[^'"]+)\1/g)) {
    const target = path.resolve(path.dirname(path.join(PUBLIC_JS, 'store.js')), match[2]);
    const url = await moduleUrl(target);
    source = source.split(match[0]).join(`from ${JSON.stringify(url)}`);
  }
  storeInstance += 1;
  return import(`data:text/javascript;base64,${Buffer.from(`${source}\n// store instance ${storeInstance}`).toString('base64')}`);
}

function installApi() {
  const calls = { state: 0, logs: 0 };
  const pending = { state: [], logs: [] };
  let deferState = false;
  let deferLogs = false;
  const api = {
    state() {
      calls.state += 1;
      if (!deferState) return Promise.resolve({ state: { bots: [], diagnostics: {} } });
      return new Promise((resolve) => pending.state.push(resolve));
    },
    commands: async () => ({ commands: [], history: [], taskTypes: [], targets: null }),
    commandManifest: async () => ({ manifest: { revision: 'test', commands: [] } }),
    settings: async () => ({ settings: { roster: [] } }),
    buildInfo: async () => ({ build: null }),
    logs: async () => {
      calls.logs += 1;
      if (!deferLogs) return { logs: [], stats: null };
      return new Promise((resolve) => pending.logs.push(resolve));
    }
  };
  globalThis.__CB_STUB_API__ = api;
  return {
    calls,
    pending,
    deferState(value) { deferState = value; },
    deferLogs(value) { deferLogs = value; }
  };
}

test('fallback state and log polling never stack requests while a backend call is slow', async () => {
  const stub = installApi();
  const timers = [];
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  global.setInterval = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  global.clearInterval = () => {};
  try {
    const store = await loadStore();
    await store.init();
    await new Promise((resolve) => setImmediate(resolve));
    const poll = timers.find((timer) => timer.ms === 4000);
    const logTimer = timers.find((timer) => timer.ms === 5000);
    assert.ok(poll, 'the fallback poll timer must exist when EventSource is unavailable');
    assert.ok(logTimer, 'the log poll timer must exist');

    stub.deferState(true);
    const beforeState = stub.calls.state;
    const firstPoll = poll.fn();
    const secondPoll = poll.fn();
    assert.equal(stub.calls.state, beforeState + 1, 'a second state tick must not start a request');
    assert.equal(stub.pending.state.length, 1);
    stub.pending.state.shift()({ state: { bots: [], diagnostics: {} } });
    await Promise.all([firstPoll, secondPoll]);
    const thirdPoll = poll.fn();
    assert.equal(stub.calls.state, beforeState + 2, 'the next state tick may run after the first settles');
    stub.pending.state.shift()({ state: { bots: [], diagnostics: {} } });
    await thirdPoll;

    stub.deferLogs(true);
    const beforeLogs = stub.calls.logs;
    const firstLog = logTimer.fn();
    const secondLog = logTimer.fn();
    assert.equal(stub.calls.logs, beforeLogs + 1, 'a second log tick must not start a request');
    assert.equal(stub.pending.logs.length, 1);
    stub.pending.logs.shift()({ logs: [], stats: null });
    await Promise.all([firstLog, secondLog]);
    const thirdLog = logTimer.fn();
    assert.equal(stub.calls.logs, beforeLogs + 2, 'the next log tick may run after the first settles');
    stub.pending.logs.shift()({ logs: [], stats: null });
    await thirdLog;
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
    delete globalThis.__CB_STUB_API__;
  }
});
