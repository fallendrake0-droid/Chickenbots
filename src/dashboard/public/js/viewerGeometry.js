/**
 * Pure CPU-side geometry for the Live World renderer.
 *
 * Terrain arrives as either a surface heightfield (one exposed block per X/Z
 * column) or a voxel window with a six-bit face mask per exposed block. Nothing
 * here invents a block or a face: only entries already present in the snapshot
 * become vertices. Keeping this DOM/WebGL-free makes vertex counts, chunk
 * grouping and negative coordinate handling testable in Node.
 */

import { chunkKeyFor } from './viewerMath.js';

export const STRIDE = 9;

export function rgb(hex) {
  const n = Number(hex) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function shade(color, factor) {
  return [Math.min(1, color[0] * factor), Math.min(1, color[1] * factor), Math.min(1, color[2] * factor)];
}

export function rgba(hex, alpha = 1) {
  const c = rgb(hex);
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${alpha})`;
}

export function paletteColors(palette) {
  return new Map((Array.isArray(palette) ? palette : []).map((entry) => [entry.index, rgb(entry.color)]));
}

export function pushVertex(vertices, point, normal, color) {
  vertices.push(point[0], point[1], point[2], normal[0], normal[1], normal[2], color[0], color[1], color[2]);
}

export function pushQuad(vertices, a, b, c, d, normal, color) {
  for (const point of [a, b, c, a, c, d]) pushVertex(vertices, point, normal, color);
}

export function pushCube(vertices, x, y, z, width, height, depth, color) {
  const x0 = x - width / 2, x1 = x + width / 2;
  const y0 = y, y1 = y + height;
  const z0 = z - depth / 2, z1 = z + depth / 2;
  pushQuad(vertices, [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [0, 1, 0], shade(color, 1.08));
  pushQuad(vertices, [x0, y0, z1], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [0, -1, 0], shade(color, 0.55));
  pushQuad(vertices, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0], shade(color, 0.86));
  pushQuad(vertices, [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], [-1, 0, 0], shade(color, 0.74));
  pushQuad(vertices, [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [0, 0, -1], shade(color, 0.68));
  pushQuad(vertices, [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1], [0, 0, 1], shade(color, 0.8));
}

const FACE_BITS = [1, 2, 4, 8, 16, 32];

export function pushMaskedCube(vertices, x, y, z, mask, color) {
  const x0 = x - 0.5, x1 = x + 0.5, y0 = y, y1 = y + 1, z0 = z - 0.5, z1 = z + 0.5;
  if (mask & FACE_BITS[0]) pushQuad(vertices, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0], shade(color, 0.86));
  if (mask & FACE_BITS[1]) pushQuad(vertices, [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], [-1, 0, 0], shade(color, 0.74));
  if (mask & FACE_BITS[2]) pushQuad(vertices, [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [0, 1, 0], shade(color, 1.08));
  if (mask & FACE_BITS[3]) pushQuad(vertices, [x0, y0, z1], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [0, -1, 0], shade(color, 0.55));
  if (mask & FACE_BITS[4]) pushQuad(vertices, [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1], [0, 0, 1], shade(color, 0.8));
  if (mask & FACE_BITS[5]) pushQuad(vertices, [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [0, 0, -1], shade(color, 0.68));
}

/**
 * Build one vertex list per Minecraft chunk. Coordinates are relative to the
 * snapshot centre X/Z because the camera target is always local; Y stays the
 * absolute world height so dimension bounds and caves are preserved.
 */
export function buildTerrainGeometry(data, palette = new Map()) {
  const groups = new Map();
  if (!data) return { groups, vertices: 0, triangles: 0, chunks: 0 };
  const groupFor = (key) => {
    if (!groups.has(key)) groups.set(key, []);
    return groups.get(key);
  };
  const centerX = Number(data.center && data.center.x) || 0;
  const centerZ = Number(data.center && data.center.z) || 0;
  if (data.mode === 'voxel' && Array.isArray(data.blocks) && data.blocks.length) {
    for (const block of data.blocks) {
      const [dx, y, dz, paletteIndex, mask] = block;
      if (!Number.isFinite(dx) || !Number.isFinite(y) || !Number.isFinite(dz) || !mask) continue;
      const color = palette.get(paletteIndex) || [0.5, 0.5, 0.5];
      pushMaskedCube(groupFor(chunkKeyFor(centerX + dx, centerZ + dz)), dx, y, dz, mask, color);
    }
  } else if (Array.isArray(data.columns)) {
    const heights = new Map();
    for (const column of data.columns) heights.set(`${column[0]},${column[1]}`, column);
    const baseY = Number(data.baseY) || 60;
    for (const column of data.columns) {
      const [x, z, y, colorHex, paletteIndex] = column;
      const color = palette.get(paletteIndex) || rgb(colorHex);
      const top = y + 1;
      const vertices = groupFor(chunkKeyFor(centerX + x, centerZ + z));
      const x0 = x - 0.5, x1 = x + 0.5, z0 = z - 0.5, z1 = z + 0.5;
      pushQuad(vertices, [x0, top, z0], [x0, top, z1], [x1, top, z1], [x1, top, z0], [0, 1, 0], shade(color, 1.04));
      const sides = [
        [1, 0, [1, 0, 0], 0.86],
        [-1, 0, [-1, 0, 0], 0.74],
        [0, 1, [0, 0, 1], 0.8],
        [0, -1, [0, 0, -1], 0.68]
      ];
      for (const [dx, dz, normal, factor] of sides) {
        const neighbour = heights.get(`${x + dx},${z + dz}`);
        const otherTop = neighbour ? neighbour[2] + 1 : baseY;
        if (otherTop >= top) continue;
        const bottom = Math.max(baseY, otherTop);
        if (dx === 1) pushQuad(vertices, [x1, bottom, z0], [x1, top, z0], [x1, top, z1], [x1, bottom, z1], normal, shade(color, factor));
        else if (dx === -1) pushQuad(vertices, [x0, bottom, z1], [x0, top, z1], [x0, top, z0], [x0, bottom, z0], normal, shade(color, factor));
        else if (dz === 1) pushQuad(vertices, [x1, bottom, z1], [x1, top, z1], [x0, top, z1], [x0, bottom, z1], normal, shade(color, factor));
        else pushQuad(vertices, [x0, bottom, z0], [x0, top, z0], [x1, top, z0], [x1, bottom, z0], normal, shade(color, factor));
      }
    }
  }
  let vertices = 0;
  let triangles = 0;
  for (const list of groups.values()) {
    vertices += list.length / STRIDE;
    triangles += list.length / STRIDE / 3;
  }
  return { groups, vertices, triangles, chunks: groups.size };
}

export function buildEntityGeometry(data) {
  const vertices = [];
  if (!data) return vertices;
  for (const bot of data.bots || []) {
    if (!bot.position) continue;
    const [x, y, z] = bot.position;
    pushCube(vertices, x, y, z, 0.68, 1.8, 0.68, rgb(bot.color));
    if (bot.selected) pushCube(vertices, x, y + 1.86, z, 0.26, 0.22, 0.26, rgb(0xffe066));
  }
  for (const entity of data.entities || []) {
    if (!entity.position) continue;
    const [x, y, z] = entity.position;
    const height = entity.category === 'PLAYER' ? 1.8 : entity.hostile ? 1.3 : 0.9;
    pushCube(vertices, x, y, z, entity.hostile ? 0.62 : 0.5, height, entity.hostile ? 0.62 : 0.5, rgb(entity.color));
  }
  return vertices;
}
