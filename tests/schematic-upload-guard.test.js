'use strict';

/**
 * BUG-05: uploaded schematics are a trust boundary. The filename is a label,
 * reimport may only read from the catalogue directory, and a native JSON
 * upload must survive the global JSON parser.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { CustomSchematicStore } = require('../src/building/customLibrary');
const { createRuntime } = require('./support/fleet');
const { createDashboard } = require('../src/dashboard/server');

const NATIVE = JSON.stringify({
  name: 'Uploaded Hut',
  palette: ['minecraft:stone'],
  blocks: [[0, 0, 0, 0]],
  dimensions: { width: 1, height: 1, length: 1 }
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cb-upload-'));
}

function request(port, requestPath, { method = 'GET', payload = null, contentType = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (payload !== null) {
      headers['Content-Type'] = contentType || 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('a traversal filename is refused and nothing is written outside the catalogue', () => {
  const dir = tempDir();
  const outside = path.join(dir, '..', 'escaped.schem');
  try {
    const store = new CustomSchematicStore({ dir, watch: false });
    for (const filename of ['../../escaped.schem', '/etc/passwd', 'a/b.schem', '..\\..\\x.schem']) {
      const result = store.importFile(Buffer.from(NATIVE), { filename, persistFile: true });
      assert.equal(result.ok, false, `refused ${filename}`);
      assert.match(result.error, /invalid file name/);
    }
    assert.equal(store.count, 0);
    assert.equal(fs.existsSync(outside), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an uploaded schematic is stored in the catalogue and can be reimported', () => {
  const dir = tempDir();
  try {
    const store = new CustomSchematicStore({ dir, watch: false });
    const result = store.importFile(Buffer.from(NATIVE), {
      filename: 'hut.json', name: 'Uploaded Hut', source: 'upload', persistFile: true
    });
    assert.equal(result.ok, true);
    const entry = result.entry;
    assert.equal(entry.file, `${entry.id}.json`);
    assert.ok(fs.existsSync(path.join(dir, entry.file)), 'the bytes are on disk inside the catalogue');

    const reimported = store.reimport(entry.id);
    assert.equal(reimported.ok, true);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, entry.file), 'utf8'))).length > 0, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an in-memory entry without a stored file reports that clearly instead of reading a look-alike', () => {
  const dir = tempDir();
  try {
    // A folder file with the same name as the uploaded entry must never be read.
    fs.writeFileSync(path.join(dir, 'lookalike.json'), NATIVE);
    const store = new CustomSchematicStore({ dir, watch: false });
    const result = store.importFile(Buffer.from(NATIVE), { filename: 'lookalike.json', source: 'upload' });
    assert.equal(result.ok, true);
    assert.equal(result.entry.file, null);
    const reimported = store.reimport(result.entry.id);
    assert.equal(reimported.ok, false);
    assert.match(reimported.error, /no source file in the catalogue|not inside/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reimport refuses a tampered path that escapes the catalogue', () => {
  const dir = tempDir();
  const secret = path.join(dir, '..', 'outside-secret.json');
  try {
    fs.writeFileSync(secret, NATIVE);
    const store = new CustomSchematicStore({ dir, watch: false });
    const result = store.importFile(Buffer.from(NATIVE), { filename: 'hut.json', persistFile: true });
    assert.equal(result.ok, true);
    result.entry.file = '../outside-secret.json';
    const reimported = store.reimport(result.entry.id);
    assert.equal(reimported.ok, false);
    assert.match(reimported.error, /not inside the schematic catalogue/);
  } finally {
    fs.rmSync(secret, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the folder scan still imports plain files and records their basename', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'scanned.json'), NATIVE);
    const store = new CustomSchematicStore({ dir, watch: false });
    const scan = store.scan({ persist: true });
    assert.equal(scan.imported, 1);
    const entry = store.list()[0];
    assert.equal(entry.file, 'scanned.json');
    assert.equal(store.reimport(entry.id).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a native JSON upload reaches express.raw instead of the JSON parser', async () => {
  const dir = tempDir();
  const runtime = await createRuntime({ simulate: true, dashboard: false });
  const store = new CustomSchematicStore({ dir, watch: false });
  const library = runtime.services.library;
  const previous = library.customStore;
  Object.defineProperty(library, 'customStore', { value: store, configurable: true, writable: true });
  const dash = createDashboard(runtime.services, { port: 0, host: '127.0.0.1' });
  try {
    const { port } = await dash.start();
    const uploaded = await request(port, '/api/schematics/upload?filename=hut.json&name=Uploaded%20Hut', {
      method: 'POST', payload: NATIVE, contentType: 'application/json'
    });
    assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
    assert.equal(uploaded.json.ok, true);
    assert.ok(fs.existsSync(path.join(dir, uploaded.json.entry.file)));

    const traversal = await request(port, '/api/schematics/upload?filename=../../evil.json', {
      method: 'POST', payload: NATIVE, contentType: 'application/json'
    });
    assert.equal(traversal.status, 400);
    assert.equal(traversal.json.code, 'BAD_FILENAME');

    const reimport = await request(port, `/api/schematics/${uploaded.json.entry.id}/reimport`, {
      method: 'POST', payload: '{}'
    });
    assert.equal(reimport.status, 200, JSON.stringify(reimport.json));
  } finally {
    await dash.stop();
    Object.defineProperty(library, 'customStore', { value: previous, configurable: true, writable: true });
    fs.rmSync(dir, { recursive: true, force: true });
    await runtime.shutdown('schematic-upload-guard');
  }
});
