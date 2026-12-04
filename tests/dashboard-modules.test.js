'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'src', 'dashboard', 'public', 'js');

function modules() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) out.push(full);
    }
  };
  walk(ROOT);
  return out;
}

function exportsOf(source) {
  const names = new Set();
  for (const match of source.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1]);
  for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) names.add(name);
    }
  }
  if (/export\s+default/.test(source)) names.add('default');
  return names;
}

test('every browser module named import resolves to a real export', () => {
  const files = modules();
  const exports = new Map(files.map((file) => [file, exportsOf(fs.readFileSync(file, 'utf8'))]));
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    // A browser module graph fails at link time when a named import is absent;
    // Node syntax checks alone do not catch it, so assert the real names here.
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g)) {
      const target = path.resolve(path.dirname(file), match[2]);
      const available = exports.get(target);
      if (!available) {
        missing.push({ file: path.relative(ROOT, file), import: match[2], reason: 'module not found' });
        continue;
      }
      for (const part of match[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0];
        if (name && !available.has(name)) missing.push({ file: path.relative(ROOT, file), import: match[2], name });
      }
    }
  }
  assert.deepEqual(missing, []);
});

test('app.js is the only boot module and the shell has a mount point', () => {
  const html = fs.readFileSync(path.join(ROOT, '..', 'index.html'), 'utf8');
  assert.match(html, /<script type="module" src="js\/app\.js"><\/script>/);
  assert.match(html, /id="view"/);
  assert.match(html, /id="nav"/);
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  assert.match(app, /^start\(\);$/m);
});

test('world deltas refresh other pages while the live world page owns its own refetch', () => {
  const app = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  assert.match(app, /kind\s*===\s*'world'\s*&&\s*\(!currentRoute\s*\|\|\s*currentRoute\.key\s*!==\s*'world'\)/, 'app.js must forward world deltas off the world route');
  const world = fs.readFileSync(path.join(ROOT, 'pages', 'world.js'), 'utf8');
  assert.match(world, /if \(kind === 'world'\) onWorldPulse\(\)/, 'the world page must handle its own world deltas');
});

test('the renderer imports shared geometry instead of keeping a duplicate copy', () => {
  const viewer = fs.readFileSync(path.join(ROOT, 'viewer3d.js'), 'utf8');
  assert.match(viewer, /from '\.\/viewerGeometry\.js'/, 'viewer3d must import viewerGeometry');
  assert.doesNotMatch(viewer, /function pushVertex\(/, 'vertex packing must live in viewerGeometry only');
  assert.doesNotMatch(viewer, /function rebuildTerrain\(\) \{\s*const palette = paletteMap/, 'terrain building must live in viewerGeometry only');
});

test('the inventory page surfaces the nearby-container pressure policy and last result', () => {
  const page = fs.readFileSync(path.join(ROOT, 'pages', 'gameplay.js'), 'utf8');
  const view = fs.readFileSync(path.join(ROOT, 'pages', 'inventoryView.js'), 'utf8');
  assert.match(view, /overflow:\s*\(inv && inv\.overflow\)/, 'inventorySummary must expose the overflow status');
  assert.match(view, /pressure:\s*\(inv && inv\.pressure\)/, 'inventorySummary must expose slot pressure');
  assert.match(page, /Overflow storage/, 'the inventory page must show an overflow card');
  assert.match(page, /nearbyRadius/, 'the card must show the real nearby search radius');
  assert.match(page, /triggerFreeSlots/, 'the card must show the early-organisation threshold');
  assert.match(page, /barrel or shulker box/, 'the copy must name the real container types');
  assert.match(page, /overflow\.scan/, 'the card must report the bounded scan');
  assert.match(page, /overflow\.scan\.last/, 'the card must report the last scan method and truncation');
  assert.match(page, /Nearby \$\{lastOverflow\.nearbyContainer/, 'the last-result label must use the real nearby container');
  assert.match(page, /lastOverflow\.moved/, 'the card must show how many items moved');
  assert.match(page, /lastOverflow\.verified/, 'the card must distinguish a verified transfer');
  assert.match(page, /lastOverflow\.code/, 'the card must show the real failure code');
});

test('the navigation page reports the parkour policy and jump count', () => {
  const page = fs.readFileSync(path.join(ROOT, 'pages', 'navigation.js'), 'utf8');
  assert.match(page, /policy\.allowParkour/, 'the navigation page must show the real parkour setting');
  assert.match(page, /landing verified/, 'the copy must state that jumps are landing-checked');
  assert.match(page, /terrain\.jump/, 'the route result must count jump edges');
});

test('the team page surfaces per-bot storage pressure and the real overflow container', () => {
  const page = fs.readFileSync(path.join(ROOT, 'pages', 'fleet.js'), 'utf8');
  assert.match(page, /Storage logistics/, 'the team page must include a logistics card');
  assert.match(page, /row\.pressure && row\.pressure\.pressure/, 'the card must use the real pressure predicate');
  assert.match(page, /last\.nearbyContainer/, 'the card must name the real nearby container');
  assert.match(page, /triggerFreeSlots/, 'the card must show the early trigger');
});

test('the farming page explains the stay-at-farm policy and shows the plot anchor', () => {
  const page = fs.readFileSync(path.join(ROOT, 'pages', 'gameplay.js'), 'utf8');
  assert.match(page, /Farm stay policy/, 'the farming page must explain that farm work stays local');
  assert.match(page, /row\.activeFarm && row\.activeFarm\.origin/, 'the farming card must show the remembered farm anchor');
  assert.match(page, /activeFarm\.boundary/, 'the farming card must show the farm boundary');
  assert.match(page, /activeFarm\.restored/, 'the farming card must say when the plot came from team memory');
  assert.match(page, /row\.farmRegistry/, 'the farming page must list every registered farm');
  assert.match(page, /assignedWorkers/, 'the registered farm row must show real workers');
  assert.match(page, /row\.state \|\| 'IDLE'/, 'the farming card must show the controller state');
  assert.match(page, /never sends a surface farmer home/i, 'the copy must describe the relocation fix');
});
