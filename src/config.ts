// Config file loading and validation.
//
// A config is JSON: { "jobs": [ { name, schedule, command, ... } ] }.
// We validate shape + types, parse the cron, and return a normalized form.

import { readFileSync } from 'node:fs';
import { parseCron, CronParseError, type CronExpr } from './cron.js';

export interface RawJob {
  name: string;
  schedule: string;
  command: string;
  timeout_ms?: number;
  max_retries?: number;
  jitter_ms?: number;
}

export interface JobConfig {
  name: string;
  schedule: string;
  cron: CronExpr;
  command: string;
  timeoutMs: number;
  maxRetries: number;
  jitterMs: number;
}

export interface RunnerConfig {
  jobs: JobConfig[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

// Defaults for optional fields.
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 0;
const DEFAULT_JITTER_MS = 0;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validateJob(raw: unknown, idx: number): JobConfig {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`jobs[${idx}]: expected object`);
  }
  const name = raw['name'];
  if (typeof name !== 'string' || name.length === 0) {
    throw new ConfigError(`jobs[${idx}]: "name" must be a non-empty string`);
  }
  const schedule = raw['schedule'];
  if (typeof schedule !== 'string' || schedule.length === 0) {
    throw new ConfigError(
      `jobs[${idx}] ${name}: "schedule" must be a non-empty string`,
    );
  }
  const command = raw['command'];
  if (typeof command !== 'string' || command.length === 0) {
    throw new ConfigError(
      `jobs[${idx}] ${name}: "command" must be a non-empty string`,
    );
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (raw['timeout_ms'] !== undefined) {
    const v = raw['timeout_ms'];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
      throw new ConfigError(
        `jobs[${idx}] ${name}: "timeout_ms" must be a positive number`,
      );
    }
    timeoutMs = v;
  }

  let maxRetries = DEFAULT_MAX_RETRIES;
  if (raw['max_retries'] !== undefined) {
    const v = raw['max_retries'];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
      throw new ConfigError(
        `jobs[${idx}] ${name}: "max_retries" must be a non-negative integer`,
      );
    }
    maxRetries = v;
  }

  let jitterMs = DEFAULT_JITTER_MS;
  if (raw['jitter_ms'] !== undefined) {
    const v = raw['jitter_ms'];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new ConfigError(
        `jobs[${idx}] ${name}: "jitter_ms" must be a non-negative number`,
      );
    }
    jitterMs = v;
  }

  let cron;
  try {
    cron = parseCron(schedule);
  } catch (e) {
    if (e instanceof CronParseError) {
      throw new ConfigError(
        `jobs[${idx}] ${name}: invalid schedule "${schedule}": ${e.message}`,
      );
    }
    throw e;
  }

  return { name, schedule, cron, command, timeoutMs, maxRetries, jitterMs };
}

export function validateConfig(raw: unknown): RunnerConfig {
  if (!isPlainObject(raw)) {
    throw new ConfigError('config: expected top-level object');
  }
  const jobs = raw['jobs'];
  if (!Array.isArray(jobs)) {
    throw new ConfigError('config: "jobs" must be an array');
  }
  if (jobs.length === 0) {
    throw new ConfigError('config: "jobs" must not be empty');
  }
  const seen = new Set<string>();
  const parsed: JobConfig[] = [];
  for (let i = 0; i < jobs.length; i++) {
    const job = validateJob(jobs[i], i);
    if (seen.has(job.name)) {
      throw new ConfigError(`jobs[${i}]: duplicate name "${job.name}"`);
    }
    seen.add(job.name);
    parsed.push(job);
  }
  return { jobs: parsed };
}

export function loadConfigFromFile(path: string): RunnerConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new ConfigError(
      `failed to read config ${path}: ${(e as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(
      `config ${path} is not valid JSON: ${(e as Error).message}`,
    );
  }
  return validateConfig(parsed);
}
