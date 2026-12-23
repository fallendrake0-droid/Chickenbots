'use strict';

/**
 * BUG-18: a restored project's `paused` flag must agree with its status.
 * BUG-19: two saves must never share a temp file.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { ConstructionManager, STATUS } = require('../src/construction/manager');
const { SchematicLibrary } = require('../src/schematics/library');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cb-persist-'));
}

function manager(persistPath) {
  const library = new SchematicLibrary();
  return new ConstructionManager({
    library,
    bots: [],
    world: null,
    taskBoard: null,
    ledger: null,
    home: { x: 0, y: 64, z: 0 },
    persistPath
  });
}

test('a BUILDING project reloads as paused with a paused status', () => {
  const dir = tempDir();
  try {
    const persistPath = path.join(dir, 'construction.json');
    const library = new SchematicLibrary();
    const design = library.get('0001_beginner_shelter');
    fs.writeFileSync(persistPath, JSON.stringify({
      version: 1,
      activeId: 'project-1',
      projects: [{
        id: 'project-1', schematicId: design.id, status: STATUS.BUILDING, paused: false,
        origin: { x: 0, y: 64, z: 0 }, buildPhases: [], history: []
      }]
    }));

    const restored = manager(persistPath);
    const project = restored.activeProject();
    assert.equal(project.status, STATUS.PAUSED);
    assert.equal(project.paused, true, 'paused and status must agree');
    assert.equal(restored.resume().ok, true);
    assert.equal(restored.activeProject().paused, false, 'resume clears both');
    assert.notEqual(restored.activeProject().status, STATUS.PAUSED);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a COMPLETE project is not turned into a paused one', () => {
  const dir = tempDir();
  try {
    const persistPath = path.join(dir, 'construction.json');
    fs.writeFileSync(persistPath, JSON.stringify({
      version: 1,
      activeId: null,
      projects: [{ id: 'project-1', schematicId: 'x', status: STATUS.COMPLETE, paused: false, buildPhases: [], history: [] }]
    }));
    const restored = manager(persistPath);
    const project = restored.projects.get('project-1');
    assert.equal(project.status, STATUS.COMPLETE);
    assert.equal(project.paused, false, 'a finished project is not paused');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent saves never leave a truncated or shared temp file', async () => {
  const dir = tempDir();
  const persistPath = path.join(dir, 'construction.json');
  const modulePath = path.join(__dirname, '..', 'src', 'construction', 'manager.js');
  const libraryPath = path.join(__dirname, '..', 'src', 'schematics', 'library.js');
  const script = `
    const fs = require('fs');
    const { ConstructionManager } = require(${JSON.stringify(modulePath)});
    const { SchematicLibrary } = require(${JSON.stringify(libraryPath)});
    const library = new SchematicLibrary();
    const manager = new ConstructionManager({ library, bots: [], world: null, taskBoard: null, ledger: null, home: { x: 0, y: 64, z: 0 }, persistPath: ${JSON.stringify(persistPath)} });
    for (let i = 0; i < 40; i++) {
      manager.createProject({ schematicId: '0001_beginner_shelter', origin: { x: 0, y: 64, z: 0 }, name: 'race-' + process.pid + '-' + i });
    }
  `;
  try {
    const run = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${stderr}`))));
    });
    await Promise.all([run(), run(), run()]);
    const parsed = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
    assert.ok(Array.isArray(parsed.projects), 'the state file is valid JSON');
    assert.ok(parsed.projects.length >= 1);
    const leftovers = fs.readdirSync(dir).filter((name) => name.includes('.tmp'));
    assert.deepEqual(leftovers, [], 'no temp file is left behind');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
