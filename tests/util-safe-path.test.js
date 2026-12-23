'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { sanitizeFilename, isUnsafeFilename, resolveInside, isInside } = require('../src/util/safePath');

test('upload names lose directories, controls and separators', () => {
  assert.equal(sanitizeFilename('../../.env'), 'env');
  assert.equal(sanitizeFilename('..\\..\\.mc-auth.json'), 'mc-auth.json');
  assert.equal(sanitizeFilename('my castle.schem'), 'my_castle.schem');
  assert.equal(sanitizeFilename('a\u0000b.schem'), 'ab.schem', 'control characters are removed, not the rest of the name');
  assert.equal(sanitizeFilename(''), 'file');
  assert.equal(sanitizeFilename('...'), 'file');
});

test('a traversal name is flagged instead of silently rewritten', () => {
  assert.equal(isUnsafeFilename('../../.env'), true);
  assert.equal(isUnsafeFilename('sub/dir.schem'), true);
  assert.equal(isUnsafeFilename('ok-name_1.schem'), false);
  assert.equal(isUnsafeFilename('my castle.schem'), true, 'a name that would be rewritten is reported');
});

test('resolveInside refuses anything outside the base directory', () => {
  const base = path.join(process.cwd(), 'tmp-catalogue');
  assert.equal(resolveInside(base, 'house.schem'), path.join(base, 'house.schem'));
  // A traversal is sanitised to a bare name, which then resolves inside.
  assert.equal(resolveInside(base, '../../.env'), path.join(base, 'env'));
  assert.equal(isInside(base, '../../etc/passwd'), true, 'traversal is neutralised, not resolved');
  assert.throws(() => resolveInside(base, ''), /empty file name/);
  assert.equal(isInside(base, ''), false, 'an empty name is never a valid path');
  // An absolute path is reduced to its basename, never used as-is.
  assert.equal(resolveInside(base, '/etc/passwd'), path.join(base, 'passwd'));
});
