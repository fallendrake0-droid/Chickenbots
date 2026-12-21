#!/usr/bin/env node
'use strict';

/**
 * Sequential Live World soak/benchmark against a running dashboard.
 *
 *   node scripts/bench-world-view.js --url http://127.0.0.1:4180 --duration 600
 *
 * It rotates surface radius 20/32 and a voxel scan, records HTTP latency,
 * server scan time, the dashboard snapshot time and the client's own event-loop
 * delay. (Server heap is measured separately from /proc so this does not need
 * shell access from the browser-facing HTTP path.) It is deliberately
 * sequential: the page never overlaps requests, so this measures the real
 * polling path without manufacturing WORLD_BUSY.
 */

const http = require('node:http');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const base = String(option('url', 'http://127.0.0.1:4180')).replace(/\/$/, '');
const durationSec = Math.max(5, Number(option('duration', 60)) || 60);
const intervalMs = Math.max(1000, Number(option('interval', 5000)) || 5000);
const bot = option('bot', 'Bobthechicken');
const timeoutMs = Math.max(5000, Number(option('timeout', 20000)) || 20000);

const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();

function get(path, timeout = timeoutMs) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const req = http.get(`${base}${path}`, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let payload = null;
        try { payload = JSON.parse(body); } catch (_) { /* non-JSON */ }
        resolve({
          status: res.statusCode,
          ms: Number(process.hrtime.bigint() - started) / 1e6,
          payload
        });
      });
    });
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({
      status: 0,
      ms: Number(process.hrtime.bigint() - started) / 1e6,
      error: err.message
    }));
  });
}

const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[index].toFixed(2));
};

async function main() {
  const started = Date.now();
  const samples = [];
  let iteration = 0;
  let failures = 0;
  console.log(`world soak: ${base} for ${durationSec}s every ${intervalMs}ms (bot ${bot})`);
  while (Date.now() - started < durationSec * 1000) {
    iteration += 1;
    const voxel = iteration % 6 === 0;
    const radius = voxel ? 20 : iteration % 2 === 0 ? 32 : 20;
    const query = `/api/world?bot=${encodeURIComponent(bot)}&radius=${radius}&height=${voxel ? 32 : 64}${voxel ? '&mode=voxel' : ''}`;
    const response = await get(query);
    const scan = response.payload && response.payload.scan;
    const sample = {
      at: new Date().toISOString(),
      iteration,
      radius,
      mode: voxel ? 'voxel' : 'surface',
      status: response.status,
      ms: Number(response.ms.toFixed(1)),
      scanMs: scan ? scan.durationMs : null,
      lookups: scan ? scan.blockLookups : null,
      truncated: scan ? Boolean(scan.truncated) : null,
      cached: response.payload && response.payload.freshness ? Boolean(response.payload.freshness.cached) : null,
      clientHeapMb: Number((process.memoryUsage().heapUsed / 1048576).toFixed(1)),
      clientEventLoopMaxMs: Number((histogram.max / 1e6).toFixed(1)),
      error: response.error || (response.payload && response.payload.error) || null
    };
    histogram.reset();
    samples.push(sample);
    if (!response.status || response.status >= 500) failures += 1;
    console.log(JSON.stringify(sample));
    const remaining = durationSec * 1000 - (Date.now() - started);
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }
  histogram.disable();
  const ok = samples.filter((sample) => sample.status === 200);
  const latencies = ok.map((sample) => sample.ms);
  const scans = ok.map((sample) => sample.scanMs).filter((value) => Number.isFinite(value));
  const heaps = samples.map((sample) => sample.clientHeapMb);
  const lags = samples.map((sample) => sample.clientEventLoopMaxMs).filter(Number.isFinite);
  const summary = {
    base,
    durationMs: Date.now() - started,
    requests: samples.length,
    ok: ok.length,
    failures,
    statuses: samples.reduce((out, sample) => {
      out[sample.status] = (out[sample.status] || 0) + 1;
      return out;
    }, {}),
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), p99: percentile(latencies, 99), max: latencies.length ? Number(Math.max(...latencies).toFixed(2)) : null },
    scanMs: { p50: percentile(scans, 50), p95: percentile(scans, 95), p99: percentile(scans, 99), max: scans.length ? Number(Math.max(...scans).toFixed(2)) : null },
    clientHeapMb: { start: heaps[0], end: heaps[heaps.length - 1], max: heaps.length ? Math.max(...heaps) : null },
    clientEventLoopMaxMs: lags.length ? Number(Math.max(...lags).toFixed(1)) : null,
    truncated: samples.filter((sample) => sample.truncated).length,
    cached: samples.filter((sample) => sample.cached).length
  };
  console.log('SUMMARY', JSON.stringify(summary));
  if (!samples.length || failures) process.exitCode = 1;
}

main().catch((err) => {
  console.error('soak failed:', err.message);
  process.exitCode = 1;
});
