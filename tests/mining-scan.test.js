'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ExposedScanSession, findExposedAsync, MINING_SCAN_SLICE_MS, MAX_SCAN_READS_PER_SLICE } = require('../src/actions/mining');
const { MockWorld } = require('../src/bot/mockWorld');
const { MockBot } = require('../src/bot/mockBot');
const { MiningController } = require('../src/actions/mining');

const key = (x, y, z) => `${x},${y},${z}`;

/**
 * A world reader whose cost is paid in virtual milliseconds. The clock only
 * advances on a block read, so slice boundaries are deterministic and do not
 * depend on machine speed.
 */
function controlledBot({ ores = [], readMs = 0.1, clock = { now: 0 }, readCost = null } = {}) {
  const map = new Map(ores.map((ore) => [key(ore.x, ore.y, ore.z), ore.name]));
  const reads = new Map();
  const bot = {
    ready: true,
    connected: true,
    position: { x: 0, y: 64, z: 0 },
    world: {
      blockNameAt(x, y, z) {
        clock.now += readMs;
        const k = key(x, y, z);
        reads.set(k, (reads.get(k) || 0) + 1);
        if (readCost) readCost(clock);
        return map.get(k) || 'air';
      }
    },
    getBlock({ x, y, z }) {
      clock.now += readMs;
      return { name: map.get(key(x, y, z)) || 'air' };
    }
  };
  return { bot, reads, clock, map };
}

test('an exposed scan is split into bounded slices, keeps its place and finds every target', () => {
  const { bot, reads, clock } = controlledBot({
    ores: [
      { x: 2, y: 64, z: 2, name: 'diamond_ore' },
      { x: -2, y: 64, z: -1, name: 'diamond_ore' }
    ]
  });
  const session = new ExposedScanSession({
    bot, names: ['diamond_ore'], radius: 4, minY: -59, limit: 5,
    budgetMs: 0, sliceMs: 1, now: () => clock.now
  });

  const first = session.step();
  assert.equal(first.state, 'pending');
  assert.equal(first.slices, 1);
  assert.ok(first.visited > 0 && first.visited < 100, `first slice read ${first.visited} blocks`);
  const afterFirst = first.visited;

  while (session.state === 'pending') session.step();
  const done = session.summary();
  assert.equal(done.state, 'completed');
  assert.equal(done.truncated, false);
  assert.deepEqual(done.candidates.map((row) => [row.x, row.y, row.z]), [[-2, 64, -1], [2, 64, 2]]);
  assert.ok(done.slices > 3, `expected multiple slices, got ${done.slices}`);
  assert.ok(done.visited > afterFirst, 'the scan must resume from its saved position, not restart');
  assert.equal(reads.get('2,64,2'), 1, 'a target position must not be read twice after a yield');
  assert.equal(reads.get('-2,64,-1'), 1);
  assert.ok(done.maxSliceMs <= 1.5, `slice exceeded its budget: ${done.maxSliceMs}ms`);
});

test('one scan slice never exceeds the hard read cap, even with an unlimited slice clock', () => {
  const { bot, reads } = controlledBot({ readMs: 0 });
  const session = new ExposedScanSession({
    bot, names: ['iron_ore'], radius: 10, limit: 5,
    budgetMs: 0, sliceMs: 60_000, now: () => 0
  });
  const summary = session.step();
  assert.equal(summary.state, 'pending');
  assert.ok(summary.visited > 0, 'the slice must do useful work');
  assert.ok(summary.visited <= MAX_SCAN_READS_PER_SLICE, `one slice read ${summary.visited} blocks; cap is ${MAX_SCAN_READS_PER_SLICE}`);
  assert.ok(reads.size <= MAX_SCAN_READS_PER_SLICE);
});

test('a truncated scan resumes from its saved cursor instead of restarting the cube', async () => {
  const { bot, reads, clock } = controlledBot({
    ores: [{ x: 20, y: 64, z: 20, name: 'diamond_ore' }],
    readMs: 0.1
  });
  let resume = null;
  let first = null;
  let last = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    last = await findExposedAsync(bot, ['diamond_ore'], {
      radius: 20, limit: 5, budgetMs: 500, sliceMs: 1,
      now: () => clock.now, yieldFn: async () => {}, resume
    });
    if (!first) first = last;
    if (last.state === 'completed') break;
    assert.equal(last.state, 'truncated');
    assert.ok(last.resume, 'a truncated scan must return a resumable cursor');
    resume = last.resume;
  }
  assert.equal(last.state, 'completed');
  assert.equal(last.candidates.length, 1);
  assert.equal(last.candidates[0].x, 20);
  assert.ok(last.visited > first.visited, 'resumed work must advance the cursor, not repeat the first slice');
  assert.equal(reads.get('0,64,0'), 1, 'the origin must not be read again after the first slice');
  assert.equal(resume.levelIndex + resume.zIndex + resume.xIndex > 0, true);
});

test('the mining controller reuses a truncated scan cursor on the next call', async () => {
  const { bot, clock } = controlledBot({
    ores: [{ x: 20, y: 64, z: 20, name: 'diamond_ore' }],
    readMs: 0.1
  });
  const mining = new MiningController({ bot });
  const options = {
    radius: 20, limit: 5, only: 'diamond_ore', budgetMs: 40, sliceMs: 1,
    resumeScan: true, now: () => clock.now, yieldFn: async () => {}
  };
  const first = await mining.findOresAsync(options);
  assert.equal(first.state, 'truncated');
  const second = await mining.findOresAsync(options);
  assert.equal(second.resumed, true, 'the second call must resume the saved cursor');
  assert.ok(second.visited > first.visited);
  assert.equal(mining.lastScan.resumed, true);
  assert.equal(mining.stats.scanBlockReads, second.visited, 'fleet counters must not count the first run again after resuming');
  assert.equal(mining.stats.scanYields, second.yields);
});

test('moving the bot invalidates a saved scan cursor instead of mixing origins', async () => {
  const { bot, clock } = controlledBot({
    ores: [{ x: 20, y: 64, z: 20, name: 'diamond_ore' }],
    readMs: 0.1
  });
  const mining = new MiningController({ bot });
  const options = {
    radius: 20, limit: 5, only: 'diamond_ore', budgetMs: 30, sliceMs: 1,
    resumeScan: true, now: () => clock.now, yieldFn: async () => {}
  };
  await mining.findOresAsync(options);
  bot.position.x += 1;
  const moved = await mining.findOresAsync(options);
  assert.equal(moved.resumed, false);
  assert.equal(moved.visited <= 400, true, `a new origin must start a fresh cursor, read ${moved.visited}`);
});

test('a cancelled scan does not offer a cursor that could resume after cancellation', async () => {
  const { bot } = controlledBot({ ores: [{ x: 2, y: 64, z: 2, name: 'iron_ore' }] });
  const scan = await findExposedAsync(bot, ['iron_ore'], {
    radius: 8, limit: 4, budgetMs: 0, sliceMs: 1,
    shouldCancel: () => true, yieldFn: async () => {}
  });
  assert.equal(scan.state, 'cancelled');
  assert.equal(scan.resume, null);
});

test('a scan reports truncated and cancelled states instead of pretending it completed', () => {
  const { bot, clock } = controlledBot({ ores: [{ x: 2, y: 64, z: 2, name: 'iron_ore' }] });
  const truncated = new ExposedScanSession({
    bot, names: ['iron_ore'], radius: 6, limit: 5,
    budgetMs: 1, sliceMs: 0.5, now: () => clock.now
  });
  while (truncated.state === 'pending') truncated.step();
  const truncatedSummary = truncated.summary();
  assert.equal(truncated.state, 'truncated');
  assert.equal(truncatedSummary.truncated, true);
  assert.equal(truncatedSummary.error, 'budget');

  const cancelClock = { now: 0 };
  const cancelBot = controlledBot({ ores: [{ x: 2, y: 64, z: 2, name: 'iron_ore' }], clock: cancelClock }).bot;
  let cancelled = false;
  const live = new ExposedScanSession({
    bot: cancelBot, names: ['iron_ore'], radius: 8, limit: 5,
    budgetMs: 0, sliceMs: 0.5, now: () => cancelClock.now,
    shouldCancel: () => cancelled
  });
  live.step();
  const beforeCancel = live.visited;
  cancelled = true;
  live.step();
  const liveSummary = live.summary();
  assert.equal(live.state, 'cancelled');
  assert.equal(liveSummary.cancelled, true);
  assert.equal(live.visited, beforeCancel, 'cancellation must stop further world reads');
});

test('the asynchronous scan hands control to a heartbeat scheduler between every slice', async () => {
  const { bot, clock } = controlledBot({
    ores: [
      { x: 2, y: 64, z: 2, name: 'diamond_ore' },
      { x: -3, y: 64, z: 1, name: 'diamond_ore' }
    ],
    readMs: 0.1
  });
  // The injected scheduler is the heartbeat: if the scan never yields, this
  // counter stays at zero and the test fails without depending on wall time.
  let heartbeats = 0;
  const scan = await findExposedAsync(bot, ['diamond_ore'], {
    radius: 8, limit: 5, budgetMs: 0, sliceMs: 1,
    now: () => clock.now,
    yieldFn: async () => { heartbeats += 1; }
  });

  assert.equal(scan.state, 'completed');
  assert.equal(scan.candidates.length, 2);
  assert.ok(scan.slices > 5, `expected several slices, got ${scan.slices}`);
  assert.ok(scan.yields > 5, `expected several yields, got ${scan.yields}`);
  assert.equal(heartbeats, scan.yields, 'control must reach the scheduler once per yield');
  assert.ok(scan.maxSliceMs <= 1.5, `one slice took ${scan.maxSliceMs}ms`);
});

test('five independent scans cooperate and each keeps its own candidates', async () => {
  const scans = [];
  for (let i = 0; i < 5; i++) {
    const { bot, clock } = controlledBot({
      ores: [{ x: i + 1, y: 64, z: 1, name: 'coal_ore' }],
      readMs: 0.1
    });
    scans.push(findExposedAsync(bot, ['coal_ore'], {
      radius: 6, limit: 4, budgetMs: 0, sliceMs: 1,
      now: () => clock.now, yieldFn: async () => {}
    }));
  }
  const results = await Promise.all(scans);
  assert.equal(results.length, 5);
  let totalYields = 0;
  for (const result of results) {
    assert.equal(result.state, 'completed');
    assert.equal(result.candidates.length, 1);
    assert.ok(result.slices > 1);
    assert.ok(result.maxSliceMs <= 20);
    totalYields += result.yields;
  }
  assert.ok(totalYields > 5, `five scans only yielded ${totalYields} times`);
});

test('five miners run concurrently without losing their own work or starving the others', async () => {
  const names = ['Bobthechicken', '10101000', '01010100', '11001100', '00110000'];
  const miners = names.map((name, index) => {
    const world = new MockWorld({ flat: true, guaranteedOres: false });
    world.setBlock({ x: 2 + index, y: 63, z: 0 }, 'stone');
    world.setBlock({ x: 2 + index, y: 64, z: 0 }, 'iron_ore');
    const bot = new MockBot({
      name, world, position: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }
    });
    return new MiningController({ bot });
  });
  const results = await Promise.all(miners.map((mining) => mining.mineNearby({ radius: 8, limit: 1 })));
  assert.equal(results.length, 5);
  for (let i = 0; i < results.length; i++) {
    assert.equal(results[i].ok, true, `${names[i]}: ${JSON.stringify(results[i]).slice(0, 500)}`);
    assert.equal(results[i].mined, 1);
  }
  assert.ok(miners.every((mining) => mining.stats.scanYields > 0));
  assert.ok(miners.every((mining) => mining.status().scan.last && mining.status().scan.last.state));
});

test('the cooperative scan returns the same nearest exposed ores as the compatibility scan', async () => {
  const world = new MockWorld({ flat: true, guaranteedOres: false });
  for (let i = 0; i < 4; i++) {
    const x = 2 + i * 2;
    world.setBlock({ x, y: 63, z: 1 }, 'stone');
    world.setBlock({ x, y: 64, z: 1 }, i < 2 ? 'iron_ore' : 'coal_ore');
  }
  const bot = new MockBot({
    name: 'Bobthechicken', world, position: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }
  });
  const mining = new MiningController({ bot });
  const sync = mining.findOres({ radius: 8, limit: 8 });
  const async = await mining.findOresAsync({ radius: 8, limit: 8, budgetMs: 0 });
  const shape = (rows) => rows.map((row) => [row.name, row.x, row.y, row.z]);
  assert.deepEqual(shape(async.candidates), shape(sync));
  assert.equal(async.state, 'completed');
});

test('a target removed or invalidated after discovery is not mined', async () => {
  const world = new MockWorld({ flat: true, guaranteedOres: false });
  world.setBlock({ x: 2, y: 63, z: 0 }, 'stone');
  world.setBlock({ x: 2, y: 64, z: 0 }, 'iron_ore');
  const bot = new MockBot({
    name: 'Bobthechicken', world, position: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }
  });
  bot.connection = { generation: 7 };
  const mining = new MiningController({ bot });
  const scan = await mining.findOresAsync({ radius: 8, limit: 4, only: 'iron_ore' });
  assert.equal(scan.candidates.length, 1);
  const target = scan.candidates[0];
  assert.equal(mining._targetStillValid(target, 7), true);

  world.setBlock({ x: 2, y: 64, z: 0 }, 'air');
  assert.equal(mining._targetStillValid(target, 7), false, 'a disappeared block must be rejected');

  world.setBlock({ x: 2, y: 64, z: 0 }, 'iron_ore');
  bot.connection.generation = 8;
  assert.equal(mining._targetStillValid(target, 7), false, 'a replaced connection generation must be rejected');

  bot.connection.generation = 7;
  bot.dimension = 'the_nether';
  assert.equal(mining._targetStillValid(target, 7, 'overworld'), false, 'a dimension change must be rejected');

  bot.dimension = 'overworld';
  const staleStart = await mining.mineOre({ x: 2, y: 64, z: 0 }, { generation: 6, dimension: 'overworld' });
  assert.equal(staleStart.code, 'STALE_TARGET', 'a reconnect before mineOre() must reject the old scan generation');

  mining.stop();
  const cancelled = await mining.mineOre({ x: 2, y: 64, z: 0 });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.code, 'CANCELLED');
});

test('a world read failure is reported as failed instead of crashing or claiming success', async () => {
  const { bot, clock } = controlledBot({ ores: [{ x: 2, y: 64, z: 2, name: 'iron_ore' }] });
  let reads = 0;
  bot.world.blockNameAt = () => {
    reads += 1;
    clock.now += 0.1;
    if (reads > 4) throw new Error('chunk read failed');
    return 'air';
  };
  const scan = await findExposedAsync(bot, ['iron_ore'], {
    radius: 6, limit: 4, budgetMs: 0, sliceMs: 0.5,
    now: () => clock.now, yieldFn: async () => {}
  });
  assert.equal(scan.state, 'failed');
  assert.match(scan.error, /chunk read failed/);
  assert.equal(scan.candidates.length, 0);
});

test('a reconnect while walking to an ore aborts before the dig', async () => {
  const world = new MockWorld({ flat: true, guaranteedOres: false });
  world.setBlock({ x: 6, y: 63, z: 0 }, 'stone');
  world.setBlock({ x: 6, y: 64, z: 0 }, 'iron_ore');
  const bot = new MockBot({
    name: 'Bobthechicken', world, position: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }
  });
  bot.connection = { generation: 3 };
  let digs = 0;
  bot.digBlock = async () => { digs += 1; return { ok: true }; };
  bot.goTo = async () => {
    // The live adapter can reconnect inside pathfinding. The old coordinates
    // belong to the old world view and must not be dug.
    bot.connection.generation = 4;
    return { ok: true };
  };
  const mining = new MiningController({ bot });
  const result = await mining.mineOre({ x: 6, y: 64, z: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE_TARGET');
  assert.equal(digs, 0, 'no dig may happen after the generation changed');
});

test('a cave scan cancels on a world change and reports it truthfully', async () => {
  let generation = 1;
  let reads = 0;
  const bot = {
    name: 'Bobthechicken', ready: true, connected: true,
    position: { x: 0, y: 64, z: 0 }, dimension: 'overworld',
    connection: { generation },
    surfaceAt: () => 64,
    getBlock: () => {
      reads += 1;
      if (reads >= 6) {
        generation = 2;
        bot.connection.generation = 2;
      }
      return { name: 'stone' };
    }
  };
  const mining = new MiningController({ bot });
  const caves = await mining.caveScanAsync({ radius: 8, budgetMs: 0, sliceMs: 0.5, honourStop: false });
  assert.deepEqual(caves, []);
  assert.equal(mining.lastScan.kind, 'caves');
  assert.equal(mining.lastScan.state, 'cancelled');
  assert.equal(mining.lastScan.error, 'world-changed');
  assert.equal(mining.lastScan.cancelled, true);
  assert.ok(reads >= 6 && reads < 200, `scan kept reading after the world changed: ${reads}`);
});

test('hazard evaluation yields between neighbour reads instead of holding the loop for nine cold reads', async () => {
  const { bot, clock } = controlledBot({
    ores: [{ x: 0, y: 63, z: 0, name: 'stone' }], readMs: 5
  });
  const mining = new MiningController({ bot });
  let yields = 0;
  const safety = await mining.checkSafetyAsync(
    { x: 0, y: 64, z: 0 },
    { sliceMs: 2, now: () => clock.now, yieldFn: async () => { yields += 1; } }
  );
  assert.equal(safety.safe, true);
  assert.ok(yields >= 2, `nine 5ms reads yielded only ${yields} times`);
});

test('a cancellation observed during a hazard yield stops the dig before any lease or movement', async () => {
  let dug = 0;
  const bot = {
    name: '10101000', ready: true, connected: true,
    position: { x: 0, y: 64, z: 0 },
    connection: { generation: 1 }, dimension: 'overworld',
    inventory: { iron_pickaxe: 1 },
    bestToolFor: () => ({ name: 'iron_pickaxe' }),
    getBlock: () => ({ name: 'iron_ore' }),
    digBlock: async () => { dug += 1; return { ok: true }; },
    goTo: async () => ({ ok: true })
  };
  const mining = new MiningController({ bot });
  mining.checkSafetyAsync = async () => {
    mining.stopRequested = true;
    return { safe: true, hazards: [] };
  };
  const result = await mining.mineOre({ x: 0, y: 64, z: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE_TARGET');
  assert.equal(dug, 0, 'a cancelled ore must not be dug');
});

test('a dig that reports ok without removing the block is not counted as mined', async () => {
  const bot = {
    name: 'Bobthechicken', ready: true, connected: true,
    position: { x: 0, y: 64, z: 0 },
    connection: { generation: 2 }, dimension: 'overworld',
    inventory: { iron_pickaxe: 1 },
    bestToolFor: () => ({ name: 'iron_pickaxe', tier: 3 }),
    getBlock: () => ({ name: 'iron_ore' }),
    equipBestTool: async () => ({ ok: true }),
    digBlock: async () => ({ ok: true }),
    goTo: async () => ({ ok: true })
  };
  const mining = new MiningController({ bot });
  const result = await mining.mineOre({ x: 1, y: 64, z: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DIG_UNVERIFIED');
  assert.equal(mining.stats.oresMined, 0, 'an unverified dig must not increment mined ore');
  assert.equal(mining.stats.blocksDug, 0, 'an unverified dig must not increment blocks dug');
});

test('a stop observed in the shaft does not fall through into a fresh branch mine', async () => {
  const bot = {
    name: 'Bobthechicken', ready: true, connected: true,
    position: { x: 0, y: 64, z: 0 },
    connection: { generation: 1 }, dimension: 'overworld',
    inventory: {}, getBlock: () => ({ name: 'stone' }),
    bestToolFor: () => ({ name: 'iron_pickaxe', tier: 3 }),
    goTo: async () => ({ ok: true })
  };
  const mining = new MiningController({ bot });
  mining._returnToZoneIfNeeded = async () => ({ ok: true });
  mining.ensurePickaxeFor = async () => ({ ok: true });
  mining._cooperativeScan = async () => ({
    candidates: [], generation: 1, dimension: 'overworld', truncated: false
  });
  mining._digStairStep = async () => {
    mining.stopRequested = true;
    return { ok: false, code: 'CANCELLED', error: 'stopped in the shaft' };
  };
  let branchCalls = 0;
  mining.branchMine = async () => { branchCalls += 1; return { mined: 1 }; };
  const result = await mining.mineBlocks({ radius: 1, limit: 1 });
  assert.equal(result.ok, false);
  assert.equal(mining.stopRequested, true, 'the stop latch must remain set');
  assert.equal(branchCalls, 0, 'a cancelled mineBlocks run must not start a fresh branch');
});

test('a read-only find scan ignores an earlier mining stop latch', async () => {
  const world = new MockWorld({ flat: true, guaranteedOres: false });
  world.setBlock({ x: 2, y: 63, z: 0 }, 'stone');
  world.setBlock({ x: 2, y: 64, z: 0 }, 'iron_ore');
  const bot = new MockBot({
    name: 'Bobthechicken', world, position: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }
  });
  const mining = new MiningController({ bot });
  mining.stop();
  const scan = await mining.findOresAsync({ radius: 8, limit: 4, only: 'iron_ore', honourStop: false });
  assert.equal(scan.cancelled, false);
  assert.equal(scan.state, 'completed');
  assert.equal(scan.candidates.length, 1);
});

test('the compatibility scan clamps a zero budget instead of reading the whole cube', () => {
  const world = new MockWorld({ flat: true, guaranteedOres: false });
  let reads = 0;
  const originalNameAt = world.blockNameAt.bind(world);
  world.blockNameAt = (x, y, z) => {
    reads += 1;
    return originalNameAt(x, y, z);
  };
  const bot = new MockBot({
    name: 'Bobthechicken', world, position: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }
  });
  const mining = new MiningController({ bot });
  // Virtual clock: one read costs 0.1 ms. This makes the budget deterministic
  // without a wall-clock assertion. The pre-fix default with budgetMs:0 read
  // all 41x41x21 positions (~35k); the fix clamps it to 250 virtual ms.
  const realNow = Date.now;
  let virtual = 0;
  Date.now = () => { virtual += 0.1; return virtual; };
  try {
    mining.findOres({ radius: 20, budgetMs: 0 });
  } finally {
    Date.now = realNow;
  }
  assert.ok(reads > 0, 'the scan must actually read the world');
  assert.ok(reads < 10000, `a zero-budget compatibility scan read ${reads} blocks`);
});

test('the scan budget constants use a real slice bound rather than a timeout increase', () => {
  assert.ok(MINING_SCAN_SLICE_MS > 0 && MINING_SCAN_SLICE_MS <= 10);
});

test('mineNearby resumes a budget-truncated scan before sinking a blind shaft', async () => {
  const { bot } = controlledBot({ ores: [{ x: 2, y: 64, z: 0, name: 'iron_ore' }] });
  const mining = new MiningController({ bot });
  let calls = 0;
  // The first scan is cut short by its budget before it reaches the ore; the
  // resumed scan (same cursor) finds it.
  mining.findOresAsync = async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: true, candidates: [], truncated: true, cancelled: false, generation: null, dimension: null };
    }
    return {
      ok: true, truncated: false, cancelled: false, generation: null, dimension: null,
      candidates: [{ x: 2, y: 64, z: 0, name: 'iron_ore' }]
    };
  };
  mining.mineOre = async () => ({ ok: true, drop: 'raw_iron' });
  mining.ensurePickaxeFor = async () => ({ ok: true, required: 2, have: 4, skipped: true });
  mining._returnToZoneIfNeeded = async () => ({ ok: true });
  bot.collectDrops = async () => {};

  const result = await mining.mineNearby({ radius: 8, limit: 1, only: 'iron_ore' });
  assert.ok(calls >= 2, `the truncated scan was not resumed (${calls} scans)`);
  assert.equal(result.mined, 1);
  assert.equal(result.code, undefined, 'a resumed scan must not report SCAN_TRUNCATED');
});

test('a genuinely empty world still stops resuming and reports the truncation', async () => {
  const { bot } = controlledBot({ ores: [] });
  const mining = new MiningController({ bot });
  let calls = 0;
  mining.findOresAsync = async () => {
    calls += 1;
    return { ok: true, candidates: [], truncated: true, cancelled: false, generation: null, dimension: null };
  };
  mining.mineOre = async () => ({ ok: true });
  mining.ensurePickaxeFor = async () => ({ ok: true, required: 0, skipped: true });
  mining._returnToZoneIfNeeded = async () => ({ ok: true });
  bot.collectDrops = async () => {};
  const result = await mining.mineNearby({ radius: 8, limit: 1, only: 'iron_ore' });
  assert.equal(calls, 4, `resumes are bounded (${calls} scans)`);
  assert.equal(result.code, 'SCAN_TRUNCATED');
});
