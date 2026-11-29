/**
 * Pure camera, projection and culling math for the Live World viewer.
 *
 * Keeping these functions independent of WebGL and the DOM means the orbit,
 * pan, fit, preset and frustum decisions can be tested in Node without a
 * browser. The matrices are column-major, matching math3d.js and GLSL.
 */

import { mat4Identity, perspective, lookAt, multiply, project } from './math3d.js';

export const DEFAULT_CAMERA = Object.freeze({
  yaw: -0.72,
  pitch: 0.62,
  distance: 64,
  target: Object.freeze([0, 70, 0])
});

export const PITCH_MIN = 0.06;
export const PITCH_MAX = 1.45;
export const ZOOM_MIN = 6;
export const ZOOM_MAX = 420;

export function cloneCamera(camera) {
  return {
    yaw: Number(camera.yaw) || 0,
    pitch: Number(camera.pitch) || 0,
    distance: Number(camera.distance) || 1,
    target: [Number(camera.target[0]) || 0, Number(camera.target[1]) || 0, Number(camera.target[2]) || 0]
  };
}

export function clampPitch(pitch) {
  return Math.max(PITCH_MIN, Math.min(PITCH_MAX, Number(pitch) || PITCH_MIN));
}

export function clampDistance(distance) {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Number(distance) || ZOOM_MIN));
}

/** Camera position for the orbit convention used by the viewer. */
export function cameraEye(camera) {
  const cp = Math.cos(camera.pitch);
  return [
    camera.target[0] + Math.cos(camera.yaw) * cp * camera.distance,
    camera.target[1] + Math.sin(camera.pitch) * camera.distance,
    camera.target[2] + Math.sin(camera.yaw) * cp * camera.distance
  ];
}

export function orbitCamera(camera, dx, dy, sensitivity = 0.007) {
  const next = cloneCamera(camera);
  next.yaw -= dx * sensitivity;
  next.pitch = clampPitch(next.pitch + dy * sensitivity * 0.85);
  return next;
}

/**
 * Screen-space pan on the horizontal plane. The scale is world units per
 * pixel, supplied by the viewer from the current distance and viewport.
 */
export function panCamera(camera, dx, dy, worldPerPixel) {
  const next = cloneCamera(camera);
  const scale = Math.max(0, Number(worldPerPixel) || 0);
  const right = [Math.sin(next.yaw), 0, -Math.cos(next.yaw)];
  const forward = [-Math.cos(next.yaw), 0, -Math.sin(next.yaw)];
  next.target[0] -= right[0] * dx * scale;
  next.target[2] -= right[2] * dx * scale;
  next.target[0] += forward[0] * dy * scale;
  next.target[2] += forward[2] * dy * scale;
  return next;
}

export function zoomCamera(camera, factor) {
  const next = cloneCamera(camera);
  next.distance = clampDistance(next.distance * (Number(factor) || 1));
  return next;
}

/** Distance at which a sphere of `radius` fits both the vertical and horizontal FOV. */
export function fitDistance(radius, fovY, aspect = 1) {
  const safeRadius = Math.max(1, Number(radius) || 1);
  const fovX = 2 * Math.atan(Math.tan(fovY / 2) * Math.max(0.2, Number(aspect) || 1));
  const limiting = Math.min(fovY, fovX);
  return clampDistance((safeRadius / Math.max(0.05, Math.sin(limiting / 2))) * 1.08);
}

export function viewProjection(camera, aspect, fovY = (55 * Math.PI) / 180, near = 0.1, far = 900) {
  const eye = cameraEye(camera);
  const projection = perspective(mat4Identity(), fovY, Math.max(0.1, aspect || 1), near, far);
  const view = lookAt(mat4Identity(), eye, camera.target, [0, 1, 0]);
  return { viewProj: multiply(mat4Identity(), projection, view), eye };
}

/**
 * Six frustum planes extracted from a column-major view-projection matrix.
 * Each plane is [a,b,c,d] with an outward normal.
 */
export function frustumPlanes(matrix) {
  const rows = [
    [matrix[0], matrix[4], matrix[8], matrix[12]],
    [matrix[1], matrix[5], matrix[9], matrix[13]],
    [matrix[2], matrix[6], matrix[10], matrix[14]],
    [matrix[3], matrix[7], matrix[11], matrix[15]]
  ];
  const add = (a, b, sign) => [a[0] + sign * b[0], a[1] + sign * b[1], a[2] + sign * b[2], a[3] + sign * b[3]];
  const raw = [
    add(rows[3], rows[0], 1),
    add(rows[3], rows[0], -1),
    add(rows[3], rows[1], 1),
    add(rows[3], rows[1], -1),
    add(rows[3], rows[2], 1),
    add(rows[3], rows[2], -1)
  ];
  return raw.map((plane) => {
    const length = Math.hypot(plane[0], plane[1], plane[2]) || 1;
    return [plane[0] / length, plane[1] / length, plane[2] / length, plane[3] / length];
  });
}

export function sphereVisible(planes, center, radius) {
  for (const plane of planes) {
    if (plane[0] * center[0] + plane[1] * center[1] + plane[2] * center[2] + plane[3] < -radius) return false;
  }
  return true;
}

export function aabbVisible(planes, min, max) {
  const center = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const radius = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2;
  return sphereVisible(planes, center, radius);
}

export function projectPoint(viewProj, point) {
  return project(viewProj, point);
}

export function chunkKeyFor(worldX, worldZ) {
  return `${Math.floor(Number(worldX) / 16)},${Math.floor(Number(worldZ) / 16)}`;
}

export const PRESETS = Object.freeze(['angled', 'top', 'north', 'fit', 'reset', 'centre']);

export function presetCamera(name, camera, fit = null) {
  const next = cloneCamera(camera);
  switch (String(name || '').toLowerCase()) {
    case 'top':
      next.pitch = PITCH_MAX;
      next.yaw = 0;
      break;
    case 'north':
      next.pitch = 0.2;
      next.yaw = Math.PI / 2;
      break;
    case 'angled':
    case 'reset':
      next.yaw = DEFAULT_CAMERA.yaw;
      next.pitch = DEFAULT_CAMERA.pitch;
      if (name === 'reset' && fit) next.distance = fit;
      break;
    case 'fit':
      if (fit) next.distance = clampDistance(fit);
      break;
    case 'centre':
      break;
    default:
      break;
  }
  return next;
}

/** Shortest-path interpolate two camera states; used for smooth transitions. */
export function lerpCamera(current, goal, alpha) {
  const t = Math.max(0, Math.min(1, Number(alpha) || 0));
  let delta = (goal.yaw - current.yaw) % (Math.PI * 2);
  if (delta > Math.PI) delta -= Math.PI * 2;
  if (delta < -Math.PI) delta += Math.PI * 2;
  return {
    yaw: current.yaw + delta * t,
    pitch: current.pitch + (goal.pitch - current.pitch) * t,
    distance: current.distance + (goal.distance - current.distance) * t,
    target: [
      current.target[0] + (goal.target[0] - current.target[0]) * t,
      current.target[1] + (goal.target[1] - current.target[1]) * t,
      current.target[2] + (goal.target[2] - current.target[2]) * t
    ]
  };
}

export function sameCamera(a, b, epsilon = 0.01) {
  return Math.abs(a.yaw - b.yaw) < epsilon
    && Math.abs(a.pitch - b.pitch) < epsilon
    && Math.abs(a.distance - b.distance) < epsilon
    && Math.abs(a.target[0] - b.target[0]) < epsilon
    && Math.abs(a.target[1] - b.target[1]) < epsilon
    && Math.abs(a.target[2] - b.target[2]) < epsilon;
}
