'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Write-then-rename so a reader never sees a half-written JSON file.
 *
 * The temp name is unique per process *and* per call: a fixed `.tmp` suffix let
 * two writers (a CLI plus a simulation, or a concurrent test) rename each
 * other's partial file into place.
 */
let sequence = 0;

function tempName(file) {
  sequence = (sequence + 1) % 1e9;
  return `${file}.${process.pid}.${Date.now().toString(36)}.${sequence.toString(36)}.tmp`;
}

function atomicWriteFileSync(file, data, { encoding = 'utf8', fsync = true } = {}) {
  const target = path.resolve(String(file));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = tempName(target);
  let fd = null;
  try {
    fd = fs.openSync(temp, 'wx');
    fs.writeFileSync(fd, data, { encoding });
    // A rename can survive a crash while the data is still in the page cache;
    // fsync makes "the file exists" mean "the bytes are on disk".
    if (fsync) { try { fs.fsyncSync(fd); } catch (_) { /* unsupported on some filesystems */ } }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* already closed */ } }
  }
  try {
    fs.renameSync(temp, target);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch (_) { /* best effort */ }
    throw err;
  }
  return target;
}

module.exports = { atomicWriteFileSync, tempName };
