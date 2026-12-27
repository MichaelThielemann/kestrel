export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  anyDay: boolean;
}

const RANGES = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["day of week", 0, 7],
] as const;

function parseField(
  field: string,
  label: string,
  min: number,
  max: number,
): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  let restricted = false;
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    if (rangePart === undefined || rangePart === "") throw new Error(`cron ${label}: empty entry in "${field}"`);
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`cron ${label}: invalid step in "${part}"`);
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
      if (stepPart !== undefined) restricted = true;
    } else {
      restricted = true;
      const [a, b] = rangePart.split("-");
      lo = Number(a);
      hi = b === undefined ? (stepPart === undefined ? lo : max) : Number(b);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        throw new Error(`cron ${label}: "${part}" is outside ${min}-${max}`);
      }
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values, restricted };
}

const DECIMAL = /^\d+$/;

function partProblem(part: string): string | undefined {
  const pieces = part.split("/");
  if (pieces.length > 2) return "has more than one /step";
  const [range = "", step] = pieces;
  if (step !== undefined && !DECIMAL.test(step)) return `step "${step}" is not a decimal number`;
  if (range === "*") return undefined;
  const bounds = range.split("-");
  if (bounds.length > 2) return "has more than one - in its range";
  if (bounds.some((bound) => bound === ""))
    return bounds.length === 2 ? "range needs a number on both sides of -" : undefined;
  const bad = bounds.find((bound) => !DECIMAL.test(bound));
  return bad === undefined ? undefined : `"${bad}" is not a decimal number`;
}

/**
 * The parts of a five-field expression outside the documented syntax (decimal numbers, `a-b`,
 * at most one `/step`), one message per part naming the field. A wrong field count yields none,
 * since `parseCron` rejects it for that reason.
 */
export function cronSyntaxProblems(expression: string): string[] {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== RANGES.length) return [];
  const problems: string[] = [];
  fields.forEach((field, i) => {
    const label = RANGES[i]?.[0] ?? "";
    for (const part of field.split(",")) {
      const problem = part === "" ? undefined : partProblem(part);
      if (problem !== undefined) problems.push(`${label} "${part}": ${problem}`);
    }
  });
  return problems;
}

export function parseCron(expression: string): CronSpec {
  const [minute, hour, dayOfMonth, month, dayOfWeek, ...rest] = expression.trim().split(/\s+/);
  if (
    minute === undefined ||
    hour === undefined ||
    dayOfMonth === undefined ||
    month === undefined ||
    dayOfWeek === undefined ||
    rest.length > 0
  ) {
    throw new Error(`cron expression "${expression}" must have 5 fields`);
  }
  const syntax = cronSyntaxProblems(expression);
  if (syntax.length > 0)
    throw new Error(`cron expression "${expression}" is outside the documented syntax: ${syntax.join("; ")}`);
  const [minuteRange, hourRange, dayOfMonthRange, monthRange, dayOfWeekRange] = RANGES;
  const parsed = {
    minute: parseField(minute, ...minuteRange),
    hour: parseField(hour, ...hourRange),
    dayOfMonth: parseField(dayOfMonth, ...dayOfMonthRange),
    month: parseField(month, ...monthRange),
    dayOfWeek: parseField(dayOfWeek, ...dayOfWeekRange),
  };
  const dow = parsed.dayOfWeek.values;
  if (dow.has(7)) {
    dow.delete(7);
    dow.add(0);
  }
  return {
    minute: parsed.minute.values,
    hour: parsed.hour.values,
    dayOfMonth: parsed.dayOfMonth.values,
    month: parsed.month.values,
    dayOfWeek: dow,
    anyDay: parsed.dayOfMonth.restricted && parsed.dayOfWeek.restricted,
  };
}

interface WallClock {
  minute: number;
  hour: number;
  dayOfMonth: number;
  month: number;
  dayOfWeek: number;
}

export type CronClock = (date: Date) => WallClock;

const processClock: CronClock = (date) => ({
  minute: date.getMinutes(),
  hour: date.getHours(),
  dayOfMonth: date.getDate(),
  month: date.getMonth() + 1,
  dayOfWeek: date.getDay(),
});

/** Whether `name` is an IANA time zone of this runtime; a fixed offset such as `+01:00` is none. */
export function isTimeZone(name: string): boolean {
  try {
    return !/^[+-]/.test(new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone);
  } catch {
    return false;
  }
}

/** Reads a moment as the wall clock of `timeZone`, or of the process when none is given. */
export function createCronClock(timeZone?: string): CronClock {
  if (timeZone === undefined) return processClock;
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  return (date) => {
    const parts = new Map(format.formatToParts(date).map((part) => [part.type, Number(part.value)]));
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? Number.NaN;
    const year = part("year");
    const month = part("month");
    const dayOfMonth = part("day");
    return {
      minute: part("minute"),
      hour: part("hour"),
      dayOfMonth,
      month,
      dayOfWeek: new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay(),
    };
  };
}

export function cronMatches(spec: CronSpec, date: Date, clock: CronClock = processClock): boolean {
  const at = clock(date);
  if (!spec.minute.has(at.minute) || !spec.hour.has(at.hour) || !spec.month.has(at.month)) return false;
  const domOk = spec.dayOfMonth.has(at.dayOfMonth);
  const dowOk = spec.dayOfWeek.has(at.dayOfWeek);
  return spec.anyDay ? domOk || dowOk : domOk && dowOk;
}
