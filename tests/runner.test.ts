import { describe, it, expect } from 'vitest';
import { runJobOnce, backoffMs, type SpawnFn } from '../src/runner.js';
import { makeLogger, type RunLog } from '../src/logger.js';
import type { JobConfig } from '../src/config.js';
import { parseCron } from '../src/cron.js';

function makeJob(overrides: Partial<JobConfig> = {}): JobConfig {
  return {
    name: 'test',
    schedule: '* * * * *',
    cron: parseCron('* * * * *'),
    command: 'true',
    timeoutMs: 5000,
    maxRetries: 0,
    jitterMs: 0,
    ...overrides,
  };
}

function capture() {
  const lines: string[] = [];
  const logger = makeLogger((l) => lines.push(l));
  return {
    logger,
    lines,
    runs(): RunLog[] {
      return lines
        .map((l) => JSON.parse(l))
        .filter((o) => o.event === 'run') as RunLog[];
    },
  };
}

describe('backoffMs', () => {
  it('grows exponentially and caps at 30s', () => {
    expect(backoffMs(0)).toBe(100);
    expect(backoffMs(1)).toBe(200);
    expect(backoffMs(2)).toBe(400);
    expect(backoffMs(20)).toBe(30_000);
  });
});

describe('runJobOnce', () => {
  it('returns true on exit 0', async () => {
    const spawn: SpawnFn = async () => ({
      exitCode: 0,
      stdoutBytes: 3,
      stderrBytes: 0,
      timedOut: false,
    });
    const { logger, runs } = capture();
    const ok = await runJobOnce(makeJob(), { logger, spawn, sleep: async () => {} });
    expect(ok).toBe(true);
    const r = runs();
    expect(r).toHaveLength(1);
    expect(r[0]!.exit_code).toBe(0);
    expect(r[0]!.attempt).toBe(1);
    expect(r[0]!.stdout_bytes).toBe(3);
  });

  it('retries on failure up to max_retries', async () => {
    let calls = 0;
    const spawn: SpawnFn = async () => {
      calls++;
      return {
        exitCode: calls < 3 ? 1 : 0,
        stdoutBytes: 0,
        stderrBytes: 5,
        timedOut: false,
      };
    };
    const { logger, runs } = capture();
    const ok = await runJobOnce(
      makeJob({ maxRetries: 2 }),
      { logger, spawn, sleep: async () => {} },
    );
    expect(ok).toBe(true);
    expect(calls).toBe(3);
    const r = runs();
    expect(r.map((x) => x.attempt)).toEqual([1, 2, 3]);
  });

  it('gives up after exhausting retries', async () => {
    const spawn: SpawnFn = async () => ({
      exitCode: 1,
      stdoutBytes: 0,
      stderrBytes: 0,
      timedOut: false,
    });
    const { logger, runs } = capture();
    const ok = await runJobOnce(
      makeJob({ maxRetries: 2 }),
      { logger, spawn, sleep: async () => {} },
    );
    expect(ok).toBe(false);
    expect(runs()).toHaveLength(3);
  });

  it('records timed_out flag', async () => {
    const spawn: SpawnFn = async () => ({
      exitCode: null,
      stdoutBytes: 0,
      stderrBytes: 0,
      timedOut: true,
    });
    const { logger, runs } = capture();
    const ok = await runJobOnce(
      makeJob(),
      { logger, spawn, sleep: async () => {} },
    );
    expect(ok).toBe(false);
    expect(runs()[0]!.timed_out).toBe(true);
  });

  it('surfaces spawn error', async () => {
    const spawn: SpawnFn = async () => ({
      exitCode: null,
      stdoutBytes: 0,
      stderrBytes: 0,
      timedOut: false,
      error: 'ENOENT: sh',
    });
    const { logger, runs } = capture();
    const ok = await runJobOnce(
      makeJob(),
      { logger, spawn, sleep: async () => {} },
    );
    expect(ok).toBe(false);
    expect(runs()[0]!.error).toContain('ENOENT');
  });

  it('respects external abort signal before start', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const spawn: SpawnFn = async () => {
      throw new Error('should not be called');
    };
    const { logger } = capture();
    const ok = await runJobOnce(
      makeJob({ maxRetries: 2 }),
      { logger, spawn, sleep: async () => {} },
      { signal: ctl.signal },
    );
    expect(ok).toBe(false);
  });

  it('forwards abort signal into spawn', async () => {
    let seenSignal: AbortSignal | null = null;
    const spawn: SpawnFn = async ({ signal }) => {
      seenSignal = signal;
      return { exitCode: 0, stdoutBytes: 0, stderrBytes: 0, timedOut: false };
    };
    const { logger } = capture();
    const ctl = new AbortController();
    await runJobOnce(makeJob(), { logger, spawn, sleep: async () => {} }, { signal: ctl.signal });
    expect(seenSignal).not.toBeNull();
  });
});
