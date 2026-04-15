import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { main, parseArgs } from '../src/main.js';
import { makeLogger } from '../src/logger.js';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('parseArgs', () => {
  it('parses config path', () => {
    const o = parseArgs(['/x/y.json']);
    expect(o.configPath).toBe('/x/y.json');
    expect(o.mode).toBe('run');
  });

  it('parses --dry-run', () => {
    const o = parseArgs(['c.json', '--dry-run']);
    expect(o.mode).toBe('dry-run');
  });

  it('parses --list', () => {
    const o = parseArgs(['c.json', '--list']);
    expect(o.mode).toBe('list');
  });

  it('parses --once JOB', () => {
    const o = parseArgs(['c.json', '--once', 'foo']);
    expect(o.mode).toBe('once');
    expect(o.onceJob).toBe('foo');
  });

  it('rejects --once without name', () => {
    expect(() => parseArgs(['c.json', '--once'])).toThrow(/requires/);
  });

  it('rejects unknown option', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/unknown/);
  });

  it('rejects two positional args', () => {
    expect(() => parseArgs(['a.json', 'b.json'])).toThrow(/positional/);
  });
});

describe('main', () => {
  let dir: string;
  let cfgPath: string;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let stdout: string;
  let stderr: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cron-runner-main-'));
    cfgPath = join(dir, 'c.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        jobs: [
          {
            name: 'echo',
            schedule: '*/5 * * * *',
            command: 'sh -c "echo hi"',
          },
        ],
      }),
    );
    stdout = '';
    stderr = '';
    stdoutSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: unknown) => {
        stdout += String(chunk);
        return true;
      });
    stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: unknown) => {
        stderr += String(chunk);
        return true;
      });
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('shows help', async () => {
    const code = await main(['--help']);
    expect(code).toBe(0);
    expect(stdout).toContain('cron-runner');
    expect(stdout).toContain('--dry-run');
  });

  it('shows version', async () => {
    const code = await main(['--version']);
    expect(code).toBe(0);
    expect(stdout).toContain('cron-runner ');
  });

  it('errors on missing config', async () => {
    const code = await main([]);
    expect(code).toBe(2);
    expect(stderr).toContain('missing');
  });

  it('errors on bad args', async () => {
    const code = await main(['--nope']);
    expect(code).toBe(2);
  });

  it('--list prints jobs', async () => {
    const code = await main([cfgPath, '--list']);
    expect(code).toBe(0);
    expect(stdout).toContain('echo');
    expect(stdout).toContain('*/5 * * * *');
  });

  it('--dry-run prints next fire times', async () => {
    const code = await main([cfgPath, '--dry-run']);
    expect(code).toBe(0);
    expect(stdout).toContain('next=');
    expect(stdout).toContain('echo');
  });

  it('--once runs a single job to completion', async () => {
    // Use a true-returning command so exit code is 0.
    const p = join(dir, 't.json');
    writeFileSync(
      p,
      JSON.stringify({
        jobs: [
          { name: 't', schedule: '* * * * *', command: 'true' },
        ],
      }),
    );
    const lines: string[] = [];
    const logger = makeLogger((l) => lines.push(l));
    const code = await main([p, '--once', 't'], { logger });
    expect(code).toBe(0);
    expect(lines.some((l) => JSON.parse(l).event === 'run')).toBe(true);
  });

  it('--once fails on unknown job name', async () => {
    const code = await main([cfgPath, '--once', 'nope']);
    expect(code).toBe(1);
    expect(stderr).toContain('unknown job');
  });

  it('errors on unreadable config', async () => {
    const code = await main(['/no/such/path.json']);
    expect(code).toBe(1);
    expect(stderr).toContain('failed to read');
  });

  it('run mode calls injected runForever', async () => {
    let called = false;
    const code = await main([cfgPath], {
      runForever: async () => {
        called = true;
      },
    });
    expect(code).toBe(0);
    expect(called).toBe(true);
  });
});
