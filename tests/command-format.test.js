'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CommandRegistry } = require('../src/commands/registry');
const { summarizeResult, commandReport, commandHeader } = require('../src/commands/format');

test('a goto report shows the route timing split and queue wait', () => {
  const lines = summarizeResult({
    ok: true, arrived: true, attempts: 1, steps: 42,
    from: { x: 0, y: 64, z: 0 }, target: { x: 20, y: 66, z: 20 },
    position: { x: 20.2, y: 65, z: 19.8 },
    timings: { totalMs: 2400, setupMs: 12, planMs: 380, followMs: 2008, thinkTimeoutMs: 8000, tickTimeoutMs: 25 },
    scheduling: { queuedMs: 0, cancelWaitMs: 120, execMs: 2510 }
  });
  const text = lines.join('\n');
  assert.match(text, /plan=380ms/);
  assert.match(text, /think-budget=8000ms/);
  assert.match(text, /queued=0ms/);
  assert.match(text, /from=0\.0,64\.0,0\.0/);
  assert.match(text, /position=20\.2,65\.0,19\.8/);
});

test('a failed fleet report names each failed bot and the typed code', () => {
  const report = commandReport({
    id: 'cmd-9', line: 'goto all 20 66 20', source: 'dashboard', operator: 'dashboard',
    durationMs: 800, ok: false,
    result: {
      ok: false, command: 'goto', code: 'PATH_NOT_FOUND', error: 'No path to the goal!',
      results: [
        { bot: '10101000', ok: true, arrived: true },
        { bot: '00110000', ok: false, code: 'PATH_NOT_FOUND', error: 'No path to the goal!' }
      ]
    }
  });
  const text = report.join('\n');
  assert.match(text, /FAILED goto in 800ms/);
  assert.match(text, /code=PATH_NOT_FOUND/);
  assert.match(text, /#2 00110000 FAILED/);
});

test('the registry logs a successful command with its detailed result', async () => {
  const messages = [];
  const logger = { info: (msg) => messages.push(msg), warn: (msg) => messages.push(msg), error: (msg) => messages.push(msg) };
  const registry = new CommandRegistry({ logger });
  registry.register({
    name: 'demo', summary: 'demo', execute: async () => ({
      ok: true, moved: true,
      position: { x: 2, y: 65, z: 3 },
      timings: { totalMs: 10, planMs: 4, followMs: 6 }
    })
  });
  await registry.execute('demo', { source: 'dashboard', operator: 'tester' });
  const text = messages.join('\n');
  assert.match(text, /ok demo in \d+ms \[dashboard\/tester\]/);
  assert.match(text, /position=2\.0,65\.0,3\.0/);
});

test('an idle harvest row is reported as idle, not as a failure', () => {
  const lines = summarizeResult({
    ok: false, command: 'farm', target: 'all', bots: 2, completed: 0, failed: 0, idle: 2, skipped: 0,
    results: [
      { bot: 'Bobthechicken', ok: false, idle: true, code: 'NO_CROPS', reason: 'no crops nearby', harvested: 0 },
      { bot: '10101000', ok: false, idle: true, code: 'NO_MATURE_CROPS', reason: 'no mature crops nearby', harvested: 0 }
    ]
  });
  const text = lines.join('\n');
  assert.match(text, /idle=2/, 'the fleet summary exposes the idle count');
  assert.match(text, /#1 Bobthechicken idle/, 'the per-bot row is idle, not FAILED');
  assert.match(text, /#2 10101000 idle/);
  assert.doesNotMatch(text, /FAILED/);
});

test('an all-idle fleet command is not printed as a failure', () => {
  const report = commandReport({
    id: 'cmd-10', line: 'farm all', source: 'dashboard', operator: 'dashboard', durationMs: 620, ok: false,
    result: {
      ok: false, command: 'farm', target: 'all', bots: 5, completed: 0, failed: 0, idle: 5, skipped: 0,
      results: Array.from({ length: 5 }, (_, i) => ({ bot: String(i), ok: false, idle: true, code: 'NO_CROPS' }))
    }
  });
  const header = report[0];
  assert.match(header, /idle farm in 620ms/, header);
  assert.doesNotMatch(header, /FAILED/);
});

test('a fleet deferred by teammate leases is not reported as failed bots', () => {
  const report = commandReport({
    id: 'cmd-11', line: 'farm all', source: 'dashboard', operator: 'dashboard', durationMs: 410, ok: false,
    result: {
      ok: false, command: 'farm', target: 'all', bots: 2, completed: 0, failed: 0, idle: 0, deferred: 2, skipped: 0,
      results: [
        { bot: 'Bobthechicken', ok: false, code: 'RESERVED', reserved: true, deferred: 1, holder: '10101000' },
        { bot: '10101000', ok: false, code: 'RESERVED', reserved: true, deferred: 1, holder: 'Bobthechicken' }
      ]
    }
  });
  const text = report.join('\n');
  assert.match(report[0], /deferred farm in 410ms/, report[0]);
  assert.doesNotMatch(report[0], /FAILED/);
  assert.match(text, /deferred=2/);
  assert.match(text, /#1 Bobthechicken deferred/);
  assert.doesNotMatch(text, /FAILED/);
});

test('a fleet with successes and idle bots is partial, not failed', () => {
  const report = commandReport({
    id: 'cmd-12', line: 'farm all', source: 'dashboard', operator: 'dashboard', durationMs: 4700, ok: false,
    result: {
      ok: false, command: 'farm', target: 'all', bots: 3, completed: 2, failed: 0, idle: 1, deferred: 0, skipped: 0, partial: true,
      results: [
        { bot: 'Bobthechicken', ok: true, harvested: 4 },
        { bot: '10101000', ok: true, harvested: 3 },
        { bot: '01010100', ok: false, idle: true, code: 'NO_MATURE_CROPS' }
      ]
    }
  });
  assert.match(report[0], /partial farm in 4700ms/, report[0]);
  assert.doesNotMatch(report[0], /FAILED/);
  assert.match(report.join('\n'), /#3 01010100 idle/);
});

test('a fleet with a real failure stays FAILED even when another bot succeeded', () => {
  const lines = summarizeResult({
    ok: false, command: 'farm', target: 'all', bots: 2, completed: 1, failed: 1, idle: 0, skipped: 0, partial: true,
    results: [{ bot: 'Bobthechicken', ok: true }, { bot: '10101000', ok: false, code: 'HARVEST_FAILED', error: 'crop was not removed' }]
  });
  const text = lines.join('\n');
  assert.match(text, /failed=1/);
  assert.match(text, /#2 10101000 FAILED/);
  assert.match(commandHeader({ command: 'farm', result: { ok: false, completed: 1, failed: 1, partial: true } }), /FAILED/);
});
