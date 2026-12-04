/**
 * Chunked WebGL world renderer for the Live World page.
 *
 * Terrain arrives as a bounded observation from /api/world: either a surface
 * heightfield, or a voxel window with exposed faces. Meshes are grouped by
 * Minecraft chunk, uploaded once per terrain revision, and frustum-culled per
 * frame. A green/grey/red overlay never substitutes for missing terrain.
 */

import {
  DEFAULT_CAMERA, cloneCamera, orbitCamera, panCamera, zoomCamera,
  fitDistance, viewProjection, frustumPlanes, sphereVisible, projectPoint,
  presetCamera, lerpCamera, sameCamera
} from './viewerMath.js';
import {
  STRIDE, rgba, paletteColors, buildTerrainGeometry, buildEntityGeometry
} from './viewerGeometry.js';

const SKY = [0.40, 0.61, 0.80];
const FOV = (55 * Math.PI) / 180;

const VERT1 = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec3 aColor;
uniform mat4 uViewProj;
varying vec3 vNormal;
varying vec3 vColor;
varying vec3 vWorld;
void main() {
  vNormal = aNormal;
  vColor = aColor;
  vWorld = aPosition;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}`;

const FRAG1 = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vColor;
varying vec3 vWorld;
uniform vec3 uCamera;
uniform vec3 uSky;
uniform float uFogNear;
uniform float uFogFar;
void main() {
  vec3 n = normalize(vNormal);
  vec3 lightDir = normalize(vec3(0.45, 1.0, 0.3));
  float diffuse = max(dot(n, lightDir), 0.0);
  vec3 color = vColor * (0.54 + 0.46 * diffuse);
  float dist = distance(vWorld, uCamera);
  float fog = clamp((dist - uFogNear) / max(1.0, uFogFar - uFogNear), 0.0, 0.7);
  gl_FragColor = vec4(mix(color, uSky, fog), 1.0);
}`;

const VERT2 = `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec3 aColor;
uniform mat4 uViewProj;
out vec3 vNormal;
out vec3 vColor;
out vec3 vWorld;
void main() {
  vNormal = aNormal;
  vColor = aColor;
  vWorld = aPosition;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}`;

const FRAG2 = `#version 300 es
precision mediump float;
in vec3 vNormal;
in vec3 vColor;
in vec3 vWorld;
uniform vec3 uCamera;
uniform vec3 uSky;
uniform float uFogNear;
uniform float uFogFar;
out vec4 fragColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 lightDir = normalize(vec3(0.45, 1.0, 0.3));
  float diffuse = max(dot(n, lightDir), 0.0);
  vec3 color = vColor * (0.54 + 0.46 * diffuse);
  float dist = distance(vWorld, uCamera);
  float fog = clamp((dist - uFogNear) / max(1.0, uFogFar - uFogNear), 0.0, 0.7);
  fragColor = vec4(mix(color, uSky, fog), 1.0);
}`;

function createProgram(gl, vertexSource, fragmentSource) {
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`shader compile failed: ${log}`);
    }
    return shader;
  };
  const vs = compile(gl.VERTEX_SHADER, vertexSource);
  const fs = compile(gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`program link failed: ${log}`);
  }
  return program;
}

export function createWorldViewer({ canvas, overlay, onSelect = null, onStats = null, onNotice = null, onFollowChange = null } = {}) {
  if (!canvas) throw new Error('viewer requires a canvas');
  let gl = null;
  let glVersion = 0;
  let program = null;
  let locations = null;
  let mode = 'fallback';
  let data = null;
  let selected = null;
  let follow = true;
  let disposed = false;
  let raf = 0;
  let lastFrame = 0;
  let lastStatsAt = 0;
  let fps = 0;
  let frameMs = 0;
  let frames = 0;
  let frameWindowStart = 0;
  let contextLost = false;
  let terrainKey = null;
  let entityKey = null;
  let centreKey = null;
  let terrainMeshes = [];
  let entityMesh = null;
  let lastViewProj = null;
  let lastPickBots = [];
  let lastPickEntities = [];
  let cameras = { yaw: DEFAULT_CAMERA.yaw, pitch: DEFAULT_CAMERA.pitch, distance: DEFAULT_CAMERA.distance, target: [...DEFAULT_CAMERA.target] };
  let goal = cloneCamera(cameras);
  let viewport = { width: 1, height: 1, dpr: 1 };
  let overlayFlags = { labels: true, entities: true, health: true, tasks: false, grid: false, chunkBorders: true };
  let bgCtx = null;
  let lastRenderStats = { visibleChunks: 0, culled: 0, drawCalls: 0, triangles: 0 };
  const pointers = new Map();
  let pinch = null;
  let moved = 0;
  let resizing = null;
  let glListenersBound = false;

  const pointer = { dragging: false, panning: false, x: 0, y: 0 };

  function setNotice(message) {
    if (typeof onNotice === 'function') onNotice(message);
  }

  function fallbackContext() {
    if (!bgCtx) {
      try { bgCtx = canvas.getContext('2d'); } catch (_) { bgCtx = null; }
      if (!bgCtx && overlay) {
        try { bgCtx = overlay.getContext('2d'); } catch (_) { bgCtx = null; }
      }
    }
    return bgCtx;
  }

  function initialiseGL() {
    const options = { antialias: true, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: false };
    // WebGL2 first, with the matching GLSL 3.00 shaders. If the implementation
    // cannot provide it, WebGL1 is tried with GLSL 1.00. A failed compile never
    // leaves a half-bound program behind.
    try {
      gl = canvas.getContext('webgl2', options);
      if (gl) {
        program = createProgram(gl, VERT2, FRAG2);
        glVersion = 2;
      }
    } catch (_) {
      gl = null;
      program = null;
      glVersion = 0;
    }
    if (!gl) {
      try {
        gl = canvas.getContext('webgl', options) || canvas.getContext('experimental-webgl', options);
        if (gl) {
          program = createProgram(gl, VERT1, FRAG1);
          glVersion = 1;
        }
      } catch (_) {
        gl = null;
        program = null;
        glVersion = 0;
      }
    }
    if (!gl) {
      mode = 'fallback';
      return false;
    }
    mode = glVersion === 2 ? 'webgl2' : 'webgl1';
    locations = {
      aPosition: gl.getAttribLocation(program, 'aPosition'),
      aNormal: gl.getAttribLocation(program, 'aNormal'),
      aColor: gl.getAttribLocation(program, 'aColor'),
      uViewProj: gl.getUniformLocation(program, 'uViewProj'),
      uCamera: gl.getUniformLocation(program, 'uCamera'),
      uSky: gl.getUniformLocation(program, 'uSky'),
      uFogNear: gl.getUniformLocation(program, 'uFogNear'),
      uFogFar: gl.getUniformLocation(program, 'uFogFar')
    };
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.depthFunc(gl.LEQUAL);
    gl.clearColor(SKY[0] * 0.72, SKY[1] * 0.8, SKY[2] * 0.9, 1);
    if (!glListenersBound) {
      canvas.addEventListener('webglcontextlost', onContextLost);
      canvas.addEventListener('webglcontextrestored', onContextRestored);
      glListenersBound = true;
    }
    return true;
  }

  function releaseGL() {
    for (const mesh of terrainMeshes) {
      if (mesh.buffer && gl && !contextLost) gl.deleteBuffer(mesh.buffer);
    }
    terrainMeshes = [];
    if (entityMesh && entityMesh.buffer && gl && !contextLost) gl.deleteBuffer(entityMesh.buffer);
    entityMesh = null;
    if (program && gl && !contextLost) gl.deleteProgram(program);
    program = null;
    locations = null;
  }

  function onContextLost(event) {
    event.preventDefault();
    contextLost = true;
    terrainMeshes = [];
    entityMesh = null;
    program = null;
    gl = null;
    mode = 'fallback';
    setNotice('WebGL context lost. Waiting for the browser to restore it.');
  }

  function onContextRestored() {
    contextLost = false;
    try {
      if (initialiseGL()) {
        rebuildTerrain();
        rebuildEntities();
        setNotice('WebGL context restored.');
      }
    } catch (_) {
      mode = 'fallback';
      setNotice('WebGL context could not be restored; using the 2D fallback.');
    }
  }

  function resize() {
    if (!canvas.isConnected) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(1.5, window.devicePixelRatio || 1);
    const width = Math.max(1, Math.round((rect.width || 1) * dpr));
    const height = Math.max(1, Math.round((rect.height || 1) * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (overlay && (overlay.width !== width || overlay.height !== height)) {
      overlay.width = width;
      overlay.height = height;
    }
    viewport = { width: rect.width || 1, height: rect.height || 1, dpr };
    if (gl && !contextLost) gl.viewport(0, 0, width, height);
  }

  function makeMesh(vertices) {
    if (!vertices.length || !gl) return null;
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.STATIC_DRAW);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < vertices.length; i += STRIDE) {
      const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    return {
      buffer,
      count: vertices.length / STRIDE,
      center: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
      radius: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2
    };
  }

  function rebuildTerrain() {
    for (const mesh of terrainMeshes) if (mesh.buffer && gl && !contextLost) gl.deleteBuffer(mesh.buffer);
    terrainMeshes = [];
    if (!gl || !data) return;
    const built = buildTerrainGeometry(data, paletteColors(data.palette));
    for (const vertices of built.groups.values()) {
      const mesh = makeMesh(vertices);
      if (mesh) terrainMeshes.push(mesh);
    }
  }

  function rebuildEntities() {
    if (entityMesh && entityMesh.buffer && gl && !contextLost) gl.deleteBuffer(entityMesh.buffer);
    entityMesh = null;
    if (!gl || !data) return;
    entityMesh = makeMesh(buildEntityGeometry(data));
  }

  function clearTerrain() {
    for (const mesh of terrainMeshes) if (mesh.buffer && gl && !contextLost) gl.deleteBuffer(mesh.buffer);
    terrainMeshes = [];
    if (entityMesh && entityMesh.buffer && gl && !contextLost) gl.deleteBuffer(entityMesh.buffer);
    entityMesh = null;
    lastPickBots = [];
    lastPickEntities = [];
    terrainKey = null;
    entityKey = null;
    centreKey = null;
  }

  function currentCentre() {
    if (!data) return [0, 64, 0];
    const bounds = data.bounds || {};
    const fallback = Number(data.baseY) || Number(data.center && data.center.y) || 64;
    const minY = Number(bounds.minY), maxY = Number(bounds.maxY);
    return [0, Number.isFinite(minY) && Number.isFinite(maxY) ? (minY + maxY) / 2 : fallback, 0];
  }

  function defaultDistance() {
    const radius = Number(data && data.radius) || 20;
    return fitDistance(radius * 1.35, FOV, viewport.width / Math.max(1, viewport.height));
  }

  function resetGoal(instant = false) {
    const next = presetCamera('reset', cameras, defaultDistance());
    next.target = currentCentre();
    next.distance = defaultDistance();
    goal = next;
    if (instant) cameras = cloneCamera(goal);
    return goal;
  }

  function selectedBot() {
    return data && selected ? (data.bots || []).find((bot) => bot.name === selected) || null : null;
  }

  function clear() {
    clearTerrain();
    data = null;
    selected = null;
    lastViewProj = null;
    lastRenderStats = { drawCalls: 0, triangles: 0, culled: 0, visibleChunks: 0 };
    cameras = resetGoal(true);
    return null;
  }

  function setData(next) {
    if (!next || next.ok !== true) return data;
    const previousBot = data && data.bot;
    data = next;
    const nextTerrainKey = `${next.terrainRevision || next.revision}:${next.mode}:${next.bot}`;
    if (nextTerrainKey !== terrainKey) {
      terrainKey = nextTerrainKey;
      rebuildTerrain();
      rebuildEntities();
    }
    const nextEntityKey = `${next.revision}:${next.bot}`;
    if (nextEntityKey !== entityKey) {
      entityKey = nextEntityKey;
      rebuildEntities();
    }
    const nextCentreKey = `${next.bot}:${next.center.x}:${next.center.z}:${next.radius}:${next.mode}`;
    if (nextCentreKey !== centreKey) {
      centreKey = nextCentreKey;
      cameras = resetGoal(true);
    } else if (selected && follow) {
      const bot = selectedBot();
      if (bot && bot.position) goal.target = [bot.position[0], bot.position[1] + 1.5, bot.position[2]];
    }
    if (previousBot && previousBot !== next.bot && follow) {
      const bot = selectedBot();
      if (bot && bot.position) goal.target = [bot.position[0], bot.position[1] + 1.5, bot.position[2]];
    }
    return data;
  }

  function setSelected(name) {
    selected = name || null;
    if (data) {
      for (const bot of data.bots || []) bot.selected = bot.name === selected;
      rebuildEntities();
      if (follow) centreOnSelected(false);
    }
    return selected;
  }

  function setFollow(value) {
    follow = Boolean(value);
    if (follow) centreOnSelected(false);
    return follow;
  }

  // Any manual orbit/pan takes ownership away from follow mode. The page is
  // told once so its Follow button cannot keep claiming an active follow.
  function releaseFollow() {
    if (!follow) return;
    follow = false;
    if (typeof onFollowChange === 'function') onFollowChange(false);
  }

  function setOverlay(options = {}) {
    overlayFlags = { ...overlayFlags, ...options };
    return overlayFlags;
  }

  function centreOnSelected(announce = true) {
    const bot = selectedBot();
    if (!bot || !bot.position) {
      if (announce) setNotice('The selected bot is not on this map. It may be in another dimension, offline, or outside the observed radius.');
      return false;
    }
    goal.target = [bot.position[0], bot.position[1] + 1.5, bot.position[2]];
    return true;
  }

  function focusEntity(entity) {
    if (!entity || !entity.position) return false;
    goal.target = [entity.position[0], entity.position[1] + 1, entity.position[2]];
    return true;
  }

  function fitView() {
    if (!data) return cameras;
    const bounds = data.bounds || {};
    const extent = (from, to) => {
      const a = Number(from), b = Number(to);
      return Number.isFinite(a) && Number.isFinite(b) ? (b - a) / 2 : 0;
    };
    const radius = Math.max(
      Number(data.radius) || 20,
      Math.hypot(extent(bounds.minX, bounds.maxX), extent(bounds.minY, bounds.maxY), extent(bounds.minZ, bounds.maxZ))
    );
    goal = {
      ...goal,
      target: currentCentre(),
      distance: fitDistance(radius, FOV, viewport.width / Math.max(1, viewport.height))
    };
    return goal;
  }

  function resetCamera() {
    cameras = resetGoal(true);
    return cameras;
  }

  function preset(name) {
    if (!data && name !== 'reset') return cameras;
    const next = presetCamera(name, goal, defaultDistance());
    if (name === 'fit') return fitView();
    if (name === 'centre') { centreOnSelected(true); return goal; }
    if (name === 'reset') return resetCamera();
    goal = next;
    return goal;
  }

  function zoomBy(factor) {
    goal = zoomCamera(goal, factor);
    if (sameCamera(cameras, goal, 0.02)) cameras = cloneCamera(goal);
    return goal;
  }

  function panBy(dx, dy) {
    const worldPerPixel = (cameras.distance * 1.2) / Math.max(120, viewport.width);
    cameras = panCamera(cameras, dx, dy, worldPerPixel);
    goal = cloneCamera(cameras);
    return cameras;
  }

  function stepCamera(now, dt) {
    if (follow) {
      const bot = selectedBot();
      if (bot && bot.position) goal.target = [bot.position[0], bot.position[1] + 1.5, bot.position[2]];
    }
    if (!sameCamera(cameras, goal, 0.005)) {
      const alpha = 1 - Math.exp(-Math.max(0.001, dt) * 9);
      cameras = lerpCamera(cameras, goal, alpha);
    }
  }

  function renderGL() {
    if (!gl || !program) return;
    const aspect = viewport.width / Math.max(1, viewport.height);
    const projected = viewProjection(cameras, aspect, FOV, 0.1, 900);
    const viewProj = projected.viewProj;
    const eye = projected.eye;
    lastViewProj = viewProj;
    const planes = frustumPlanes(viewProj);
    gl.clearColor(SKY[0] * 0.72, SKY[1] * 0.8, SKY[2] * 0.9, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(program);
    gl.uniformMatrix4fv(locations.uViewProj, false, viewProj);
    gl.uniform3fv(locations.uCamera, new Float32Array(eye));
    gl.uniform3fv(locations.uSky, new Float32Array(SKY));
    gl.uniform1f(locations.uFogNear, cameras.distance * 0.95);
    gl.uniform1f(locations.uFogFar, cameras.distance * 2.9 + 80);
    let drawCalls = 0;
    let triangles = 0;
    let culled = 0;
    let visibleChunks = 0;
    for (const mesh of terrainMeshes) {
      if (mesh.radius > 0 && !sphereVisible(planes, mesh.center, mesh.radius + 0.75)) { culled += 1; continue; }
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.buffer);
      bindAttributes();
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
      drawCalls += 1;
      triangles += Math.round(mesh.count / 3);
      visibleChunks += 1;
    }
    if (entityMesh) {
      gl.bindBuffer(gl.ARRAY_BUFFER, entityMesh.buffer);
      bindAttributes();
      gl.drawArrays(gl.TRIANGLES, 0, entityMesh.count);
      drawCalls += 1;
      triangles += Math.round(entityMesh.count / 3);
    }
    lastPickBots = [];
    lastPickEntities = [];
    lastRenderStats = { drawCalls, triangles, culled, visibleChunks };
  }

  function bindAttributes() {
    gl.enableVertexAttribArray(locations.aPosition);
    gl.vertexAttribPointer(locations.aPosition, 3, gl.FLOAT, false, STRIDE * 4, 0);
    gl.enableVertexAttribArray(locations.aNormal);
    gl.vertexAttribPointer(locations.aNormal, 3, gl.FLOAT, false, STRIDE * 4, 12);
    gl.enableVertexAttribArray(locations.aColor);
    gl.vertexAttribPointer(locations.aColor, 3, gl.FLOAT, false, STRIDE * 4, 24);
  }

  function overlayContext() {
    if (!overlay) return null;
    try { return overlay.getContext('2d'); } catch (_) { return null; }
  }

  function projectToScreen(viewProj, point) {
    if (!viewProj || !point) return null;
    const projected = projectPoint(viewProj, point);
    if (!projected) return null;
    return [
      (projected[0] * 0.5 + 0.5) * viewport.width,
      (1 - (projected[1] * 0.5 + 0.5)) * viewport.height
    ];
  }

  function drawOverlay() {
    if (!overlayFlags.labels && !overlayFlags.entities && !overlayFlags.health && !overlayFlags.tasks && !overlayFlags.grid && !overlayFlags.chunkBorders) {
      const ctx = overlayContext();
      if (ctx) ctx.clearRect(0, 0, overlay.width, overlay.height);
      return;
    }
    const ctx = overlayContext();
    if (!ctx) return;
    const dpr = viewport.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewport.width, viewport.height);
    if (overlayFlags.chunkBorders && data) {
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 1;
      for (const chunk of data.chunks || []) {
        if (!chunk.loaded) continue;
        const x0 = chunk.x * 16 - data.center.x;
        const z0 = chunk.z * 16 - data.center.z;
        const y = Number(data.baseY) || 60;
        const pts = [
          [x0, y, z0], [x0 + 16, y, z0], [x0 + 16, y, z0 + 16], [x0, y, z0 + 16]
        ].map((point) => projectToScreen(lastViewProj, point));
        if (pts.some((point) => !point)) continue;
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
        ctx.closePath();
        ctx.stroke();
      }
    }
    if (overlayFlags.grid && data) {
      ctx.strokeStyle = 'rgba(255,255,255,0.10)';
      const y = Number(data.baseY) || 60;
      const extent = (Number(data.radius) || 20) + 8;
      for (let x = -extent; x <= extent; x += 8) {
        const a = projectToScreen(lastViewProj, [x, y, -extent]);
        const b = projectToScreen(lastViewProj, [x, y, extent]);
        if (a && b) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
      }
      for (let z = -extent; z <= extent; z += 8) {
        const a = projectToScreen(lastViewProj, [-extent, y, z]);
        const b = projectToScreen(lastViewProj, [extent, y, z]);
        if (a && b) { ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke(); }
      }
    }
    if (!data) return;
    ctx.textBaseline = 'alphabetic';
    for (const bot of data.bots || []) {
      if (!bot.position) continue;
      const screen = projectToScreen(lastViewProj, [bot.position[0], bot.position[1] + 1.9, bot.position[2]]);
      if (!screen) continue;
      if (screen[0] < -80 || screen[0] > viewport.width + 80 || screen[1] < -30 || screen[1] > viewport.height + 30) continue;
      lastPickBots.push({ kind: 'bot', name: bot.name, screen });
      if (overlayFlags.labels) {
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        const label = `${bot.name}${bot.status && bot.status !== 'LIVE' ? ` · ${bot.status}` : ''}`;
        const width = ctx.measureText(label).width + 12;
        const x = Math.max(2, Math.min(viewport.width - width - 2, screen[0] - width / 2));
        ctx.fillStyle = bot.selected ? 'rgba(255,224,102,0.94)' : 'rgba(15,23,42,0.78)';
        ctx.fillRect(x, screen[1] - 19, width, 17);
        ctx.fillStyle = bot.selected ? '#1f2937' : '#f8fafc';
        ctx.fillText(label, x + 6, screen[1] - 6);
      }
      if (overlayFlags.health && bot.health !== null && bot.health !== undefined) {
        const health = Math.max(0, Math.min(20, Number(bot.health)));
        ctx.fillStyle = 'rgba(15,23,42,0.7)';
        ctx.fillRect(screen[0] - 16, screen[1] + 1, 32, 3);
        ctx.fillStyle = health > 12 ? '#4ade80' : health > 6 ? '#fbbf24' : '#ef4444';
        ctx.fillRect(screen[0] - 16, screen[1] + 1, 32 * (health / 20), 3);
      }
      if (overlayFlags.tasks && bot.task) {
        const task = typeof bot.task === 'string' ? bot.task : `${bot.task.type || 'task'}${bot.task.label ? ` · ${bot.task.label}` : ''}`;
        ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
        const width = ctx.measureText(task).width + 8;
        const x = Math.max(2, Math.min(viewport.width - width - 2, screen[0] - width / 2));
        ctx.fillStyle = 'rgba(8,47,73,0.82)';
        ctx.fillRect(x, screen[1] + 6, width, 12);
        ctx.fillStyle = '#bae6fd';
        ctx.fillText(task, x + 4, screen[1] + 15);
      }
    }
    let labelled = 0;
    for (const entity of data.entities || []) {
      const screen = projectToScreen(lastViewProj, [entity.position[0], entity.position[1] + 1.2, entity.position[2]]);
      if (!screen) continue;
      lastPickEntities.push({ kind: 'entity', name: entity.name, id: entity.id, screen });
      if (!overlayFlags.entities || labelled >= 24) continue;
      if (screen[0] < 0 || screen[0] > viewport.width || screen[1] < 0 || screen[1] > viewport.height) continue;
      ctx.font = '10px system-ui, -apple-system, sans-serif';
      const text = entity.name;
      const width = ctx.measureText(text).width + 8;
      const x = Math.max(2, Math.min(viewport.width - width - 2, screen[0] - width / 2));
      ctx.fillStyle = entity.hostile ? 'rgba(127,29,29,0.86)' : entity.category === 'PLAYER' ? 'rgba(30,64,175,0.86)' : 'rgba(20,83,45,0.86)';
      ctx.fillRect(x, screen[1] - 13, width, 13);
      ctx.fillStyle = entity.hostile ? '#fee2e2' : '#f0fdf4';
      ctx.fillText(text, x + 4, screen[1] - 3);
      labelled += 1;
    }
  }

  function drawFallback() {
    const ctx = fallbackContext();
    if (!ctx) return;
    const width = viewport.width;
    const height = viewport.height;
    const dpr = viewport.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sky = ctx.createLinearGradient(0, 0, 0, height);
    sky.addColorStop(0, '#365a73');
    sky.addColorStop(1, '#9fb7ba');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, width, height);
    lastPickBots = [];
    lastPickEntities = [];
    if (!data) {
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.font = '13px system-ui, sans-serif';
      ctx.fillText('Waiting for a loaded world snapshot…', 18, 32);
      return;
    }
    const radius = Math.max(1, Number(data.radius) || 20);
    const scale = Math.min(width, height) / (radius * 2.25);
    const cx = width / 2;
    const cy = height / 2;
    const toScreen = (x, z) => [cx + (x - 0) * scale, cy + (z - 0) * scale];
    const columns = Array.isArray(data.columns) ? data.columns : [];
    for (const column of columns) {
      const [x, z, y, colorHex] = column;
      const [sx, sy] = toScreen(x, z);
      ctx.fillStyle = rgba(colorHex, 1);
      ctx.fillRect(sx - scale / 2, sy - scale / 2, Math.max(1, scale), Math.max(1, scale));
      const shadeAmount = Math.min(26, Math.max(-20, (Number(y) - (Number(data.baseY) || 60)) * 1.6));
      if (shadeAmount) {
        ctx.fillStyle = shadeAmount > 0 ? `rgba(255,255,255,${shadeAmount / 200})` : `rgba(0,0,0,${-shadeAmount / 200})`;
        ctx.fillRect(sx - scale / 2, sy - scale / 2, Math.max(1, scale), Math.max(1, scale));
      }
    }
    if (data.mode === 'voxel') {
      for (const block of data.blocks || []) {
        const [x, , z, paletteIndex] = block;
        const entry = (data.palette || []).find((item) => item.index === paletteIndex);
        const [sx, sy] = toScreen(x, z);
        ctx.fillStyle = rgba(entry ? entry.color : 0x888888, 0.9);
        ctx.fillRect(sx - scale / 2, sy - scale / 2, Math.max(1, scale), Math.max(1, scale));
      }
    }
    ctx.fillStyle = 'rgba(10,20,32,0.65)';
    for (const bot of data.bots || []) {
      if (!bot.position) { lastPickBots.push({ kind: 'bot', name: bot.name, screen: null }); continue; }
      const [sx, sy] = toScreen(bot.position[0], bot.position[2]);
      lastPickBots.push({ kind: 'bot', name: bot.name, screen: [sx, sy] });
      ctx.beginPath();
      ctx.fillStyle = rgba(bot.color, 1);
      ctx.arc(sx, sy, bot.selected ? 7 : 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = bot.selected ? '#ffe066' : 'rgba(255,255,255,0.8)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(bot.name, sx + 8, sy + 3);
    }
    for (const entity of data.entities || []) {
      if (!entity.position) continue;
      const [sx, sy] = toScreen(entity.position[0], entity.position[2]);
      lastPickEntities.push({ kind: 'entity', name: entity.name, id: entity.id, screen: [sx, sy] });
      ctx.beginPath();
      ctx.fillStyle = rgba(entity.color, 1);
      ctx.arc(sx, sy, entity.hostile ? 4 : 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = 'rgba(15,23,42,0.76)';
    ctx.fillRect(10, height - 30, 210, 20);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillText(`2D fallback · ${mode} · N ↑`, 18, height - 16);
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.beginPath();
    ctx.moveTo(width - 30, 22);
    ctx.lineTo(width - 30, 52);
    ctx.moveTo(width - 30, 22);
    ctx.lineTo(width - 36, 30);
    ctx.moveTo(width - 30, 22);
    ctx.lineTo(width - 24, 30);
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.fillText('N', width - 34, 66);
  }

  function frame(now) {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    if (now - lastFrame < 1000 / 30) return;
    const dt = Math.min(0.2, (now - lastFrame) / 1000 || 0.016);
    lastFrame = now;
    const started = performance.now();
    // Do not measure layout at 30 fps. ResizeObserver and the page's
    // post-morph resize() call keep the backing store current; calling
    // getBoundingClientRect() here forced a synchronous layout every frame.
    stepCamera(now, dt);
    if (mode !== 'fallback' && gl && !contextLost) {
      try {
        renderGL();
        drawOverlay();
      } catch (err) {
        mode = 'fallback';
        setNotice(`The WebGL renderer failed (${err.message}). Using the 2D fallback.`);
      }
    } else {
      drawFallback();
    }
    frameMs = frameMs ? (frameMs * 0.85 + (performance.now() - started) * 0.15) : (performance.now() - started);
    frames += 1;
    if (!frameWindowStart) frameWindowStart = now;
    if (now - frameWindowStart >= 1000) {
      fps = Math.round((frames * 1000) / (now - frameWindowStart));
      frames = 0;
      frameWindowStart = now;
    }
    if (onStats && now - lastStatsAt > 500) {
      lastStatsAt = now;
      const stats = lastRenderStats;
      onStats({
        fps, mode, frameMs: Number(frameMs.toFixed(1)),
        chunks: (data && data.chunks || []).length,
        visibleChunks: stats.visibleChunks,
        culled: stats.culled,
        columns: (data && data.columns || []).length,
        blocks: (data && data.blocks || []).length,
        entities: (data && data.entities || []).length,
        bots: (data && data.bots || []).length,
        drawCalls: stats.drawCalls,
        triangles: stats.triangles,
        dpr: viewport.dpr,
        camera: { yaw: Number(cameras.yaw.toFixed(3)), pitch: Number(cameras.pitch.toFixed(3)), distance: Math.round(cameras.distance) }
      });
    }
  }

  function pickAt(clientX, clientY, announce = true, includeTerrain = false) {
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best = null;
    const check = (entry, radius) => {
      if (!entry || !entry.screen) return;
      const distance = Math.hypot(entry.screen[0] - x, entry.screen[1] - y);
      if (distance < radius && (!best || distance < best.distance)) best = { ...entry, distance };
    };
    if (mode !== 'fallback' && lastViewProj) lastPickBots = (data && data.bots || []).filter((bot) => bot.position).map((bot) => ({
      kind: 'bot', name: bot.name, screen: projectToScreen(lastViewProj, [bot.position[0], bot.position[1] + 1, bot.position[2]])
    }));
    if (mode !== 'fallback' && lastViewProj) lastPickEntities = (data && data.entities || []).filter((entity) => entity.position).map((entity) => ({
      kind: 'entity', name: entity.name, id: entity.id, screen: projectToScreen(lastViewProj, [entity.position[0], entity.position[1] + 0.5, entity.position[2]])
    }));
    for (const entry of lastPickBots) check(entry, 30);
    if (!best) for (const entry of lastPickEntities) check(entry, 24);
    if (!best && includeTerrain && mode !== 'fallback' && lastViewProj) check(pickTerrain(x, y), 22);
    if (best && announce && onSelect) {
      const { distance: _distance, ...hit } = best;
      onSelect(hit);
    }
    return best;
  }

  /**
   * Pick an observed surface column or exposed voxel block from its projected
   * centre. This never looks up a block that is not already in the snapshot.
   */
  function pickTerrain(x, y) {
    if (!data) return null;
    const palette = new Map((data.palette || []).map((entry) => [entry.index, entry.name]));
    const center = data.center || { x: 0, z: 0 };
    const candidates = [];
    if (data.mode === 'voxel' && Array.isArray(data.blocks)) {
      for (const block of data.blocks) {
        const [dx, by, dz, paletteIndex, mask] = block;
        candidates.push({
          kind: 'block', name: palette.get(paletteIndex) || 'unknown', id: `${dx},${by},${dz}`,
          position: [center.x + dx, by, center.z + dz], local: [dx, by, dz],
          faces: [1, 2, 4, 8, 16, 32].filter((bit) => mask & bit).length,
          screen: projectToScreen(lastViewProj, [dx, by + 0.5, dz])
        });
      }
    } else if (Array.isArray(data.columns)) {
      for (const column of data.columns) {
        const [dx, dz, by, , paletteIndex] = column;
        candidates.push({
          kind: 'block', name: palette.get(paletteIndex) || 'unknown', id: `${dx},${by},${dz}`,
          position: [center.x + dx, by, center.z + dz], local: [dx, by, dz],
          faces: null, screen: projectToScreen(lastViewProj, [dx, by + 1, dz])
        });
      }
    }
    let best = null;
    for (const candidate of candidates) {
      if (!candidate.screen) continue;
      const distance = Math.hypot(candidate.screen[0] - x, candidate.screen[1] - y);
      if (!best || distance < best.distance) best = { ...candidate, distance };
    }
    return best;
  }

  function onPointerDown(event) {
    canvas.focus && canvas.focus({ preventScroll: true });
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    try { canvas.setPointerCapture(event.pointerId); } catch (_) { /* not all pointers can be captured */ }
    if (pointers.size === 1) {
      pointer.dragging = true;
      pointer.panning = event.shiftKey || event.button === 1 || event.button === 2;
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      moved = 0;
    } else if (pointers.size === 2) {
      const list = [...pointers.values()];
      pinch = { distance: Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y), x: (list[0].x + list[1].x) / 2, y: (list[0].y + list[1].y) / 2 };
      pointer.dragging = false;
    }
  }

  function onPointerMove(event) {
    const previous = pointers.get(event.pointerId);
    if (!previous) {
      if (mode !== 'fallback') {
        const hit = pickAt(event.clientX, event.clientY, false);
        canvas.style.cursor = hit ? 'pointer' : 'grab';
      }
      return;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size >= 2 && pinch) {
      const list = [...pointers.values()];
      const distance = Math.hypot(list[0].x - list[1].x, list[0].y - list[1].y);
      const midpoint = { x: (list[0].x + list[1].x) / 2, y: (list[0].y + list[1].y) / 2 };
      zoomBy((pinch.distance || distance) / Math.max(1, distance));
      panBy(midpoint.x - pinch.x, midpoint.y - pinch.y);
      pinch = { distance, x: midpoint.x, y: midpoint.y };
      moved += 10;
      return;
    }
    if (!pointer.dragging) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    moved += Math.abs(dx) + Math.abs(dy);
    if (moved >= 5) releaseFollow();
    if (pointer.panning) {
      panBy(dx, dy);
    } else {
      cameras = orbitCamera(cameras, dx, dy);
      goal = cloneCamera(cameras);
    }
  }

  function onPointerUp(event) {
    const hadPointer = pointers.has(event.pointerId);
    pointers.delete(event.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      pointer.dragging = false;
      pointer.panning = false;
      if (hadPointer && moved < 5) pickAt(event.clientX, event.clientY, true, true);
    }
  }

  function onWheel(event) {
    event.preventDefault();
    const delta = event.deltaMode === 1 ? event.deltaY * 18 : event.deltaY;
    zoomBy(Math.exp(delta * 0.0013));
  }

  function onKeyDown(event) {
    const key = event.key;
    let handled = true;
    if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
      const amount = event.shiftKey ? 26 : 14;
      if (event.shiftKey) {
        releaseFollow();
        if (key === 'ArrowLeft') panBy(-amount, 0);
        if (key === 'ArrowRight') panBy(amount, 0);
        if (key === 'ArrowUp') panBy(0, -amount);
        if (key === 'ArrowDown') panBy(0, amount);
      } else {
        releaseFollow();
        cameras = orbitCamera(cameras, key === 'ArrowLeft' ? -amount : key === 'ArrowRight' ? amount : 0, key === 'ArrowUp' ? -amount : key === 'ArrowDown' ? amount : 0);
        goal = cloneCamera(cameras);
      }
    } else if (key === '+' || key === '=') zoomBy(0.82);
    else if (key === '-' || key === '_') zoomBy(1.22);
    else if (key.toLowerCase() === 'r' || key === 'Home') resetCamera();
    else if (key.toLowerCase() === 'f') fitView();
    else if (key.toLowerCase() === 't') preset('top');
    else if (key.toLowerCase() === 'a') preset('angled');
    else if (key.toLowerCase() === 'n') preset('north');
    else if (key.toLowerCase() === 'c') centreOnSelected(true);
    else if (key.toLowerCase() === 'g') setOverlay({ grid: !overlayFlags.grid });
    else handled = false;
    if (handled) event.preventDefault();
  }

  function onPointerLeaveHandler() {
    if (!pointers.size) canvas.style.cursor = 'grab';
  }

  function onContextMenuHandler(event) { event.preventDefault(); }

  function bindControls() {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', onPointerLeaveHandler);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('keydown', onKeyDown);
    canvas.addEventListener('contextmenu', onContextMenuHandler);
    if (typeof ResizeObserver !== 'undefined') {
      resizing = new ResizeObserver(() => resize());
      resizing.observe(canvas);
    } else {
      window.addEventListener('resize', resize);
      resizing = { disconnect: () => window.removeEventListener('resize', resize) };
    }
  }

  function dispose() {
    disposed = true;
    cancelAnimationFrame(raf);
    if (resizing) resizing.disconnect();
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointercancel', onPointerUp);
    canvas.removeEventListener('wheel', onWheel);
    canvas.removeEventListener('keydown', onKeyDown);
    canvas.removeEventListener('pointerleave', onPointerLeaveHandler);
    canvas.removeEventListener('contextmenu', onContextMenuHandler);
    if (glListenersBound) {
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
    }
    releaseGL();
    bgCtx = null;
    gl = null;
    data = null;
  }

  try {
    initialiseGL();
  } catch (_) {
    mode = 'fallback';
  }
  bindControls();
  resize();
  resetGoal(true);
  raf = requestAnimationFrame(frame);
  return {
    setData, clear, setSelected, setFollow, setOverlay, setNotice,
    resetCamera, fitView, preset, centreOnSelected, focusEntity, zoomBy, panBy,
    resize, dispose, pickAt,
    get mode() { return mode; },
    get data() { return data; },
    get camera() { return cloneCamera(cameras); },
    get goal() { return cloneCamera(goal); },
    get stats() { return { ...lastRenderStats, mode, fps }; }
  };
}
