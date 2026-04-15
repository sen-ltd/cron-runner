import { describe, it, expect } from 'vitest';
import {
  startScheduler,
  computeNextDelayMs,
  type SetTimer,
} from '../src/scheduler.js';
import { parseCron } from '../src/cron.js';
import { makeLogger } from '../src/logger.js';
import type { JobConfig } from '../src/config.js';
import type { SpawnFn } from '../src/runner.js';

function job(overrides: Partial<JobConfig> = {}): JobConfig {
  return {
    name: 'a',
    schedule: '* * * * *',
    cron: parseCron('* * * * *'),
    command: 'true',
    timeoutMs: 5000,
    maxRetries: 0,
    jitterMs: 0,
    ...overrides,
  };
}

// Fake timer queue that lets tests advance time manually.
function makeFakeTimer() {
  type Pending = { fn: () => void; at: number };
  let now = 0;
  const pending: Pending[] = [];
  const setTimer: SetTimer = (fn, delay) => {
    const entry = { fn, at: now + delay };
    pending.push(entry);
    return {
      cancel: () => {
        const i = pending.indexOf(entry);
        if (i >= 0) pending.splice(i, 1);
      },
    };
  };
  return {
    setTimer,
    currentTime: () => now,
    advanceTo: (t: number) => {
      now = t;
      // Fire any timers due, in order.
      while (true) {
        pending.sort((a, b) => a.at - b.at);
        const next = pending[0];
        if (!next || next.at > now) break;
        pending.shift();
        next.fn();
      }
    },
    pendingCount: () => pending.length,
  };
}

describe('computeNextDelayMs', () => {
  it('computes delay without jitter', () => {
    const j = job();
    const from = new Date(2026, 0, 5, 12, 0, 30);
    const got = computeNextDelayMs(j, from, () => 0)!;
    // Next fire is 12:01:00 → 30s away
    expect(got.delayMs).toBe(30_000);
  });

  it('adds jitter', () => {
    const j = job({ jitterMs: 5000 });
    const from = new Date(2026, 0, 5, 12, 0, 30);
    const got = computeNextDelayMs(j, from, () => 0.5)!;
    expect(got.delayMs).toBe(30_000 + 2500);
  });
});

describe('startScheduler', () => {
  it('schedules and dispatches a job', async () => {
    const timer = makeFakeTimer();
    const lines: string[] = [];
    const logger = makeLogger((l) => lines.push(l));
    let spawnCalls = 0;
    const spawn: SpawnFn = async () => {
      spawnCalls++;
      return { exitCode: 0, stdoutBytes: 0, stderrBytes: 0, timedOut: false };
    };
    const j = job();
    const start = new Date(2026, 0, 5, 12, 0, 30);
    const h = startScheduler(
      [j],
      {
        logger,
        now: () => new Date(start.getTime() + timer.currentTime()),
        setTimer: timer.setTimer,
        runner: { logger, spawn, sleep: async () => {} },
        random: () => 0,
      },
    );
    expect(timer.pendingCount()).toBe(1);
    // Fire the first scheduled tick.
    timer.advanceTo(30_000);
    // Let the async runner settle.
    await new Promise((r) => setImmediate(r));
    expect(spawnCalls).toBe(1);
    // After run, it re-schedules.
    expect(timer.pendingCount()).toBe(1);
    h.stop();
  });

  it('stop() cancels pending timers', () => {
    const timer = makeFakeTimer();
    const logger = makeLogger(() => {});
    const h = startScheduler(
      [job()],
      {
        logger,
        now: () => new Date(2026, 0, 5),
        setTimer: timer.setTimer,
        random: () => 0,
      },
    );
    expect(timer.pendingCount()).toBe(1);
    h.stop();
    expect(timer.pendingCount()).toBe(0);
  });

  it('drain resolves when no jobs are in flight', async () => {
    const timer = makeFakeTimer();
    const logger = makeLogger(() => {});
    const h = startScheduler(
      [job()],
      {
        logger,
        now: () => new Date(2026, 0, 5),
        setTimer: timer.setTimer,
        random: () => 0,
      },
    );
    h.stop();
    // Already no inflight → drain should resolve immediately.
    await h.drain();
  });
});
