// Runs one job: spawns the command, enforces timeout via AbortController,
// retries on failure with exponential backoff. The spawn function is injectable
// so tests can drive it with a fake child_process.
//
// "success" = exit code 0 AND not timed out. Anything else triggers a retry
// until max_retries is exhausted. Each attempt emits one run log line.

import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import type { JobConfig } from './config.js';
import type { Logger } from './logger.js';

export interface SpawnResult {
  exitCode: number | null;
  stdoutBytes: number;
  stderrBytes: number;
  timedOut: boolean;
  error?: string;
}

export interface SpawnOptions {
  command: string;
  timeoutMs: number;
  signal: AbortSignal;
}

export type SpawnFn = (opts: SpawnOptions) => Promise<SpawnResult>;

// Default spawn: uses node:child_process with sh -c so command strings can
// include pipes / redirects without the caller having to tokenize.
export const defaultSpawn: SpawnFn = ({ command, timeoutMs, signal }) => {
  return new Promise((resolve) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;

    // node: spawn with shell so `sh -c 'echo hi'` style commands work verbatim.
    const child: ChildProcess = nodeSpawn('sh', ['-c', command], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, timeoutMs);

    const abortHandler = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    };
    signal.addEventListener('abort', abortHandler, { once: true });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBytes += Buffer.byteLength(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrBytes += Buffer.byteLength(chunk);
    });

    const finalize = (exitCode: number | null, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abortHandler);
      resolve({ exitCode, stdoutBytes, stderrBytes, timedOut, error });
    };

    child.on('error', (err) => {
      finalize(null, err.message);
    });
    child.on('close', (code) => {
      finalize(code);
    });
  });
};

export interface RunnerDeps {
  spawn?: SpawnFn;
  logger: Logger;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

export interface RunOptions {
  // External abort signal used for graceful shutdown. Aborting cancels pending
  // retries and signals the in-flight spawn.
  signal?: AbortSignal;
}

// Exponential backoff: 100ms * 2^attempt capped at 30s. Tests can override via
// the injected sleep to skip real waits.
export function backoffMs(attempt: number): number {
  const base = 100 * Math.pow(2, attempt);
  return Math.min(base, 30_000);
}

export async function runJobOnce(
  job: JobConfig,
  deps: RunnerDeps,
  options: RunOptions = {},
): Promise<boolean> {
  const spawn = deps.spawn ?? defaultSpawn;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());
  const externalSignal = options.signal;

  const maxAttempts = job.maxRetries + 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (externalSignal?.aborted) {
      deps.logger.warn('run aborted before start', { job: job.name, attempt });
      return false;
    }

    // Per-attempt controller, chained to external abort if present.
    const ctl = new AbortController();
    const onExternalAbort = () => ctl.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const started = now();
    let result: SpawnResult;
    try {
      result = await spawn({
        command: job.command,
        timeoutMs: job.timeoutMs,
        signal: ctl.signal,
      });
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
    const finished = now();

    deps.logger.run({
      event: 'run',
      job: job.name,
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      duration_ms: finished.getTime() - started.getTime(),
      exit_code: result.exitCode,
      stdout_bytes: result.stdoutBytes,
      stderr_bytes: result.stderrBytes,
      attempt,
      timed_out: result.timedOut,
      ...(result.error ? { error: result.error } : {}),
    });

    const success = result.exitCode === 0 && !result.timedOut && !result.error;
    if (success) return true;

    if (attempt < maxAttempts) {
      if (externalSignal?.aborted) {
        deps.logger.warn('run aborted during retry wait', { job: job.name });
        return false;
      }
      await sleep(backoffMs(attempt - 1));
    }
  }
  return false;
}
