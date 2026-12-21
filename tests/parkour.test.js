'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { planRoute } = require('../src/navigation/planner');

/** A one-wide stone floor with a gap column at x=1, plus optional ceiling. */
function gapReader({ ceiling = null } = {}) {
  return {
    getBlock(pos) {
      if (ceiling && pos.y === ceiling) return { name: 'stone' };
      if (pos.y === 63) return pos.x === 1 ? { name: 'air' } : { name: 'stone' };
      return { name: 'air' };
    }
  };
}

test('planner jumps a one-block gap only when the landing is safe', () => {
  const result = planRoute({
    reader: gapReader(),
    from: { x: 0, y: 64, z: 0 },
    to: { x: 2, y: 64, z: 0 },
    range: 0,
    maxNodes: 4000
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
  assert.ok(result.moves.includes('jump'), JSON.stringify(result.moves));
  assert.equal(result.terrain.jump, 1);
  const landing = result.path[result.path.length - 1];
  assert.deepEqual(landing, { x: 2, y: 64, z: 0 });
});

test('a two-block gap is reachable with sprint and reports the jump width', () => {
  const result = planRoute({
    reader: {
      getBlock(pos) {
        if (pos.y === 63) return pos.x === 1 || pos.x === 2 ? { name: 'air' } : { name: 'stone' };
        return { name: 'air' };
      }
    },
    from: { x: 0, y: 64, z: 0 },
    to: { x: 3, y: 64, z: 0 },
    range: 0,
    sprint: true,
    maxNodes: 4000
  });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500));
  assert.ok(result.moves.includes('jump'));
  assert.equal(result.terrain.jump, 1);
});

test('a low ceiling blocks the jump instead of producing an impossible route', () => {
  const result = planRoute({
    reader: gapReader({ ceiling: 66 }),
    from: { x: 0, y: 64, z: 0 },
    to: { x: 2, y: 64, z: 0 },
    range: 0,
    maxNodes: 4000
  });
  assert.equal(result.ok, false, 'the planner must not jump into a ceiling');
  assert.equal(result.reason, 'no-path');
});

test('a gap with no safe landing is not turned into a jump edge', () => {
  const result = planRoute({
    reader: {
      getBlock(pos) {
        if (pos.y === 63 && (pos.x === 1 || pos.x === 2)) return { name: 'air' };
        if (pos.y === 63 && pos.x === 3) return { name: 'air' };
        if (pos.y === 63) return { name: 'stone' };
        return { name: 'air' };
      }
    },
    from: { x: 0, y: 64, z: 0 },
    to: { x: 3, y: 64, z: 0 },
    range: 0,
    maxNodes: 4000
  });
  assert.equal(result.ok, false);
  // The landing cell has no support at all, so this is "the destination is not
  // a stance", reported by name instead of as a generic empty search.
  assert.equal(result.reason, 'goal-not-standable');
  assert.equal(result.code, 'NO_STANDABLE_GOAL');
});

test('jump edges can be disabled for conservative callers', () => {
  const result = planRoute({
    reader: gapReader(),
    from: { x: 0, y: 64, z: 0 },
    to: { x: 2, y: 64, z: 0 },
    range: 0,
    allowJump: false,
    maxNodes: 4000
  });
  assert.equal(result.ok, false);
});
