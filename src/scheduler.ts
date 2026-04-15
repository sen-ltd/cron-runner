// Scheduler: wakes up at each job's next fire time, dispatches the runner,
// then re-schedules. The key thing is that `now` and `setTimer` are injected
// so tests can run the whole scheduler synchronously with a fake clock.

import { nextFire } from './cron.js';
import type { JobConfig } from './config.js';
import { runJobOnce, type RunnerDeps } from './runner.js';
import type { Logger } from './logger.js';

export interface Timer {
  cancel(): void;
}

// Simplified setTimeout shape so tests can plug in a deterministic fake.
export type SetTimer = (fn: () => void, delayMs: number) => Timer;

export const realSetTimer: SetTimer = (fn, delayMs) => {
  const handle = setTimeout(fn, delayMs);
  return {
    cancel: () => clearTimeout(handle),
  };
};

export interface SchedulerDeps {
  now?: () => Date;
  setTimer?: SetTimer;
  logger: Logger;
  runner?: RunnerDeps;
  // Provide randomness for jitter in a test-friendly way.
  random?: () => number;
}

export interface SchedulerHandle {
  // Stop all future dispatches. Does not wait for in-flight runs — caller
  // should also trigger its shutdown signal for that.
  stop(): void;
  // Number of in-flight runs (test affordance).
  inflight(): number;
  // Promise that resolves when all currently running jobs have finished.
  drain(): Promise<void>;
}

export interface SchedulerOptions {
  shutdownSignal?: AbortSignal;
}

// Next fire for a job including jitter. We add [0, jitterMs) ms to the cron
// minute boundary so a group of jobs on the same schedule doesn't hammer the
// target system at the exact same instant.
export function computeNextDelayMs(
  job: JobConfig,
  from: Date,
  random: () => number,
): { fireAt: Date; delayMs: number } | null {
  const fire = nextFire(job.cron, from);
  if (!fire) return null;
  const jitter = job.jitterMs > 0 ? Math.floor(random() * job.jitterMs) : 0;
  const fireAt = new Date(fire.getTime() + jitter);
  const delayMs = Math.max(0, fireAt.getTime() - from.getTime());
  return { fireAt, delayMs };
}

export function startScheduler(
  jobs: JobConfig[],
  deps: SchedulerDeps,
  options: SchedulerOptions = {},
): SchedulerHandle {
  const now = deps.now ?? (() => new Date());
  const setTimer = deps.setTimer ?? realSetTimer;
  const random = deps.random ?? Math.random;
  const runnerDeps: RunnerDeps = deps.runner ?? { logger: deps.logger };

  let stopped = false;
  const timers = new Set<Timer>();
  let inflightCount = 0;
  let drainResolve: (() => void) | null = null;
  const drainPromise = new Promise<void>((resolve) => {
    drainResolve = resolve;
  });

  function maybeResolveDrain() {
    if (stopped && inflightCount === 0 && drainResolve) {
      drainResolve();
      drainResolve = null;
    }
  }

  function schedule(job: JobConfig): void {
    if (stopped) return;
    const next = computeNextDelayMs(job, now(), random);
    if (!next) {
      deps.logger.warn('no future fire time for job', { job: job.name });
      return;
    }
    deps.logger.info('scheduled', {
      job: job.name,
      fire_at: next.fireAt.toISOString(),
      delay_ms: next.delayMs,
    });
    const timer = setTimer(() => {
      timers.delete(timer);
      if (stopped) return;
      inflightCount++;
      runJobOnce(job, runnerDeps, { signal: options.shutdownSignal })
        .catch((err) => {
          deps.logger.error('runner threw', {
            job: job.name,
            error: (err as Error).message,
          });
        })
        .finally(() => {
          inflightCount--;
          if (!stopped) schedule(job);
          maybeResolveDrain();
        });
    }, next.delayMs);
    timers.add(timer);
  }

  for (const j of jobs) schedule(j);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      for (const t of timers) t.cancel();
      timers.clear();
      maybeResolveDrain();
    },
    inflight() {
      return inflightCount;
    },
    drain() {
      return drainPromise;
    },
  };
}
