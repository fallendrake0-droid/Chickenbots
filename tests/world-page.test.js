'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { worldSnapshot } = require('../src/dashboard/worldView');

const PUBLIC_JS = path.join(__dirname, '..', 'src', 'dashboard', 'public', 'js');
const cache = new Map();

function installBrowserStubs() {
  global.localStorage = {
    _data: new Map(),
    getItem(key) { return this._data.has(key) ? this._data.get(key) : null; },
    setItem(key, value) { this._data.set(key, String(value)); },
    removeItem(key) { this._data.delete(key); }
  };
  global.document = {
    hidden: false,
    querySelector() { return null; },
    addEventListener() {},
    removeEventListener() {}
  };
  global.window = {
    addEventListener() {},
    removeEventListener() {},
    location: { hash: '' },
    navigator: { clipboard: null }
  };
}

async function loadModule(file) {
  const absolute = path.resolve(file);
  if (cache.has(absolute)) return cache.get(absolute);
  let source = fs.readFileSync(absolute, 'utf8');
  const imports = [...source.matchAll(/from\s+(['"])(\.\.?\/[^'"]+)\1/g)];
  for (const match of imports) {
    const target = path.resolve(path.dirname(absolute), match[2]);
    const url = await loadModule(target);
    source = source.split(match[0]).join(`from ${JSON.stringify(url)}`);
  }
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  cache.set(absolute, url);
  return url;
}

async function loadWorldPage() {
  installBrowserStubs();
  const moduleUrl = await loadModule(path.join(PUBLIC_JS, 'pages', 'world.js'));
  return import(moduleUrl);
}

async function loadStore() {
  installBrowserStubs();
  const moduleUrl = await loadModule(path.join(PUBLIC_JS, 'store.js'));
  return import(moduleUrl);
}

test('the Live World page renders every advanced control without inventing terrain', async () => {
  const { worldPage } = await loadWorldPage();
  const { state } = await loadStore();
  state.snapshot = {
    overview: { leader: 'alpha' },
    bots: [
      { name: 'alpha', status: 'online', online: true, health: 20, food: 20, dimension: 'overworld' },
      { name: 'bravo', status: 'online', online: true, health: 14, food: 18, dimension: 'nether' },
      { name: 'charlie', status: 'offline', online: false, health: null, food: null, dimension: 'overworld' }
    ],
    recovery: []
  };
  const html = worldPage.render({ params: [], query: {}, route: {} });
  assert.match(html, /data-world-canvas-wrap/);
  assert.match(html, /id="world-canvas"/);
  assert.match(html, /data-world-mode/);
  assert.match(html, /Voxel \/ caves/);
  assert.match(html, /data-world-height/);
  assert.match(html, /data-world-follow/);
  assert.match(html, /data-world-fit/);
  assert.match(html, /data-world-centre/);
  assert.match(html, /data-world-preset="top"/);
  assert.match(html, /data-world-preset="angled"/);
  assert.match(html, /data-world-preset="north"/);
  assert.match(html, /data-world-zoom="in"/);
  assert.match(html, /data-world-fullscreen/);
  assert.match(html, /data-world-toggle="grid"/);
  assert.match(html, /data-world-toggle="entities"/);
  assert.match(html, /data-world-toggle="health"/);
  assert.match(html, /data-world-toggle="tasks"/);
  assert.match(html, /data-world-compass/);
  assert.match(html, /data-world-roster/);
  assert.match(html, /data-world-entities/);
  assert.match(html, /data-world-inspect/);
  assert.match(html, /data-world-diagnostics/);
  assert.match(html, /two-finger pinch/);
  assert.match(html, /No world drawn yet/);
  assert.match(html, /never drawn as air/);
  assert.match(html, /alpha/);
  assert.match(html, /bravo/);
  assert.match(html, /charlie/);
  assert.match(html, /SIMULATION|UNKNOWN|LOADING/);
  assert.doesNotMatch(html, /<strong>terrain<\/strong>/i, 'the page must not fabricate a terrain row');
});

test('the page source contains no hardcoded roster and delegates data to the backend', async () => {
  const source = fs.readFileSync(path.join(PUBLIC_JS, 'pages', 'world.js'), 'utf8');
  for (const name of ['Bobthechicken', '10101000', '01010100', '11001100', '00110000']) {
    assert.equal(source.includes(name), false, `roster name ${name} must not be hardcoded in the page`);
  }
  assert.match(source, /api\.world\(/);
  assert.match(source, /subscribe\(/);
  assert.match(source, /document\.hidden/);
  assert.match(source, /AbortController/);
  assert.match(source, /data-world-fresh/);
  assert.match(source, /STALE/);
  assert.match(source, /RECONNECTING/);
  assert.match(source, /OFFLINE/);
  assert.match(source, /UNKNOWN/);
  assert.match(source, /LOADING/);
  assert.match(source, /kind === 'block'/);
  assert.match(source, /previousTerrain/);
  assert.match(source, /onFollowChange/);
});

test('the page module graph loads in a DOM-free ESM harness', async () => {
  const modules = ['math3d.js', 'viewerMath.js', 'viewer3d.js', 'api.js', 'store.js', 'ui.js', 'pages/world.js'];
  for (const file of modules) {
    const url = await loadModule(path.join(PUBLIC_JS, file));
    assert.match(url, /^data:text\/javascript;base64,/);
  }
});


test('the world page keeps stat contexts and the canvas backing store in sync', () => {
  const page = fs.readFileSync(path.join(PUBLIC_JS, 'pages', 'world.js'), 'utf8');
  const store = fs.readFileSync(path.join(PUBLIC_JS, 'store.js'), 'utf8');
  const viewer = fs.readFileSync(path.join(PUBLIC_JS, 'viewer3d.js'), 'utf8');
  // Four stat cards, in order: online, freshness, terrain, render. The render
  // callback must not overwrite the terrain context while it updates fps.
  assert.match(page, /statContexts\[2\][^\n]*loaded/);
  assert.match(page, /context\[3\][^\n]*triangles/);
  assert.match(page, /viewer\.resize\(\)/, 'a live morph must reassert the canvas backing store');
  assert.match(store, /addEventListener\('world'/);
  assert.match(store, /emit\('world'\)/);
  assert.doesNotMatch(viewer, /terrain\.length \* 2/, 'the renderer reports measured triangles, not an estimate');
});


test('a browser without WebGL uses the documented 2D fallback and still draws real columns', async () => {
  const { createWorldViewer } = await loadModule(path.join(PUBLIC_JS, 'viewer3d.js')).then((url) => import(url));
  const calls = { arc: 0, fillRect: 0, fillText: 0 };
  const gradient = { addColorStop() {} };
  const ctx = new Proxy({}, {
    get(_target, key) {
      if (key === 'createLinearGradient') return () => gradient;
      if (key === 'createRadialGradient') return () => gradient;
      if (key in calls) return () => { calls[key] += 1; };
      return () => {};
    },
    set() { return true; }
  });
  const listeners = new Map();
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    isConnected: true,
    style: {},
    getContext: (kind) => (kind === '2d' ? ctx : null),
    getBoundingClientRect: () => ({ width: 320, height: 240, left: 0, top: 0 }),
    addEventListener(type, handler) { listeners.set(type, handler); },
    removeEventListener(type) { listeners.delete(type); },
    focus() {},
    setPointerCapture() {}
  });
  const canvas = makeCanvas();
  let measurements = 0;
  const measure = canvas.getBoundingClientRect;
  canvas.getBoundingClientRect = () => { measurements += 1; return measure(); };
  const overlay = makeCanvas();
  let queued = null;
  global.requestAnimationFrame = (fn) => { queued = fn; return 1; };
  global.cancelAnimationFrame = () => { queued = null; };
  global.window.devicePixelRatio = 1;
  try {
    let selected = null;
    let follow = true;
    const viewer = createWorldViewer({
      canvas,
      overlay,
      onNotice() {},
      onSelect(hit) { selected = hit; },
      onFollowChange(value) { follow = value; }
    });
    assert.equal(viewer.mode, 'fallback');
    const world = new MockWorld({ seed: 'fallback-view' });
    const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
    const snap = await worldSnapshot({ mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true } }, { bot: bot.name, radius: 8, height: 20 });
    viewer.setData(snap);
    assert.equal(viewer.data.columns.length, snap.columns.length);
    assert.equal(queued !== null, true, 'the renderer must schedule its animation frame');
    const measuredAfterCreate = measurements;
    queued(100);
    assert.equal(measurements, measuredAfterCreate, 'an animation frame must not force a layout measurement');
    assert.ok(calls.fillRect > snap.columns.length, 'fallback drawing must paint every real column');
    assert.ok(calls.fillText > 0, 'fallback drawing must label the selected bot');
    const picked = viewer.pickAt(160, 120, false, true);
    assert.equal(picked && picked.kind, 'bot', 'the fallback picks the projected roster entry');
    assert.notEqual(picked && picked.kind, 'block', '2D fallback has no projected terrain to pick');

    // A click on the projected bot must report a selection, not a terrain pick.
    listeners.get('pointerdown')({ pointerId: 1, clientX: 160, clientY: 120, button: 0, shiftKey: false });
    listeners.get('pointerup')({ pointerId: 1, clientX: 160, clientY: 120 });
    assert.equal(selected && selected.kind, 'bot');
    assert.equal(selected && selected.name, 'Bobthechicken');

    // Taking over the camera releases follow ownership exactly once.
    viewer.setFollow(true);
    follow = true;
    listeners.get('pointerdown')({ pointerId: 2, clientX: 160, clientY: 120, button: 0, shiftKey: false });
    listeners.get('pointermove')({ pointerId: 2, clientX: 180, clientY: 120 });
    listeners.get('pointerup')({ pointerId: 2, clientX: 180, clientY: 120 });
    assert.equal(follow, false, 'a drag must tell the page that follow ownership was released');
    viewer.dispose();
  } finally {
    delete global.requestAnimationFrame;
    delete global.cancelAnimationFrame;
  }
});
