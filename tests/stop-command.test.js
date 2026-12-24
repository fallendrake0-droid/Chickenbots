'use strict';

/**
 * The dashboard Stop button is the one command whose own effect is to close the
 * control plane. The handler used to await runtime.shutdown(), which closed the
 * HTTP server before Express could flush the JSON reply: the browser reported a
 * network error for an action that had actually succeeded. The command now
 * acknowledges first and stops a moment later, and this test pins both halves —
 * the 200 with `stopping: true`, and the shutdown that follows it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { createDashboard } = require('../src/dashboard/server');
const { createRuntime } = require('./support/fleet');

function postCommand(port, line) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ line });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/api/command',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        origin: `http://127.0.0.1:${port}`
      }
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test('the stop command acknowledges the operator before the dashboard closes', async () => {
  const runtime = await createRuntime({ simulate: true, connect: false, dashboard: false });
  const dashboard = createDashboard(runtime.services, { port: 0, host: '127.0.0.1' });
  try {
    const { port } = await dashboard.start();
    const reply = await postCommand(port, 'stop');
    assert.equal(reply.status, 200, `expected a JSON acknowledgement, got ${reply.status}: ${reply.text.slice(0, 120)}`);
    assert.equal(reply.json.ok, true, JSON.stringify(reply.json));
    const payload = reply.json.result || {};
    assert.equal(payload.ok, true, JSON.stringify(reply.json).slice(0, 200));
    assert.equal(payload.stopping, true, 'the reply must say the runtime is stopping');
    assert.match(String(payload.message || ''), /stopping/i);

    assert.equal(await waitFor(() => runtime.shutdownRequested === true), true, 'the runtime shuts down after acknowledging');
    assert.equal(await waitFor(() => runtime.running === false), true);
  } finally {
    await runtime.shutdown('test').catch(() => {});
    await dashboard.stop().catch(() => {});
  }
});

test('a second stop while the runtime is already stopping stays honest', async () => {
  const runtime = await createRuntime({ simulate: true, connect: false, dashboard: false });
  try {
    const first = await runtime.executeCommand('stop', { source: 'dashboard', operator: 'test' });
    const second = await runtime.executeCommand('stop', { source: 'dashboard', operator: 'test' });
    assert.equal(first.result.ok, true, JSON.stringify(first.result));
    assert.equal(first.result.stopping, true);
    assert.equal(second.result.ok, true, JSON.stringify(second.result));
    assert.equal(await waitFor(() => runtime.shutdownRequested === true), true);
  } finally {
    await runtime.shutdown('test').catch(() => {});
  }
});
