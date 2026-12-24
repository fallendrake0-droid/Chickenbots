'use strict';

/**
 * The dashboard is a command surface. These tests pin the trust boundary that
 * used to be missing: the Host header, the session cookie, the audit source and
 * the number of live streams.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { createRuntime } = require('./support/fleet');
const { createDashboard } = require('../src/dashboard/server');
const { config } = require('../src/config');

function request(port, requestPath, { method = 'GET', body = null, headers = {}, raw = null } = {}) {
  const payload = raw !== null ? raw : (body ? JSON.stringify(body) : null);
  return new Promise((resolve, reject) => {
    const finalHeaders = { ...headers };
    if (payload !== null) {
      finalHeaders['Content-Type'] = finalHeaders['Content-Type'] || 'application/json';
      finalHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers: finalHeaders }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** Open an SSE stream and collect its events until closed. */
function openEvents(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/events', headers }, (res) => {
      const state = { res, status: res.statusCode, text: '', req };
      res.on('data', (chunk) => { state.text += chunk.toString(); });
      resolve(state);
    });
    req.on('error', reject);
    req.end();
  });
}

async function withDashboard(fn, { token = null, mutateConfig = null } = {}) {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  const previous = {
    token: config.dashboard.token,
    allowedHosts: config.dashboard.allowedHosts,
    trustProxy: config.dashboard.trustProxy,
    maxSse: config.dashboard.maxSse
  };
  if (token !== null) config.dashboard.token = token;
  if (mutateConfig) mutateConfig(config.dashboard);
  const dash = createDashboard(runtime.services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    await fn({ dash, runtime, port: started.port });
  } finally {
    await dash.stop();
    Object.assign(config.dashboard, previous);
    await runtime.shutdown('dashboard-host-guard');
  }
}

test('a foreign Host is refused before any route runs', async () => {
  await withDashboard(async ({ port }) => {
    const state = await request(port, '/api/state', { headers: { Host: 'attacker.example:3999' } });
    assert.equal(state.status, 421);
    assert.equal(state.json.code, 'HOST_REFUSED');

    const command = await request(port, '/api/command', {
      method: 'POST', headers: { Host: 'attacker.example:3999', Origin: 'http://attacker.example:3999' },
      body: { line: 'status' }
    });
    assert.equal(command.status, 421, 'the rebinding request is refused before the origin check');

    const events = await request(port, '/api/events', { headers: { Host: 'attacker.example:3999' } });
    assert.equal(events.status, 421);

    const staticFile = await request(port, '/', { headers: { Host: 'attacker.example:3999' } });
    assert.equal(staticFile.status, 421);
  });
});

test('loopback hosts and configured hosts are accepted', async () => {
  await withDashboard(async ({ port }) => {
    assert.equal((await request(port, '/api/state')).status, 200);
    assert.equal((await request(port, '/api/state', { headers: { Host: `localhost:${port}` } })).status, 200);
    assert.equal((await request(port, '/api/state', { headers: { Host: `127.0.0.1:${port}` } })).status, 200);
    // A matching Origin on a loopback host is still accepted.
    const loopbackOrigin = await request(port, '/api/command', {
      method: 'POST', headers: { Origin: `http://127.0.0.1:${port}` }, body: { line: 'status' }
    });
    assert.equal(loopbackOrigin.status, 200);
    // A foreign Origin on an otherwise valid Host is refused.
    const foreignOrigin = await request(port, '/api/command', {
      method: 'POST', headers: { Origin: 'http://attacker.example' }, body: { line: 'status' }
    });
    assert.equal(foreignOrigin.status, 403);
  });
});

test('DASHBOARD_ALLOWED_HOSTS accepts a preview proxy host', async () => {
  await withDashboard(async ({ port }) => {
    const host = 'preview-sandbox.example';
    assert.equal((await request(port, '/api/state', { headers: { Host: host } })).status, 421, 'not listed yet');
  }, { mutateConfig: (dashboard) => { dashboard.allowedHosts = []; } });

  await withDashboard(async ({ port }) => {
    const host = 'preview-sandbox.example';
    const allowed = await request(port, '/api/state', { headers: { Host: host, Origin: `http://${host}` } });
    assert.equal(allowed.status, 200);
    const withPort = await request(port, '/api/state', { headers: { Host: `${host}:443` } });
    assert.equal(withPort.status, 200, 'a host-only entry matches any port');
    const neighbour = await request(port, '/api/state', { headers: { Host: 'preview-sandbox.example.evil.test' } });
    assert.equal(neighbour.status, 421, 'the match is exact, not a suffix');
  }, { mutateConfig: (dashboard) => { dashboard.allowedHosts = ['preview-sandbox.example']; } });
});

test('a forged X-Forwarded-Host is ignored unless DASHBOARD_TRUST_PROXY is on', async () => {
  await withDashboard(async ({ port }) => {
    // trustProxy off: the real Host (loopback) wins, the header is noise.
    const ignored = await request(port, '/api/state', { headers: { 'X-Forwarded-Host': 'attacker.example' } });
    assert.equal(ignored.status, 200);
  }, { mutateConfig: (dashboard) => { dashboard.trustProxy = false; } });

  await withDashboard(async ({ port }) => {
    const forged = await request(port, '/api/state', { headers: { 'X-Forwarded-Host': 'attacker.example' } });
    assert.equal(forged.status, 421, 'with trust proxy on, the forwarded host must itself be allowed');
    const proxied = await request(port, '/api/state', { headers: { 'X-Forwarded-Host': `localhost:${port}` } });
    assert.equal(proxied.status, 200);
  }, { mutateConfig: (dashboard) => { dashboard.trustProxy = true; } });
});

test('a mutating request with a non-JSON body is refused', async () => {
  await withDashboard(async ({ port }) => {
    const form = await request(port, '/api/command', {
      method: 'POST', raw: 'line=status', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });
    assert.equal(form.status, 415);
    assert.equal(form.json.code, 'UNSUPPORTED_MEDIA_TYPE');
    const json = await request(port, '/api/command', { method: 'POST', body: { line: 'status' } });
    assert.equal(json.status, 200);
  });
});

test('the audit trail records the dashboard, not a client-claimed source', async () => {
  await withDashboard(async ({ runtime, port }) => {
    const response = await request(port, '/api/command', {
      method: 'POST', body: { line: 'status', source: 'terminal', operator: 'root\u0000\nname' }
    });
    assert.equal(response.status, 200);
    const entries = runtime.services.commands.recent(5) || [];
    const entry = entries[entries.length - 1];
    assert.ok(entry, 'the command was recorded');
    assert.equal(entry.source, 'dashboard');
    assert.equal(entry.operator, 'dashboard:rootname');
  });
});

test('session cookies are per-process, signed and never accepted as a bearer token', async () => {
  const token = 'host-guard-test-token-123456';
  let firstCookie = null;
  let secondCookie = null;

  await withDashboard(async ({ port }) => {
    const allowed = await request(port, '/api/state', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(allowed.status, 200);
    firstCookie = String(allowed.headers['set-cookie'] || '').split(';')[0].slice('cb_dash='.length);
    assert.ok(firstCookie, 'a session cookie is issued');
    assert.notEqual(firstCookie, require('node:crypto').createHash('sha256').update(`chickenbots:${token}`).digest('hex'), 'not the old static hash');

    const reused = await request(port, '/api/state', { headers: { Cookie: `cb_dash=${firstCookie}` } });
    assert.equal(reused.status, 200, 'EventSource can reuse the cookie');

    const asBearer = await request(port, '/api/state', { headers: { Authorization: `Bearer ${firstCookie}` } });
    assert.equal(asBearer.status, 401, 'the cookie is not a token');

    const tampered = await request(port, '/api/state', { headers: { Cookie: `cb_dash=${firstCookie.slice(0, -2)}xx` } });
    assert.equal(tampered.status, 401);

    const replayedSignature = await request(port, '/api/state', {
      headers: { Cookie: `cb_dash=${Buffer.from(JSON.stringify({ id: 'x', exp: Date.now() + 60000 })).toString('base64url')}.${firstCookie.split('.').pop()}` }
    });
    assert.equal(replayedSignature.status, 401, 'a session id from another key is refused');
  }, { token });

  await withDashboard(async ({ port }) => {
    const allowed = await request(port, '/api/state', { headers: { Authorization: `Bearer ${token}` } });
    secondCookie = String(allowed.headers['set-cookie'] || '').split(';')[0].slice('cb_dash='.length);
  }, { token });

  assert.ok(firstCookie && secondCookie);
  assert.notEqual(firstCookie, secondCookie, 'a restart invalidates old sessions');
});

test('live streams are capped and closing one frees a slot', async () => {
  await withDashboard(async ({ port }) => {
    const clients = [];
    for (let i = 0; i < 3; i++) clients.push(await openEvents(port));
    assert.equal(clients[0].status, 200);

    const overflow = await request(port, '/api/events');
    assert.equal(overflow.status, 503);
    assert.equal(overflow.json.code, 'SSE_LIMIT');
    assert.ok(overflow.headers['retry-after']);

    for (const client of clients) { try { client.req.destroy(); } catch (_) { /* closed */ } }
    await new Promise((resolve) => setTimeout(resolve, 150));
    const afterClose = await openEvents(port);
    assert.equal(afterClose.status, 200, 'a closed stream frees its slot');
    try { afterClose.req.destroy(); } catch (_) { /* closed */ }
  }, { mutateConfig: (dashboard) => { dashboard.maxSse = 3; } });
});

test('every connected client receives each world revision', async () => {
  await withDashboard(async ({ port, runtime }) => {
    const first = await openEvents(port);
    const second = await openEvents(port);
    await new Promise((resolve) => setTimeout(resolve, 2600));
    // Move a bot: the world pulse revision is a hash of fleet state.
    const bot = runtime.bots.get('Bobthechicken');
    bot.position = { ...bot.position, x: Number(bot.position.x) + 3 };
    await new Promise((resolve) => setTimeout(resolve, 2600));
    const countWorld = (state) => (state.text.match(/event: world/g) || []).length;
    assert.ok(countWorld(first) >= 2, `first client received ${countWorld(first)} world events`);
    assert.ok(countWorld(second) >= 2, `second client received ${countWorld(second)} world events`);
    try { first.req.destroy(); } catch (_) { /* closed */ }
    try { second.req.destroy(); } catch (_) { /* closed */ }
  });
});

/**
 * A malformed control request must be refused with a stable code instead of
 * running something the caller did not write: a non-string `line` used to be
 * stringified and executed, and a broken JSON body produced an anonymous 400.
 */
test('a malformed command request is refused with a stable code', async () => {
  await withDashboard(async ({ port }) => {
    const numeric = await request(port, '/api/command', { method: 'POST', body: { line: 42 } });
    assert.equal(numeric.status, 400, numeric.body);
    assert.equal(numeric.json.code, 'ARGS');
    assert.match(numeric.json.error, /must be a string/);

    const object = await request(port, '/api/command', { method: 'POST', body: { line: { command: 'status' } } });
    assert.equal(object.status, 400, object.body);
    assert.equal(object.json.code, 'ARGS');

    const broken = await request(port, '/api/command', { method: 'POST', raw: 'not json' });
    assert.equal(broken.status, 400, broken.body);
    assert.equal(broken.json.code, 'BAD_JSON', broken.body);

    const empty = await request(port, '/api/command', { method: 'POST', body: {} });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'ARGS');

    // A real line still runs.
    const ok = await request(port, '/api/command', { method: 'POST', body: { line: 'status' } });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.ok, true);
  });
});
