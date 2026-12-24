'use strict';

/**
 * Bounded in-memory job table for commands that outlive one HTTP request.
 *
 * Long-running work (a walk, a mining sweep, a build) is started here and the
 * request returns immediately with a job id. The command still runs through the
 * registry exactly once; this table only records lifecycle facts and never
 * claims a handler stopped when the caller merely detached. `cancel()` marks a
 * request; the operator surface sends the command's own `stop` action for a
 * real cancellation and the handler remains the only authority on whether the
 * work actually ended.
 */

const MAX_JOBS = 120;

function createJobStore({ limit = MAX_JOBS, now = () => Date.now() } = {}) {
  const jobs = new Map();
  let seq = 0;

  function trim() {
    // Only terminal jobs are evicted. If every retained job is still running the
    // table is allowed to grow: dropping a live record would let a poller lose
    // the only honest status for work that is still executing.
    while (jobs.size > limit) {
      let oldest = null;
      for (const job of jobs.values()) {
        if (!job.terminal) continue;
        if (!oldest || job.createdAt < oldest.createdAt) oldest = job;
      }
      if (!oldest) break;
      jobs.delete(oldest.id);
    }
  }

  function start({ name, args = [], scope = null, requestId = null, run }) {
    if (typeof run !== 'function') throw new Error('job requires a run function');
    const id = `job-${++seq}`;
    const job = {
      id,
      requestId: requestId || id,
      name,
      args,
      scope,
      state: 'accepted',
      terminal: false,
      cancelRequested: false,
      createdAt: now(),
      startedAt: null,
      finishedAt: null,
      error: null,
      code: null,
      result: null
    };
    jobs.set(id, job);
    trim();
    // A microtask is enough to let the HTTP response leave first; the handler
    // itself remains fully awaited and its own timeouts still apply.
    queueMicrotask(async () => {
      job.state = 'running';
      job.startedAt = now();
      try {
        const entry = await run();
        job.result = entry && entry.result ? entry.result : entry || null;
        job.code = (job.result && job.result.code) || null;
        // A refused job (a confirmation gate, a bad argument) carries its reason
        // inside the result. Promoting it means the job record answers "why"
        // without the caller having to dig into `result`.
        job.error = (job.result && job.result.ok === false
          ? (job.result.error || job.result.reason || job.result.note || null)
          : null);
        job.state = job.result && job.result.ok === false ? 'failed' : 'completed';
        job.terminal = true;
      } catch (err) {
        job.state = 'failed';
        job.error = err && err.message ? err.message : String(err);
        job.code = (err && err.code) || 'EXECUTION_ERROR';
        job.terminal = true;
      } finally {
        job.finishedAt = now();
        job.durationMs = job.startedAt === null ? 0 : job.finishedAt - job.startedAt;
      }
    });
    return snapshot(job);
  }

  function snapshot(job) {
    return {
      id: job.id,
      requestId: job.requestId,
      name: job.name,
      args: job.args,
      scope: job.scope,
      state: job.state,
      terminal: job.terminal,
      cancelRequested: job.cancelRequested,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs === undefined ? null : job.durationMs,
      error: job.error,
      code: job.code,
      result: job.result
    };
  }

  function get(id) {
    const job = jobs.get(String(id || ''));
    return job ? snapshot(job) : null;
  }

  function list(ids = null) {
    if (Array.isArray(ids) && ids.length) {
      return ids.map((id) => get(id)).filter(Boolean);
    }
    return [...jobs.values()].slice(-40).map(snapshot);
  }

  function cancel(id) {
    const job = jobs.get(String(id || ''));
    if (!job) return null;
    if (job.terminal) return snapshot(job);
    job.cancelRequested = true;
    job.state = 'cancel_requested';
    return snapshot(job);
  }

  return { start, get, list, cancel, get size() { return jobs.size; } };
}

module.exports = { createJobStore, MAX_JOBS };
