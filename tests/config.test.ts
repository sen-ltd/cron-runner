import { describe, it, expect } from 'vitest';
import { validateConfig, ConfigError, loadConfigFromFile } from '../src/config.js';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('validateConfig', () => {
  it('accepts a valid minimal config', () => {
    const cfg = validateConfig({
      jobs: [
        { name: 'a', schedule: '* * * * *', command: 'sh -c "echo hi"' },
      ],
    });
    expect(cfg.jobs).toHaveLength(1);
    expect(cfg.jobs[0]!.timeoutMs).toBe(60_000);
    expect(cfg.jobs[0]!.maxRetries).toBe(0);
    expect(cfg.jobs[0]!.jitterMs).toBe(0);
  });

  it('parses optional fields', () => {
    const cfg = validateConfig({
      jobs: [
        {
          name: 'a',
          schedule: '*/5 * * * *',
          command: 'true',
          timeout_ms: 5000,
          max_retries: 3,
          jitter_ms: 1000,
        },
      ],
    });
    expect(cfg.jobs[0]!.timeoutMs).toBe(5000);
    expect(cfg.jobs[0]!.maxRetries).toBe(3);
    expect(cfg.jobs[0]!.jitterMs).toBe(1000);
  });

  it('rejects non-object top level', () => {
    expect(() => validateConfig('x')).toThrow(ConfigError);
    expect(() => validateConfig([])).toThrow(ConfigError);
  });

  it('rejects missing jobs array', () => {
    expect(() => validateConfig({})).toThrow(/jobs/);
  });

  it('rejects empty jobs array', () => {
    expect(() => validateConfig({ jobs: [] })).toThrow(/empty/);
  });

  it('rejects missing name', () => {
    expect(() =>
      validateConfig({ jobs: [{ schedule: '* * * * *', command: 'true' }] }),
    ).toThrow(/name/);
  });

  it('rejects invalid schedule', () => {
    expect(() =>
      validateConfig({
        jobs: [{ name: 'a', schedule: 'not-cron', command: 'true' }],
      }),
    ).toThrow(/invalid schedule/);
  });

  it('rejects duplicate names', () => {
    expect(() =>
      validateConfig({
        jobs: [
          { name: 'a', schedule: '* * * * *', command: 'true' },
          { name: 'a', schedule: '* * * * *', command: 'true' },
        ],
      }),
    ).toThrow(/duplicate/);
  });

  it('rejects negative timeout', () => {
    expect(() =>
      validateConfig({
        jobs: [
          {
            name: 'a',
            schedule: '* * * * *',
            command: 'true',
            timeout_ms: -1,
          },
        ],
      }),
    ).toThrow(/timeout_ms/);
  });

  it('rejects non-integer max_retries', () => {
    expect(() =>
      validateConfig({
        jobs: [
          {
            name: 'a',
            schedule: '* * * * *',
            command: 'true',
            max_retries: 1.5,
          },
        ],
      }),
    ).toThrow(/max_retries/);
  });
});

describe('loadConfigFromFile', () => {
  it('loads JSON from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cron-runner-'));
    try {
      const path = join(dir, 'c.json');
      writeFileSync(
        path,
        JSON.stringify({
          jobs: [
            { name: 'a', schedule: '* * * * *', command: 'echo hi' },
          ],
        }),
      );
      const cfg = loadConfigFromFile(path);
      expect(cfg.jobs[0]!.name).toBe('a');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing file', () => {
    expect(() => loadConfigFromFile('/no/such/file.json')).toThrow(ConfigError);
  });

  it('rejects malformed JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cron-runner-'));
    try {
      const path = join(dir, 'c.json');
      writeFileSync(path, '{ not json');
      expect(() => loadConfigFromFile(path)).toThrow(/valid JSON/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
