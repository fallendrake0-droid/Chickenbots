#!/usr/bin/env node
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { config, BOT_NAMES } = require('../src/config');
const { loadManifest } = require('../src/schematics/library');

const ROOT = path.resolve(__dirname, '..');
const quick = process.argv.includes('--quick');

function step(name, command, args, { timeout = 1800000 } = {}) {
  process.stdout.write(`\n=== ${name} ===\n`);
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', timeout, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) {
    process.stderr.write(`${name} failed to run: ${result.error.message}\n`);
    return { ok: false, name, status: -1 };
  }
  const ok = result.status === 0;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}: ${name}\n`);
  return { ok, name, status: result.status };
}

function consistency() {
  process.stdout.write('\n=== consistency ===\n');
  const checks = [];
  const check = (name, fn) => {
    let ok = false;
    let detail = '';
    try {
      const result = fn();
      ok = result.ok;
      detail = result.detail || '';
    } catch (err) {
      detail = err.message;
    }
    checks.push({ name, ok, detail });
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
  };
  check('roster matches the configured bot list', () => ({ ok: JSON.stringify(config.team.names) === JSON.stringify(BOT_NAMES) && BOT_NAMES.length >= 1, detail: config.team.names.join(', ') }));
  check('default server preserved', () => ({ ok: config.server.host === 'chungismp.swiftservers.org' && config.server.port === 25565 && config.server.version === 'auto', detail: `${config.server.host}:${config.server.port}` }));
  check('release version agrees across package, README, changelog and notes', () => {
    const pkg = require('../package.json');
    const lock = require('../package-lock.json');
    const minor = pkg.version.split('.').slice(0, 2).join('.');
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
    // Follow the release being validated instead of pinning one file name, so
    // a version bump cannot leave the gate reading the previous notes.
    const notesName = `V${minor.replace('.', '_')}_RELEASE_NOTES.md`;
    // Historical notes live in docs/history after BUG-25; accept either place.
    const notesPath = [path.join(ROOT, notesName), path.join(ROOT, 'docs', 'history', notesName)]
      .find((candidate) => fs.existsSync(candidate));
    if (!notesPath) return { ok: false, detail: `${notesName} not found` };
    const notes = fs.readFileSync(notesPath, 'utf8');
    const ok = lock.version === pkg.version
      && lock.packages[''].version === pkg.version
      && readme.startsWith(`# Chickenbots V${minor}`)
      && readme.includes(`Current release: V${minor}`)
      && changelog.includes(`## [${pkg.version}]`)
      && notes.includes(`\`${pkg.version}\``);
    return { ok, detail: pkg.version };
  });
  check('configuration validates', () => {
    const { validateConfig } = require('../src/config');
    const result = validateConfig(config);
    return { ok: result.ok, detail: result.errors.length ? result.errors.join('; ') : `${result.warnings.length} warning(s)` };
  });
  check('AI disabled and keyless', () => ({ ok: config.autonomy.ai.enabled === false, detail: 'deterministic mode' }));
  check('PvE enabled', () => ({ ok: config.autonomy.pve === true, detail: 'true' }));
  check('PvP enabled (explicit targets only)', () => ({ ok: config.autonomy.pvp === true, detail: 'true' }));
  check('manifest exists and meets minimum', () => {
    const manifest = loadManifest();
    if (!manifest) return { ok: false, detail: 'run npm run schematics:generate' };
    const unique = new Set(manifest.designs.map((d) => d.geometryHash)).size;
    return { ok: manifest.designs.length >= config.schematics.minimumCount && unique === manifest.designs.length, detail: `${manifest.designs.length} designs, ${unique} unique` };
  });
  check('required source files exist', () => {
    const required = [
      'src/index.js', 'src/runtime.js', 'src/cli.js', 'src/dashboard/server.js',
      'src/bot/realBot.js', 'src/bot/mockBot.js', 'src/commands/index.js', 'src/builder/builder.js',
      'src/schematics/generator.js', 'src/schematics/format.js', 'src/actions/survival.js',
      'src/construction/manager.js', 'src/construction/pipeline.js', 'src/construction/siteSurvey.js',
      'src/construction/sitePreparer.js', 'src/construction/lighting.js', 'src/construction/materials.js',
      'src/construction/storage.js', 'src/dashboard/public/js/pages/operations.js',
      'src/trading/autoTrader.js', 'src/dashboard/public/js/pages/trading.js',
      'tests/survival.test.js', 'tests/controllers.test.js', 'tests/schematics.test.js', 'tests/builder.test.js',
      'tests/construction.test.js', 'scripts/deploy-check.js'
    ];
    const missing = required.filter((file) => !fs.existsSync(path.join(ROOT, file)));
    return { ok: missing.length === 0, detail: missing.length ? `missing ${missing.join(', ')}` : `${required.length} files` };
  });
  check('dashboard exposes every navigation page', () => {
    const js = fs.readFileSync(path.join(ROOT, 'src/dashboard/public/js/router.js'), 'utf8');
    const pages = ['Overview', 'Live Activity', 'Notifications', 'All Bots', 'Navigation', 'Players', 'Team Management', 'Bot Profiles', 'Connection Management', 'Survival', 'Combat', 'Inventory', 'Mining', 'Excavation', 'Woodcutting', 'Farming', 'Fishing', 'Auto Trading', 'Exploration', 'Sleep', 'Builder Overview', 'Builder Projects', 'Site Survey', 'Site Preparation', 'Lighting', 'Material Planning', 'Storage', 'Team Assignments', 'QA & Security', 'Home Base', 'Builder', 'Schematic Library', 'Build Projects', 'Project History', 'Task Manager', 'Logs & Diagnostics', 'Settings', 'Command Centre'];
    const missing = pages.filter((page) => !js.includes(page));
    return { ok: missing.length === 0, detail: missing.length ? missing.join(', ') : `${pages.length}/${pages.length}` };
  });
  check('no grounded success placeholders in src', () => {
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(path.join(ROOT, 'src'));
    const bad = files.filter((file) => /not implemented yet|TODO|FIXME/.test(fs.readFileSync(file, 'utf8')));
    return { ok: bad.length === 0, detail: bad.length ? bad.map((f) => path.relative(ROOT, f)).join(', ') : `${files.length} files clean` };
  });
  const passed = checks.filter((c) => c.ok).length;
  process.stdout.write(`${passed === checks.length ? 'PASS' : 'FAIL'}: consistency (${passed}/${checks.length})\n`);
  return { ok: passed === checks.length, name: 'consistency', checks };
}

function main() {
  process.stdout.write('Chickenbots V6 validation\n');
  process.stdout.write(quick ? 'Mode: quick (sampled schematics)\n' : 'Mode: full\n');
  const results = [];
  results.push(step('secret leak check', process.execPath, ['scripts/check-secrets.js']));
  results.push(step('lint', process.execPath, ['scripts/lint.js']));
  results.push(step('tests', process.execPath, ['--test', '--test-concurrency=1', 'tests/*.test.js']));
  // Reuse a full validation report only when it was produced for the current
  // manifest (report newer than manifest and same entry count). A regenerated
  // or edited manifest invalidates it and forces the real full pass.
  let reusable = false;
  if (!quick) {
    try {
      const report = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'schematics', 'validation-report.json'), 'utf8'));
      const manifest = loadManifest();
      reusable = Boolean(manifest && report.passed && report.mode === 'full'
        && report.totalEntries === manifest.designs.length
        && fs.statSync(path.join(ROOT, 'data', 'schematics', 'validation-report.json')).mtimeMs
          >= fs.statSync(path.join(ROOT, 'data', 'schematics', 'manifest.json')).mtimeMs);
    } catch (_) { reusable = false; }
  }
  if (reusable) {
    process.stdout.write('\n=== schematics validation ===\n');
    process.stdout.write('Reusing the full report for the current unchanged manifest.\n');
    process.stdout.write('PASS: schematics validation\n');
    results.push({ ok: true, name: 'schematics validation', status: 0, cached: true });
  } else {
    results.push(step('schematics validation', process.execPath, quick ? ['scripts/schematics-validate.js', '--sample=120'] : ['scripts/schematics-validate.js']));
  }
  results.push(consistency());
  const failed = results.filter((r) => !r.ok);
  process.stdout.write('\n');
  for (const result of results) process.stdout.write(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}\n`);
  if (failed.length) {
    process.stderr.write(`\nVALIDATION FAILED (${failed.length} step(s))\n`);
    process.exit(1);
  }
  process.stdout.write('\nVALIDATION PASSED\n');
}

main();
