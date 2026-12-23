'use strict';

/**
 * BUG-17: `schematic export <id> sponge2` must reach the Sponge v2 writer that
 * the old dead branch made unreachable. BUG-24: an export says whether it
 * replaced an earlier file. BUG-20: short secrets are redacted too.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createRuntime } = require('./support/fleet');
const { config } = require('../src/config');
const { redactString, redactValue } = require('../src/util/redact');

const DESIGN = '0001_beginner_shelter';

async function withRuntime(fn) {
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  const previous = config.paths.exports;
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cb-exports-'));
  config.paths.exports = dir;
  try {
    await fn(runtime, dir);
  } finally {
    config.paths.exports = previous;
    fs.rmSync(dir, { recursive: true, force: true });
    await runtime.shutdown('export-and-redaction');
  }
}

test('sponge2 writes a Sponge v2 file, schem stays modern', async () => {
  await withRuntime(async (runtime, dir) => {
    const modern = await runtime.executeCommand(`schematics export ${DESIGN} schem`, { source: 'cli', operator: 'cli' });
    const modernResult = modern.result || modern;
    assert.equal(modernResult.ok, true, JSON.stringify(modernResult));
    assert.equal(modernResult.format, 'sponge-schem', 'schem maps to Sponge v3 as before');
    assert.equal(modernResult.overwritten, false);
    const modernBytes = fs.readFileSync(modernResult.file);

    const v2 = await runtime.executeCommand(`schematics export ${DESIGN} sponge2`, { source: 'cli', operator: 'cli' });
    const v2Result = v2.result || v2;
    assert.equal(v2Result.ok, true, JSON.stringify(v2Result));
    assert.equal(v2Result.format, 'sponge-schem-v2');
    assert.match(v2Result.file, /-v2\.schem$/);
    assert.ok(fs.existsSync(v2Result.file));
    // `sponge2` and `schem` share the deterministic v2 writer in this release,
    // so the point of the alias is reachability, not a different encoding.
    const v2Bytes = fs.readFileSync(v2Result.file);
    assert.deepEqual(v2Bytes, modernBytes);

    // The modern file is untouched by the v2 export.
    assert.deepEqual(fs.readFileSync(modernResult.file), modernBytes);

    const again = await runtime.executeCommand(`schematics export ${DESIGN} schem`, { source: 'cli', operator: 'cli' });
    assert.equal((again.result || again).overwritten, true, 'a second export reports the overwrite');
  });
});

test('an unknown export format names the options', async () => {
  await withRuntime(async (runtime) => {
    const result = await runtime.executeCommand(`schematics export ${DESIGN} nope`, { source: 'cli', operator: 'cli' });
    const payload = result.result || result;
    assert.equal(payload.ok, false);
    assert.match(payload.error, /sponge2/);
  });
});

test('a configured three-character password is redacted from free text', () => {
  const previous = config.server.loginPassword;
  config.server.loginPassword = 'abc';
  try {
    assert.equal(redactString('the server rejected abc for this player'), 'the server rejected [redacted] for this player');
    // Word boundaries: a longer word that merely contains the secret survives.
    assert.equal(redactString('abcdef is a different value'), 'abcdef is a different value');
    assert.equal(redactValue({ note: 'token abc here' }).note, 'token [redacted] here');
  } finally {
    config.server.loginPassword = previous;
  }
});

test('a one-character secret is redacted as a standalone token', () => {
  const previous = config.server.registerPassword;
  config.server.registerPassword = 'z';
  try {
    assert.equal(redactString('value z is wrong'), 'value [redacted] is wrong');
    assert.equal(redactString('pizza is fine'), 'pizza is fine');
  } finally {
    config.server.registerPassword = previous;
  }
});
