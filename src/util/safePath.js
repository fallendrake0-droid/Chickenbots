'use strict';

const path = require('path');

/**
 * File names that arrive from HTTP or from a catalogue index are untrusted.
 * These helpers give one answer to "may I touch this path": a name is reduced to
 * a safe basename, and a resolved path must stay inside its base directory.
 */

/** Strip directories, quotes, controls and separators from a name. */
function sanitizeFilename(value, { maxLength = 120, fallback = 'file' } = {}) {
  const base = path.basename(String(value === undefined || value === null ? '' : value).replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, Math.max(1, maxLength));
  return cleaned || fallback;
}

/** True when sanitising the name would change it (the caller may reject it). */
function isUnsafeFilename(value) {
  const raw = String(value === undefined || value === null ? '' : value);
  if (!raw.trim()) return true;
  if (raw !== path.basename(raw)) return true;
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\')) return true;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return true;
  return sanitizeFilename(raw) !== raw;
}

/**
 * Resolve `name` inside `base`, refusing anything that escapes it. Throws with
 * a stable code so callers can turn it into a 400 instead of leaking a path.
 */
function resolveInside(base, name) {
  const raw = String(name === undefined || name === null ? '' : name).trim();
  if (!raw) {
    const err = new Error('empty file name');
    err.code = 'PATH_EMPTY';
    throw err;
  }
  const root = path.resolve(String(base));
  const safe = sanitizeFilename(raw);
  const full = path.resolve(root, safe);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) {
    const err = new Error('path escapes the storage directory');
    err.code = 'PATH_ESCAPE';
    throw err;
  }
  return full;
}

/** Non-throwing form for checks that only need a boolean. */
function isInside(base, name) {
  try { resolveInside(base, name); return true; } catch (_) { return false; }
}

module.exports = { sanitizeFilename, isUnsafeFilename, resolveInside, isInside };
