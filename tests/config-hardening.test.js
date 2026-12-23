'use strict';

/**
 * BUG-13: a relative credential path resolves against the repo, not the CWD.
 * BUG-14: the .env reader must handle comments, `export` and quoting.
 * BUG-21: the mixed-case PvP_ENABLED keeps working, but PVP_ENABLED wins.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { loadDotEnv } = require('../src/config');

function parse(text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-env-'));
  try {
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, text);
    return loadDotEnv(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('.env values drop unquoted inline comments but keep quoted ones', () => {
  const parsed = parse([
    'MC_HOST=foo.aternos.me # main',
    'MC_PORT=32990 # aternos',
    'QUOTED="value # not a comment"',
    "SINGLE='# hash first'",
    'HASH_NO_SPACE=value#kept'
  ].join('\n'));
  assert.equal(parsed.MC_HOST, 'foo.aternos.me');
  assert.equal(parsed.MC_PORT, '32990');
  assert.equal(parsed.QUOTED.trim(), 'value # not a comment');
  assert.equal(parsed.SINGLE, '# hash first');
  assert.equal(parsed.HASH_NO_SPACE, 'value#kept', 'a # without leading whitespace is data');
});

test('export prefixes and quoted values round-trip', () => {
  const parsed = parse([
    'export MC_LOGIN_PASSWORD="p@ss # word"',
    'export MC_AUTH_PROFILE=authme',
    'EMPTY=',
    '# a comment line',
    'MALFORMED'
  ].join('\n'));
  assert.equal(parsed.MC_LOGIN_PASSWORD, 'p@ss # word');
  assert.equal(parsed.MC_AUTH_PROFILE, 'authme');
  assert.equal(parsed.EMPTY, '');
  assert.equal('MALFORMED' in parsed, false);
});

test('every key in .env.example parses to something sane', () => {
  const example = path.join(ROOT, '.env.example');
  const parsed = loadDotEnv(example);
  const keys = Object.keys(parsed);
  assert.ok(keys.length > 40, `${keys.length} keys`);
  for (const key of keys) {
    assert.match(key, /^[A-Za-z_][A-Za-z0-9_]*$/, `${key} is a clean key name`);
    assert.doesNotMatch(parsed[key], /\s#\s/, `${key} has no trailing comment`);
  }
  assert.equal(parsed.DASHBOARD_MAX_SSE, '16');
  assert.ok('DASHBOARD_ALLOWED_HOSTS' in parsed);
  assert.ok('DASHBOARD_TRUST_PROXY' in parsed);
  assert.equal(parsed.PVP_ENABLED, 'true');
});

test('a relative credentials file resolves against the repository root, not the CWD', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-cred-'));
  try {
    const result = spawnSync(process.execPath, ['-e', [
      'const { config } = require(' + JSON.stringify(path.join(ROOT, 'src', 'config.js')) + ');',
      'process.stdout.write(config.server.credentialsFile);'
    ].join('\n')], {
      cwd: dir,
      env: { ...process.env, MC_CREDENTIALS_FILE: '.mc-auth.json' },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, path.join(ROOT, '.mc-auth.json'));
    assert.equal(path.isAbsolute(result.stdout), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an absolute credentials file is left alone', () => {
  const target = path.join(os.tmpdir(), 'elsewhere-auth.json');
  const result = spawnSync(process.execPath, ['-e', [
    'const { config } = require(' + JSON.stringify(path.join(ROOT, 'src', 'config.js')) + ');',
    'process.stdout.write(config.server.credentialsFile);'
  ].join('\n')], {
    cwd: os.tmpdir(),
    env: { ...process.env, MC_CREDENTIALS_FILE: target },
    encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, target);
});

test('PVP_ENABLED wins and the legacy mixed-case name is still honoured', () => {
  const read = (extra) => {
    const result = spawnSync(process.execPath, ['-e', [
      'const { config } = require(' + JSON.stringify(path.join(ROOT, 'src', 'config.js')) + ');',
      'process.stdout.write(JSON.stringify({ pvp: config.autonomy.pvp, log: process.env.NODE_DEBUG || "" }));'
    ].join('\n')], {
      env: { ...process.env, ...extra },
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(read({ PVP_ENABLED: 'false', PvP_ENABLED: 'true' }).pvp, false);
  assert.equal(read({ PVP_ENABLED: 'true' }).pvp, true);
  assert.equal(read({ PvP_ENABLED: 'false' }).pvp, false, 'legacy name still works');
});
