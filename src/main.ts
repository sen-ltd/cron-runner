#!/usr/bin/env node
// CLI entrypoint for cron-runner.
//
//   cron-runner <config.json>               — run the scheduler until signalled
//   cron-runner <config.json> --dry-run     — print each job's next fire time
//   cron-runner <config.json> --list        — list configured jobs
//   cron-runner <config.json> --once JOB    — run one job immediately, then exit
//
// Exit codes:
//   0  clean shutdown (or --dry-run / --list / --once success)
//   1  config error, parse error, or job failure under --once
//   2  bad CLI arguments

import {
  loadConfigFromFile,
  ConfigError,
  type RunnerConfig,
  type JobConfig,
} from './config.js';
import { nextFire } from './cron.js';
import { makeLogger, stdoutWriter, type Logger } from './logger.js';
import { runJobOnce, defaultSpawn } from './runner.js';
import { startScheduler } from './scheduler.js';

export type Mode = 'run' | 'dry-run' | 'list' | 'once';

export interface CliOptions {
  configPath: string | null;
  mode: Mode;
  onceJob: string | null;
  help: boolean;
  version: boolean;
}

const HELP = `cron-runner — tiny in-process cron-style command scheduler.

USAGE
  cron-runner <config.json>             run scheduler until SIGINT/SIGTERM
  cron-runner <config.json> --dry-run   print next fire time for each job, exit
  cron-runner <config.json> --list      list configured jobs, exit
  cron-runner <config.json> --once JOB  run JOB once immediately, exit

OPTIONS
  -h, --help                show this help
  -v, --version             print version

EXIT CODES
  0  clean shutdown / success
  1  config error or --once failure
  2  bad CLI arguments

CONFIG FORMAT (JSON)
  {
    "jobs": [
      {
        "name": "backup",
        "schedule": "0 */4 * * *",
        "command": "sh -c 'echo hello'",
        "timeout_ms": 60000,
        "max_retries": 2,
        "jitter_ms": 5000
      }
    ]
  }
`;

const VERSION = '0.1.0';

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    configPath: null,
    mode: 'run',
    onceJob: null,
    help: false,
    version: false,
  };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === '-h' || a === '--help') {
      opts.help = true;
      i++;
      continue;
    }
    if (a === '-v' || a === '--version') {
      opts.version = true;
      i++;
      continue;
    }
    if (a === '--dry-run') {
      opts.mode = 'dry-run';
      i++;
      continue;
    }
    if (a === '--list') {
      opts.mode = 'list';
      i++;
      continue;
    }
    if (a === '--once') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) {
        throw new Error('--once requires a job name');
      }
      opts.mode = 'once';
      opts.onceJob = v;
      i += 2;
      continue;
    }
    if (a.startsWith('--')) {
      throw new Error(`unknown option: ${a}`);
    }
    if (opts.configPath !== null) {
      throw new Error(`unexpected positional arg: ${a}`);
    }
    opts.configPath = a;
    i++;
  }
  return opts;
}

function printList(cfg: RunnerConfig, logger: Logger): void {
  // Non-log plain output so humans can eyeball it.
  process.stdout.write('jobs:\n');
  for (const j of cfg.jobs) {
    process.stdout.write(
      `  ${j.name}  schedule="${j.schedule}"  timeout=${j.timeoutMs}ms  retries=${j.maxRetries}  jitter=${j.jitterMs}ms\n`,
    );
  }
  logger.info('listed jobs', { count: cfg.jobs.length });
}

function printDryRun(cfg: RunnerConfig): void {
  const from = new Date();
  process.stdout.write(`now: ${from.toISOString()}\n`);
  for (const j of cfg.jobs) {
    const next = nextFire(j.cron, from);
    const at = next ? next.toISOString() : 'never';
    process.stdout.write(`  ${j.name}  schedule="${j.schedule}"  next=${at}\n`);
  }
}

function findJob(cfg: RunnerConfig, name: string): JobConfig | null {
  for (const j of cfg.jobs) if (j.name === name) return j;
  return null;
}

export interface MainDeps {
  logger?: Logger;
  // Hook used by tests so we don't actually run a scheduler forever.
  runForever?: (cfg: RunnerConfig, logger: Logger) => Promise<void>;
}

async function defaultRunForever(
  cfg: RunnerConfig,
  logger: Logger,
): Promise<void> {
  const shutdown = new AbortController();
  const handle = startScheduler(cfg.jobs, {
    logger,
    runner: { logger, spawn: defaultSpawn },
  }, { shutdownSignal: shutdown.signal });

  let shuttingDown = false;
  const onSignal = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown signal received', { signal: sig });
    shutdown.abort();
    handle.stop();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  // Wait for in-flight jobs to drain, then exit.
  await handle.drain();
  logger.info('shutdown complete');
}

export async function main(
  argv: string[],
  deps: MainDeps = {},
): Promise<number> {
  const logger = deps.logger ?? makeLogger(stdoutWriter);

  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`cron-runner: ${(e as Error).message}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.version) {
    process.stdout.write(`cron-runner ${VERSION}\n`);
    return 0;
  }
  if (opts.configPath === null) {
    process.stderr.write('cron-runner: missing <config.json>\n');
    return 2;
  }

  let cfg: RunnerConfig;
  try {
    cfg = loadConfigFromFile(opts.configPath);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`cron-runner: ${e.message}\n`);
      return 1;
    }
    throw e;
  }

  if (opts.mode === 'list') {
    printList(cfg, logger);
    return 0;
  }
  if (opts.mode === 'dry-run') {
    printDryRun(cfg);
    return 0;
  }
  if (opts.mode === 'once') {
    const job = findJob(cfg, opts.onceJob!);
    if (!job) {
      process.stderr.write(
        `cron-runner: unknown job "${opts.onceJob}"\n`,
      );
      return 1;
    }
    const ok = await runJobOnce(job, { logger });
    return ok ? 0 : 1;
  }

  const runForever = deps.runForever ?? defaultRunForever;
  await runForever(cfg, logger);
  return 0;
}

const isDirect = import.meta.url === `file://${process.argv[1]}`;
if (isDirect) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`cron-runner: ${e?.message ?? e}\n`);
      process.exit(2);
    },
  );
}
