'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { atomicWriteFileSync } = require('../src/util/atomicWrite');

test('atomic writes never leave partial JSON behind', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-atomic-'));
  const file = path.join(dir, 'state.json');
  atomicWriteFileSync(file, JSON.stringify({ a: 1 }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 1 });

  // Two writers in the same process use distinct temp names, so neither can
  // rename the other's partial file into place.
  atomicWriteFileSync(file, JSON.stringify({ a: 2, payload: 'x'.repeat(20000) }));
  atomicWriteFileSync(file, JSON.stringify({ a: 3 }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { a: 3 });
  const leftovers = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'temp files are cleaned up');
  fs.rmSync(dir, { recursive: true, force: true });
});
