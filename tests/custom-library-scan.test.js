'use strict';

/**
 * BUG-12: a folder scan must describe the folder, not the history of scans.
 * Duplicate counts stay stable, deleted files leave the catalogue, and forced
 * re-imports never collide.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CustomSchematicStore } = require('../src/building/customLibrary');

function schematic(name, blocks = [[0, 0, 0, 0]], dimensions = { width: 1, height: 1, length: 1 }) {
  return JSON.stringify({ name, palette: ['minecraft:stone'], blocks, dimensions });
}

const WIDE = { width: 2, height: 1, length: 1 };
const WIDE_BLOCKS = [[0, 0, 0, 0], [1, 0, 0, 0]];

function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-scan-'));
  try {
    return fn(dir, new CustomSchematicStore({ dir, watch: false }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('three forced scans leave the duplicate counters stable', () => {
  withStore((dir, store) => {
    fs.writeFileSync(path.join(dir, 'hut.json'), schematic('Hut'));
    fs.writeFileSync(path.join(dir, 'hut-copy.json'), schematic('Hut'));
    for (let pass = 0; pass < 3; pass++) {
      store.scan({ force: true, persist: false });
      const summary = store.statsSummary();
      assert.equal(summary.contentDuplicates, 1, `pass ${pass}`);
      assert.equal(summary.duplicates, 1, `pass ${pass}`);
      assert.equal(summary.duplicateFiles, 1, `pass ${pass}`);
      assert.equal(summary.count, 1, `pass ${pass}: one unique schematic`);
    }
  });
});

test('a file deleted from the folder is pruned with its cache', () => {
  withStore((dir, store) => {
    fs.writeFileSync(path.join(dir, 'keep.json'), schematic('Keep'));
    fs.writeFileSync(path.join(dir, 'drop.json'), schematic('Drop', WIDE_BLOCKS, WIDE));
    store.scan({ persist: false });
    assert.equal(store.count, 2);
    const dropped = store.list().find((entry) => entry.file === 'drop.json');

    fs.unlinkSync(path.join(dir, 'drop.json'));
    const result = store.scan({ persist: false });
    assert.equal(result.pruned, 1);
    assert.equal(store.count, 1);
    assert.equal(store.get(dropped.id), null);
    assert.equal(fs.existsSync(dropped.cachePath), false, 'the cache goes with the entry');
    assert.equal(store.statsSummary().missing, 1);
  });
});

test('a forced triple import of the same name yields three distinct entries', () => {
  withStore((dir, store) => {
    const body = schematic('Tower');
    const ids = [];
    for (let i = 0; i < 3; i++) {
      // Different block data each time, so only the name collides.
      const blocks = i === 0 ? [[0, 0, 0, 0]] : [[0, 0, 0, 0], [i, 0, 0, 0]];
      const dimensions = i === 0 ? undefined : { width: i + 1, height: 1, length: 1 };
      const result = store.importFile(Buffer.from(schematic('Tower', blocks, dimensions || { width: 1, height: 1, length: 1 })), {
        filename: 'tower.json', name: 'Tower', force: true
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      ids.push(result.entry.id);
    }
    assert.equal(new Set(ids).size, 3, ids.join(', '));
    assert.equal(store.count, 3);
    // Every entry survived: an id collision must never overwrite an earlier import.
    for (const id of ids) assert.ok(store.get(id), `entry ${id} is still addressable`);
    assert.equal(store.stats.uploadRejected >= 0, true);
    assert.equal(store.stats.scanRejected, 0, 'uploads never inflate the scan counter');
  });
});

test('scan and upload rejections are counted separately', () => {
  withStore((dir, store) => {
    fs.writeFileSync(path.join(dir, 'broken.json'), '{"not":"a schematic"}');
    const scan = store.scan({ persist: false });
    assert.equal(scan.rejected, 1);
    assert.equal(store.stats.scanRejected, 1);
    assert.equal(store.stats.uploadRejected, 0);

    const upload = store.importFile(Buffer.from('{"nope":true}'), { filename: 'upload.json', persistFile: true });
    assert.equal(upload.ok, false);
    assert.equal(store.stats.uploadRejected, 1);
    assert.equal(store.stats.scanRejected, 1);
  });
});
