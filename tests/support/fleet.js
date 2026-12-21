'use strict';

/**
 * Test support for multi-bot scenarios.
 *
 * The shipped configuration is a single bot (`BOT_NAMES` in `src/config.js`).
 * The fleet coordinator, teamwork leases, focus fire, excavation crews and the
 * fleet command fan-out are still part of the product, so tests that exercise
 * that behaviour opt into an explicit roster here instead of relying on the
 * shipped one. Anything that verifies the shipped default must use
 * `require('../src/runtime')` directly.
 */

const FLEET_NAMES = Object.freeze(['Bobthechicken', '10101000', '01010100', '11001100', '00110000']);

const base = require('../../src/runtime');

/** Create a runtime with an explicit five-bot roster. */
function createRuntime(options = {}) {
  return base.createRuntime({ botNames: FLEET_NAMES, ...options });
}

module.exports = { ...base, createRuntime, FLEET_NAMES };
