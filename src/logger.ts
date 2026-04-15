// JSON line logger. Writes one JSON object per line to the provided stream.
// We accept an injectable `write` so tests can capture output as strings
// without monkey-patching process.stdout.

export type Writer = (line: string) => void;

export interface RunLog {
  event: 'run';
  job: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
  exit_code: number | null;
  stdout_bytes: number;
  stderr_bytes: number;
  attempt: number;
  timed_out: boolean;
  error?: string;
}

export interface SystemLog {
  event: 'system';
  level: 'info' | 'warn' | 'error';
  message: string;
  time: string;
  // Optional extras.
  [k: string]: unknown;
}

export type LogLine = RunLog | SystemLog;

export function makeLogger(writer: Writer) {
  return {
    run(r: RunLog): void {
      writer(JSON.stringify(r));
    },
    info(message: string, extra: Record<string, unknown> = {}): void {
      const line: SystemLog = {
        event: 'system',
        level: 'info',
        message,
        time: new Date().toISOString(),
        ...extra,
      };
      writer(JSON.stringify(line));
    },
    warn(message: string, extra: Record<string, unknown> = {}): void {
      const line: SystemLog = {
        event: 'system',
        level: 'warn',
        message,
        time: new Date().toISOString(),
        ...extra,
      };
      writer(JSON.stringify(line));
    },
    error(message: string, extra: Record<string, unknown> = {}): void {
      const line: SystemLog = {
        event: 'system',
        level: 'error',
        message,
        time: new Date().toISOString(),
        ...extra,
      };
      writer(JSON.stringify(line));
    },
  };
}

export type Logger = ReturnType<typeof makeLogger>;

// Default logger writes to stdout, newline-terminated.
export function stdoutWriter(line: string): void {
  process.stdout.write(`${line}\n`);
}
