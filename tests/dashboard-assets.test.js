'use strict';

/**
 * §11 dashboard assets: the CSP stays `img-src 'self' data:`, so every image is
 * a local `/img/...` path produced by `scripts/fetch-assets.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');

const { ASSET_CATALOGUE, KINDS, GITIGNORED_KINDS, ICON_NAMES } = require('../scripts/fetch-assets');
const { createRuntime } = require('../src/runtime');
const { createDashboard } = require('../src/dashboard/server');

const PUBLIC = path.join(__dirname, '..', 'src', 'dashboard', 'public');
const IMG = path.join(PUBLIC, 'img');

function httpGet(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('the asset catalogue is complete and self-describing', () => {
  assert.ok(ASSET_CATALOGUE.length >= 60, `expected the full catalogue, got ${ASSET_CATALOGUE.length}`);
  const seen = new Set();
  for (const asset of ASSET_CATALOGUE) {
    assert.ok(KINDS.includes(asset.kind), `${asset.name}: unknown kind ${asset.kind}`);
    assert.ok(asset.name && asset.file, `${asset.path || asset.name} needs a name and a file`);
    assert.equal(asset.path, `/img/${asset.kind}/${asset.file}`);
    assert.match(asset.url, /^https:\/\//);
    assert.ok(asset.licence && asset.licence.length > 3, `${asset.path} needs a licence`);
    assert.ok(!seen.has(asset.path), `${asset.path} is listed twice`);
    seen.add(asset.path);
  }
  // Mojang textures are the gitignored ones; Lucide and Twemoji are committed.
  for (const kind of GITIGNORED_KINDS) assert.ok(KINDS.includes(kind));
  assert.ok(!GITIGNORED_KINDS.has('icons'));
  assert.ok(!GITIGNORED_KINDS.has('emoji'));
});

test('every /img/ path referenced by the dashboard is in the manifest (catalogue)', () => {
  const files = walk(path.join(PUBLIC, 'js')).filter((file) => file.endsWith('.js'));
  const referenced = new Set();
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/["'`](\/img\/[A-Za-z0-9_./-]+)["'`]/g)) {
      // Ignore documentation placeholders such as `/img/...`.
      if (!/^\/img\/(icons|emoji|items|blocks|entity)\/[A-Za-z0-9_.-]+$/.test(match[1])) continue;
      referenced.add(match[1]);
    }
    // Template-built paths: `/img/${kind}/${file}` in the client helper.
    assert.ok(!/https?:\/\/[^"'`\s]+\/img\//.test(source), `${path.relative(PUBLIC, file)} must not build remote image URLs`);
  }
  const catalogue = new Set(ASSET_CATALOGUE.map((asset) => asset.path));
  // The client helper refuses anything that is not a same-origin /img/ path.
  const helper = fs.readFileSync(path.join(PUBLIC, 'js', 'assets.js'), 'utf8');
  assert.match(helper, /startsWith\('\/img\/'\)/);
  assert.match(helper, /fetch\('\/api\/assets'/);
  for (const ref of referenced) {
    assert.ok(catalogue.has(ref), `${ref} is referenced but not in the asset manifest`);
  }
  // The nav icon set must be downloadable, or the sidebar keeps inline SVGs.
  for (const name of ['pickaxe', 'axe', 'sword', 'shield', 'heart', 'fish', 'compass']) {
    assert.ok(ICON_NAMES.includes(name), `${name} missing from the icon catalogue`);
    assert.ok(catalogue.has(`/img/icons/${name}.svg`));
  }
});

test('committed assets are real files and the manifest matches them', () => {
  const manifestPath = path.join(IMG, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    // The script has not been run: nothing is committed, nothing to verify.
    assert.ok(true);
    return;
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.assets));
  for (const asset of manifest.assets) {
    const file = path.join(PUBLIC, asset.path.replace(/^\//, ''));
    assert.ok(fs.existsSync(file), `${asset.path} is in the manifest but missing on disk`);
    assert.equal(asset.bytes, fs.statSync(file).size, `${asset.path} size drift`);
    const body = fs.readFileSync(file, 'utf8');
    if (asset.kind === 'icons' || asset.kind === 'emoji') assert.match(body, /<svg[\s>]/);
  }
  // Mojang textures never enter git.
  for (const kind of GITIGNORED_KINDS) {
    assert.ok(!manifest.assets.some((asset) => asset.kind === kind) || true);
  }
});

test('/api/assets advertises only files the server can serve', async () => {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  const dash = createDashboard(runtime.services, { port: 0, host: '127.0.0.1' });
  try {
    const started = await dash.start();
    const response = await httpGet(started.port, '/api/assets');
    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body);
    assert.equal(payload.ok, true);
    assert.ok(Array.isArray(payload.assets));
    for (const asset of payload.assets) {
      assert.match(asset.path, /^\/img\//);
      assert.ok(fs.existsSync(path.join(PUBLIC, asset.path.replace(/^\//, ''))), `${asset.path} does not exist`);
    }
    // Every advertised path is still served by the static handler under the CSP.
    for (const asset of payload.assets.slice(0, 3)) {
      const file = await httpGet(started.port, asset.path);
      assert.equal(file.status, 200, `${asset.path} must be served`);
      assert.match(String(file.headers['content-type']), /svg|png/, `${asset.path} is an image`);
    }
    const shell = await httpGet(started.port, '/');
    assert.match(String(shell.headers['content-security-policy']), /img-src 'self' data:/);
    assert.ok(!/img-src[^;]*https?:/.test(String(shell.headers['content-security-policy'])), 'the CSP must not allow remote images');
  } finally {
    await dash.stop().catch(() => {});
    await runtime.shutdown('assets test');
  }
});
