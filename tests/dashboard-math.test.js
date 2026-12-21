'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { worldSnapshot } = require('../src/dashboard/worldView');

const PUBLIC_JS = path.join(__dirname, '..', 'src', 'dashboard', 'public', 'js');

async function loadModule(file, replacements = {}) {
  let source = fs.readFileSync(file, 'utf8');
  for (const [from, to] of Object.entries(replacements)) source = source.split(from).join(to);
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
}

async function loadMath() {
  return loadModule(path.join(PUBLIC_JS, 'math3d.js'));
}

async function loadViewerMath() {
  const mathSource = fs.readFileSync(path.join(PUBLIC_JS, 'math3d.js'), 'utf8');
  const mathUrl = `data:text/javascript;base64,${Buffer.from(mathSource).toString('base64')}`;
  return loadModule(path.join(PUBLIC_JS, 'viewerMath.js'), {
    "from './math3d.js'": `from ${JSON.stringify(mathUrl)}`
  });
}

async function loadViewerGeometry() {
  const mathSource = fs.readFileSync(path.join(PUBLIC_JS, 'math3d.js'), 'utf8');
  const mathUrl = `data:text/javascript;base64,${Buffer.from(mathSource).toString('base64')}`;
  const viewerMathSource = fs.readFileSync(path.join(PUBLIC_JS, 'viewerMath.js'), 'utf8')
    .split("from './math3d.js'").join(`from ${JSON.stringify(mathUrl)}`);
  const viewerMathUrl = `data:text/javascript;base64,${Buffer.from(viewerMathSource).toString('base64')}`;
  return loadModule(path.join(PUBLIC_JS, 'viewerGeometry.js'), {
    "from './viewerMath.js'": `from ${JSON.stringify(viewerMathUrl)}`
  });
}

test('column-major multiply keeps the camera target in front of the camera', async () => {
  const { mat4Identity, perspective, lookAt, multiply, project } = await loadMath();
  const target = [0, 70, 0];
  const yaw = -0.7;
  const pitch = 0.62;
  const distance = 58;
  const cp = Math.cos(pitch);
  const eye = [
    target[0] + Math.cos(yaw) * cp * distance,
    target[1] + Math.sin(pitch) * distance,
    target[2] + Math.sin(yaw) * cp * distance
  ];
  const projection = perspective(mat4Identity(), 55 * Math.PI / 180, 1.5, 0.1, 600);
  const view = lookAt(mat4Identity(), eye, target, [0, 1, 0]);
  const viewProj = multiply(mat4Identity(), projection, view);

  const projected = project(viewProj, target);
  assert.ok(projected, 'camera target must project in front of the camera');
  assert.ok(Math.abs(projected[0]) < 0.001, `target x should be centred, got ${projected[0]}`);
  assert.ok(Math.abs(projected[1]) < 0.001, `target y should be centred, got ${projected[1]}`);
  assert.ok(projected[2] > 0 && projected[2] < 1.01, `target depth should be in the frustum, got ${projected[2]}`);

  const offset = project(viewProj, [20, 66, 20]);
  assert.ok(offset, 'terrain near the target must be visible');
  assert.ok(Math.abs(offset[0]) < 1 && Math.abs(offset[1]) < 1, 'nearby terrain must fall inside NDC');
});

test('identity and translation matrices compose in the expected order', async () => {
  const { mat4Identity, multiply, project } = await loadMath();
  const identity = mat4Identity();
  const translation = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1]);
  const combined = multiply(new Float32Array(16), identity, translation);
  assert.ok(combined.every((value, index) => Math.abs(value - translation[index]) < 1e-6));
  const point = project(combined, [0, 0, -10]);
  assert.ok(point);
  assert.ok(Math.abs(point[0] - 10) < 1e-6, 'x=0 translated by +10 must land at x=10');
  assert.ok(Math.abs(point[2] - (-10)) < 1e-6, 'the same translation must leave z unchanged');
});

test('real surface snapshot columns project into the visible frustum', async () => {
  const { mat4Identity, perspective, lookAt, multiply, project } = await loadMath();
  const world = new MockWorld({ seed: 'projection-test' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const snap = await worldSnapshot({ mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true } }, { bot: bot.name, radius: 12 });
  const target = [0, snap.center.y, 0];
  const yaw = -0.7;
  const pitch = 0.62;
  const distance = Math.max(20, Math.min(180, snap.radius * 2.4));
  const cp = Math.cos(pitch);
  const eye = [
    target[0] + Math.cos(yaw) * cp * distance,
    target[1] + Math.sin(pitch) * distance,
    target[2] + Math.sin(yaw) * cp * distance
  ];
  const viewProj = multiply(
    mat4Identity(),
    perspective(mat4Identity(), 55 * Math.PI / 180, 1.5, 0.1, 600),
    lookAt(mat4Identity(), eye, target, [0, 1, 0])
  );
  let visible = 0;
  for (const column of snap.columns) {
    const point = project(viewProj, [column[0], column[2] + 1, column[1]]);
    if (point && Math.abs(point[0]) <= 1 && Math.abs(point[1]) <= 1) visible++;
  }
  assert.ok(snap.columns.length > 400, `expected a full snapshot, got ${snap.columns.length} columns`);
  assert.ok(visible > snap.columns.length * 0.7, `only ${visible}/${snap.columns.length} terrain columns were visible`);
});

test('camera eye, orbit, pan and zoom are mathematically consistent', async () => {
  const { DEFAULT_CAMERA, cloneCamera, cameraEye, orbitCamera, panCamera, zoomCamera, clampPitch, PITCH_MIN, PITCH_MAX, ZOOM_MIN, ZOOM_MAX } = await loadViewerMath();
  const base = cloneCamera(DEFAULT_CAMERA);
  const eye = cameraEye(base);
  assert.ok(eye[1] > base.target[1], 'positive pitch puts the eye above the target');
  assert.ok(Math.abs(Math.hypot(eye[0] - base.target[0], eye[2] - base.target[2]) - Math.cos(base.pitch) * base.distance) < 1e-6);

  const orbited = orbitCamera(base, 100, 1000);
  assert.ok(orbited.yaw < base.yaw, 'dragging right decreases yaw in this convention');
  assert.equal(orbited.pitch, PITCH_MAX);
  assert.equal(clampPitch(-5), PITCH_MIN);

  const panned = panCamera(base, 20, 0, 1);
  const right = [Math.sin(base.yaw), 0, -Math.cos(base.yaw)];
  const beforeDistance = Math.hypot(base.target[0] - eye[0], base.target[2] - eye[2]);
  const afterDistance = Math.hypot(panned.target[0] - eye[0], panned.target[2] - eye[2]);
  assert.notEqual(afterDistance.toFixed(3), beforeDistance.toFixed(3), 'panning must move the target');
  assert.ok(Math.abs((panned.target[0] - base.target[0]) + right[0] * 20) < 1e-6, 'screen-right drag moves the target left along camera right');

  assert.equal(zoomCamera(base, 0.0001).distance, ZOOM_MIN);
  assert.equal(zoomCamera(base, 10000).distance, ZOOM_MAX);
});

test('fitDistance scales with radius, FOV and aspect ratio', async () => {
  const { fitDistance } = await loadViewerMath();
  const small = fitDistance(8, (55 * Math.PI) / 180, 1.7);
  const large = fitDistance(32, (55 * Math.PI) / 180, 1.7);
  assert.ok(small > 8, 'a fitted camera must sit outside the terrain sphere');
  assert.ok(large > small * 3);
  assert.ok(fitDistance(20, (55 * Math.PI) / 180, 0.6) > fitDistance(20, (55 * Math.PI) / 180, 2.2), 'a narrow viewport needs more distance');
});

test('view projection centres the target and extracts a usable frustum', async () => {
  const { DEFAULT_CAMERA, cloneCamera, viewProjection, frustumPlanes, sphereVisible, aabbVisible, projectPoint } = await loadViewerMath();
  const camera = cloneCamera(DEFAULT_CAMERA);
  const { viewProj } = viewProjection(camera, 1.5, (55 * Math.PI) / 180, 0.1, 900);
  const centre = projectPoint(viewProj, camera.target);
  assert.ok(centre);
  assert.ok(Math.abs(centre[0]) < 1e-5 && Math.abs(centre[1]) < 1e-5);
  assert.ok(centre[2] > 0 && centre[2] < 1);

  const planes = frustumPlanes(viewProj);
  assert.equal(planes.length, 6);
  for (const plane of planes) {
    assert.ok(Math.abs(Math.hypot(plane[0], plane[1], plane[2]) - 1) < 1e-5, 'frustum normals must be normalised');
  }
  assert.equal(sphereVisible(planes, camera.target, 1), true, 'the target must be inside the frustum');
  assert.equal(sphereVisible(planes, [camera.target[0], camera.target[1], camera.target[2] - 5000], 1), false, 'terrain far behind the camera must be culled');
  assert.equal(aabbVisible(planes, [camera.target[0] - 2, camera.target[1] - 2, camera.target[2] - 2], [camera.target[0] + 2, camera.target[1] + 2, camera.target[2] + 2]), true);
});

test('presets, shortest-path interpolation and chunk keys are deterministic', async () => {
  const { DEFAULT_CAMERA, cloneCamera, presetCamera, lerpCamera, sameCamera, chunkKeyFor, PITCH_MAX } = await loadViewerMath();
  const base = cloneCamera(DEFAULT_CAMERA);
  assert.equal(presetCamera('top', base).pitch, PITCH_MAX);
  assert.equal(presetCamera('north', base).yaw, Math.PI / 2);
  assert.equal(presetCamera('angled', base).yaw, DEFAULT_CAMERA.yaw);
  assert.equal(presetCamera('fit', base, 123).distance, 123);

  const current = { yaw: 3.1, pitch: 0.5, distance: 20, target: [0, 0, 0] };
  const goal = { yaw: -3.1, pitch: 0.7, distance: 40, target: [10, 0, -10] };
  const half = lerpCamera(current, goal, 0.5);
  assert.ok(Math.abs(half.yaw) > 3.1, 'yaw must cross the wrap-around boundary by the short path');
  assert.ok(sameCamera(lerpCamera(current, current, 1), current));
  assert.equal(chunkKeyFor(-0.1, -0.1), '-1,-1');
  assert.equal(chunkKeyFor(0, 15.9), '0,0');
  assert.equal(chunkKeyFor(16, -1), '1,-1');
});


test('terrain geometry is grouped per chunk and uses only snapshot blocks', async () => {
  const geometry = await loadViewerGeometry();
  const world = new MockWorld({ seed: 'geometry-test' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const snap = await worldSnapshot({ mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true } }, { bot: bot.name, radius: 10, height: 24 });
  const built = geometry.buildTerrainGeometry(snap, geometry.paletteColors(snap.palette));
  assert.ok(built.chunks >= 1, 'a real snapshot must produce at least one chunk group');
  assert.equal(built.chunks, built.groups.size);
  assert.ok(built.vertices > snap.columns.length, 'surface columns need a top plus visible side vertices');
  assert.equal(built.triangles * 3, built.vertices, 'every triangle owns three vertices');
  for (const [key, vertices] of built.groups) {
    assert.match(key, /^-?\d+,-?\d+$/);
    assert.equal(vertices.length % geometry.STRIDE, 0);
  }
  // Every surface top sits one block above the observed block Y.
  const topYs = [...built.groups.values()].flatMap((vertices) => {
    const out = [];
    for (let i = 1; i < vertices.length; i += geometry.STRIDE) out.push(vertices[i]);
    return out;
  });
  assert.ok(topYs.some((value) => Number.isFinite(value) && value > snap.baseY), 'geometry must retain absolute Y values');
});

test('voxel geometry turns only exposed face bits into vertices', async () => {
  const geometry = await loadViewerGeometry();
  const world = new MockWorld({ seed: 'voxel-geometry' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: 0, y: world.surfaceY(0, 0) + 1, z: 0 }, inventory: {} });
  const snap = await worldSnapshot({ mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true } }, { bot: bot.name, radius: 6, height: 12, mode: 'voxel' });
  assert.ok(snap.blocks.length > 0);
  const built = geometry.buildTerrainGeometry(snap, geometry.paletteColors(snap.palette));
  // Recompute the expected face count from the server's masks.
  const expectedFaces = snap.blocks.reduce((sum, block) => sum + [1, 2, 4, 8, 16, 32].filter((bit) => block[4] & bit).length, 0);
  assert.equal(snap.scan.faces, expectedFaces);
  assert.equal(built.vertices, expectedFaces * 6);
  assert.equal(built.triangles, expectedFaces * 2);
  const oneFace = [];
  geometry.pushMaskedCube(oneFace, 0, 64, 0, 4, [1, 1, 1]);
  assert.equal(oneFace.length, geometry.STRIDE * 6);
  assert.ok(oneFace[1] >= 65, 'a +Y face is drawn at the top of the block');
});

test('negative world coordinates stay in the correct negative chunk group', async () => {
  const geometry = await loadViewerGeometry();
  const world = new MockWorld({ seed: 'negative-geometry' });
  const bot = new MockBot({ name: 'Bobthechicken', world, position: { x: -20, y: world.surfaceY(-20, -20) + 1, z: -20 }, inventory: {} });
  const snap = await worldSnapshot({ mode: 'simulation', bots: new Map([[bot.name, bot]]), runtime: { simulate: true } }, { bot: bot.name, radius: 8, height: 16 });
  const built = geometry.buildTerrainGeometry(snap, geometry.paletteColors(snap.palette));
  const keys = [...built.groups.keys()];
  assert.ok(keys.some((key) => key.startsWith('-')), `expected negative chunk keys, got ${keys.join(' ')}`);
  assert.ok(built.groups.size >= 1);
});

test('entity geometry contains one body per bot and one per observed entity', async () => {
  const geometry = await loadViewerGeometry();
  const vertices = geometry.buildEntityGeometry({
    bots: [
      { name: 'a', position: [0, 64, 0], color: 0xff0000, selected: true },
      { name: 'b', position: [2, 64, 0], color: 0x00ff00, selected: false }
    ],
    entities: [
      { id: 1, name: 'zombie', position: [1, 64, 1], category: 'HOSTILE', hostile: true, color: 0xff00ff },
      { id: 2, name: 'cow', position: [3, 64, 3], category: 'PASSIVE', hostile: false, color: 0x00ffff }
    ]
  });
  // Two bot bodies + one selection marker + two entity bodies.
  assert.equal(vertices.length, geometry.STRIDE * 36 * 5);
  assert.ok(vertices.every((value) => Number.isFinite(value)));
});
