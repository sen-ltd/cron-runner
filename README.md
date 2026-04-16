# cron-runner

Tiny in-process cron-style command scheduler CLI. You give it a JSON config
listing jobs on cron schedules; it runs them inside a single long-lived
process with structured JSON logs, per-run timeouts, retries with exponential
backoff, jitter, and graceful shutdown. Zero runtime dependencies — just the
Node.js standard library.

Built for the case where **systemd timers** want root, **Docker Compose** has
no built-in cron, and you don't want to drop a 400 KB cron library into a
90 MB image for six scheduled shell commands.

## Why

The three usual answers all have friction:

- **systemd timers**: the right answer on a real host, but they need root and
  you have to ship two files per job (`foo.service`, `foo.timer`). They don't
  help inside containers.
- **Docker image with cron inside**: cron has no idea who your container's
  stdout belongs to, fires everything to `/var/log`, and dies silently if the
  daemon crashes.
- **External scheduler + sidecar**: full-size `node-cron` / `croniter` +
  `@nestjs/schedule` etc. are all capable, but they add dependencies and you
  still have to write the timeout / retry / log loop yourself.

`cron-runner` is what you drop into a compose sidecar when you want "run these
commands on these schedules, log what happened, survive SIGTERM cleanly."

## Quick start

```bash
docker build -t cron-runner .

cat > config.json << 'EOF'
{
  "jobs": [
    {
      "name": "heartbeat",
      "schedule": "*/5 * * * *",
      "command": "sh -c 'date -u +%FT%TZ'",
      "timeout_ms": 5000,
      "max_retries": 1,
      "jitter_ms": 2000
    }
  ]
}
EOF

# See what's configured
docker run --rm -v "$PWD":/work cron-runner /work/config.json --list

# See the next fire time for every job
docker run --rm -v "$PWD":/work cron-runner /work/config.json --dry-run

# Run one job immediately (great for testing from CI)
docker run --rm -v "$PWD":/work cron-runner /work/config.json --once heartbeat

# Run the scheduler foreground, Ctrl-C to stop
docker run --rm -v "$PWD":/work cron-runner /work/config.json
```

## Config format

A single JSON file:

```json
{
  "jobs": [
    {
      "name": "backup",
      "schedule": "0 */4 * * *",
      "command": "sh -c 'pg_dump $DB | gzip > /backups/$(date +%F).sql.gz'",
      "timeout_ms": 600000,
      "max_retries": 2,
      "jitter_ms": 5000
    },
    {
      "name": "cleanup",
      "schedule": "15 3 * * *",
      "command": "find /backups -mtime +14 -delete"
    }
  ]
}
```

Per-job fields:

| field | required | default | meaning |
|---|---|---|---|
| `name` | yes | — | Unique identifier used in logs and `--once` |
| `schedule` | yes | — | 5-field cron expression (minute hour dom month dow) |
| `command` | yes | — | Shell command, run via `sh -c` |
| `timeout_ms` | no | `60000` | Hard kill after this many ms |
| `max_retries` | no | `0` | Additional attempts after a failure |
| `jitter_ms` | no | `0` | Add `[0, jitter_ms)` ms to each fire time |

### Cron syntax

Standard 5-field Vixie cron:

```
 ┌─────────── minute (0-59)
 │ ┌───────── hour   (0-23)
 │ │ ┌─────── day of month (1-31)
 │ │ │ ┌───── month (1-12 or JAN-DEC)
 │ │ │ │ ┌─── day of week (0-6 or SUN-SAT, 7 = Sun)
 │ │ │ │ │
 * * * * *
```

Supported: `*`, numbers, `a-b` ranges, `a-b/step`, `*/step`, `a,b,c` lists, and
month / day-of-week names. When both day-of-month and day-of-week are
restricted, Vixie semantics apply — the job fires if **either** matches.

## Logs

One JSON object per line, written to stdout. Per-run logs look like this:

```json
{"event":"run","job":"heartbeat","started_at":"2026-04-15T12:00:00.012Z","finished_at":"2026-04-15T12:00:00.084Z","duration_ms":72,"exit_code":0,"stdout_bytes":21,"stderr_bytes":0,"attempt":1,"timed_out":false}
```

System events (scheduling decisions, shutdown) are also structured:

```json
{"event":"system","level":"info","message":"scheduled","time":"2026-04-15T12:00:00.000Z","job":"heartbeat","fire_at":"2026-04-15T12:05:00.000Z","delay_ms":299988}
```

Pipe to `jq`, dump to a file, or ingest with `vector` / `fluent-bit`. No
log-format flags, no runtime config — it's always one JSON object per line.

## Commands

```
cron-runner <config.json>             run scheduler until SIGINT/SIGTERM
cron-runner <config.json> --dry-run   print next fire time for each job, exit
cron-runner <config.json> --list      list configured jobs, exit
cron-runner <config.json> --once JOB  run JOB once immediately, exit
cron-runner --help
cron-runner --version
```

Exit codes:

- `0` — clean shutdown / `--list` / `--dry-run` / successful `--once`
- `1` — config error, failed `--once`, or unknown job
- `2` — bad CLI arguments

## Graceful shutdown

On `SIGINT` or `SIGTERM`:

1. Stop scheduling new runs immediately.
2. Send `SIGTERM` to any in-flight child via `AbortController`.
3. Wait for in-flight commands to exit.
4. Process exits 0.

If you need a hard kill, send `SIGKILL` — Node will die and Docker will take
anything below with it.

## Design notes

- **Zero runtime deps**. The cron parser, scheduler, runner, and logger are
  all hand-rolled TypeScript. The only third-party code that ships in the
  image is Node itself.
- **Pure parser**. `src/cron.ts` produces a `CronExpr` of precomputed value
  sets, then `nextFire` is a minute-by-minute linear search forward from the
  current time. For realistic schedules this terminates in a few thousand
  iterations; it's less than a millisecond and orders of magnitude simpler
  than an integer-lattice search.
- **Injectable clock and spawn**. `scheduler.ts` takes `now`, `setTimer`, and
  `random`; `runner.ts` takes a `spawn` function. Tests run the full dispatch
  loop synchronously against a fake timer queue and a fake spawn.
- **Timeouts via `AbortController`**. Each child process attempt creates a
  fresh `AbortController` chained to the process-wide shutdown signal. The
  `timeout_ms` fires `SIGKILL`; shutdown fires `SIGTERM`.

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

Requires Node.js ≥ 20. Only devDependencies; nothing ships in the runtime
image except compiled `dist/`.

## Tradeoffs

- **In-process only**. If `cron-runner` dies, it misses runs. There is no
  persistence of missed fires.
- **No clustering**. Two `cron-runner` processes on the same config will
  double-fire. Put it behind a single-replica service.
- **Minute resolution**. No seconds field, no sub-minute schedules.
- **No year field**. Vixie cron semantics only.

If you need any of those, reach for a real scheduler (nomad periodic,
kubernetes CronJob, Temporal, etc.). This is the "three-job sidecar" size.

## License

MIT. See [LICENSE](./LICENSE).

<!-- sen-publish:links -->
## Links

- 📝 記事: https://sen.ltd/portfolio/articles/cron-runner/
- 📝 dev.to: https://dev.to/sendotltd/writing-cron-semantics-in-100-lines-of-typescript-45k7
<!-- /sen-publish:links -->
