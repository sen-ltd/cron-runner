// 5-field cron parser + next-fire-time computation.
// Zero dependencies, hand-rolled. Fields: minute hour dayOfMonth month dayOfWeek.
// Semantics follow Vixie cron: when both dayOfMonth and dayOfWeek are restricted
// (neither is `*`), a minute fires if the day matches EITHER field (OR).
//
// Next-fire is computed by a naive minute-by-minute linear search forward
// from `from + 1 minute`. For realistic cron expressions this terminates in
// at most ~527,040 steps (a year of minutes) before giving up. In practice
// every job fires within a few thousand minutes; the hot path is <1ms.

export type FieldKind =
  | 'minute'
  | 'hour'
  | 'dayOfMonth'
  | 'month'
  | 'dayOfWeek';

export interface CronField {
  kind: FieldKind;
  raw: string;
  // Precomputed set of allowed numeric values after expansion.
  values: Set<number>;
  // Was the original token literally `*` (or equivalent full-range)? Matters
  // for dom/dow OR semantics.
  isWildcard: boolean;
}

export interface CronExpr {
  source: string;
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

const BOUNDS: Record<FieldKind, { min: number; max: number }> = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dayOfMonth: { min: 1, max: 31 },
  month: { min: 1, max: 12 },
  dayOfWeek: { min: 0, max: 6 },
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronParseError';
  }
}

function resolveName(kind: FieldKind, tok: string): number | null {
  const lower = tok.toLowerCase();
  if (kind === 'month' && lower in MONTH_NAMES) return MONTH_NAMES[lower]!;
  if (kind === 'dayOfWeek' && lower in DOW_NAMES) return DOW_NAMES[lower]!;
  return null;
}

function parseNumber(kind: FieldKind, tok: string): number {
  const named = resolveName(kind, tok);
  if (named !== null) return named;
  if (!/^\d+$/.test(tok)) {
    throw new CronParseError(`invalid ${kind} value: ${tok}`);
  }
  let n = parseInt(tok, 10);
  // cron's day-of-week 7 collapses to 0 (Sunday).
  if (kind === 'dayOfWeek' && n === 7) n = 0;
  const { min, max } = BOUNDS[kind];
  if (n < min || n > max) {
    throw new CronParseError(
      `${kind} out of range: ${tok} (expected ${min}-${max})`,
    );
  }
  return n;
}

function expandRange(
  kind: FieldKind,
  startTok: string,
  endTok: string,
  step: number,
): number[] {
  const start = parseNumber(kind, startTok);
  const end = parseNumber(kind, endTok);
  if (start > end) {
    throw new CronParseError(`${kind} range reversed: ${startTok}-${endTok}`);
  }
  const out: number[] = [];
  for (let v = start; v <= end; v += step) out.push(v);
  return out;
}

function expandPart(kind: FieldKind, token: string): number[] {
  const { min, max } = BOUNDS[kind];

  // step form: base/step
  const slashIdx = token.indexOf('/');
  if (slashIdx !== -1) {
    const base = token.slice(0, slashIdx);
    const stepTok = token.slice(slashIdx + 1);
    if (!/^\d+$/.test(stepTok)) {
      throw new CronParseError(`invalid step in ${kind}: ${token}`);
    }
    const step = parseInt(stepTok, 10);
    if (step <= 0) {
      throw new CronParseError(`step must be > 0 in ${kind}: ${token}`);
    }
    if (base === '*' || base === '') {
      return expandRange(kind, String(min), String(max), step);
    }
    const dashIdx = base.indexOf('-');
    if (dashIdx !== -1) {
      return expandRange(kind, base.slice(0, dashIdx), base.slice(dashIdx + 1), step);
    }
    // "5/10" → from 5 to max stepping by 10
    const start = parseNumber(kind, base);
    const out: number[] = [];
    for (let v = start; v <= max; v += step) out.push(v);
    return out;
  }

  if (token === '*') {
    const out: number[] = [];
    for (let v = min; v <= max; v++) out.push(v);
    return out;
  }

  const dashIdx = token.indexOf('-');
  if (dashIdx !== -1) {
    return expandRange(kind, token.slice(0, dashIdx), token.slice(dashIdx + 1), 1);
  }

  return [parseNumber(kind, token)];
}

function parseField(kind: FieldKind, raw: string): CronField {
  if (raw === '') {
    throw new CronParseError(`empty ${kind} field`);
  }
  const trimmed = raw.trim();
  const values = new Set<number>();
  for (const tok of trimmed.split(',')) {
    for (const v of expandPart(kind, tok.trim())) values.add(v);
  }
  const { min, max } = BOUNDS[kind];
  const fullRange = max - min + 1;
  // Consider wildcard either literal `*` or a list that covers the whole range.
  const isWildcard = trimmed === '*' || trimmed === '*/1' || values.size === fullRange;
  return { kind, raw: trimmed, values, isWildcard };
}

export function parseCron(expression: string): CronExpr {
  const trimmed = expression.trim();
  if (trimmed === '') {
    throw new CronParseError('empty cron expression');
  }
  const tokens = trimmed.split(/\s+/);
  if (tokens.length !== 5) {
    throw new CronParseError(
      `expected 5 fields, got ${tokens.length}: "${expression}"`,
    );
  }
  return {
    source: trimmed,
    minute: parseField('minute', tokens[0]!),
    hour: parseField('hour', tokens[1]!),
    dayOfMonth: parseField('dayOfMonth', tokens[2]!),
    month: parseField('month', tokens[3]!),
    dayOfWeek: parseField('dayOfWeek', tokens[4]!),
  };
}

// Does the cron expression match the given Date at minute precision?
export function matches(expr: CronExpr, d: Date): boolean {
  if (!expr.minute.values.has(d.getMinutes())) return false;
  if (!expr.hour.values.has(d.getHours())) return false;
  if (!expr.month.values.has(d.getMonth() + 1)) return false;

  const domOk = expr.dayOfMonth.values.has(d.getDate());
  // JS getDay(): 0=Sun..6=Sat — same as our internal numbering.
  const dowOk = expr.dayOfWeek.values.has(d.getDay());

  // Vixie cron OR-semantics: if both dom and dow are restricted, match either.
  // If one (or both) is wildcard, AND them.
  if (expr.dayOfMonth.isWildcard && expr.dayOfWeek.isWildcard) return true;
  if (expr.dayOfMonth.isWildcard) return dowOk;
  if (expr.dayOfWeek.isWildcard) return domOk;
  return domOk || dowOk;
}

// Compute the next fire time strictly after `from`. Returns null if no fire
// is found within `maxMinutes` (default ~2 years).
export function nextFire(
  expr: CronExpr,
  from: Date,
  maxMinutes = 60 * 24 * 366 * 2,
): Date | null {
  // Start at the next whole minute.
  const d = new Date(from.getTime());
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < maxMinutes; i++) {
    if (matches(expr, d)) return new Date(d.getTime());
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}
