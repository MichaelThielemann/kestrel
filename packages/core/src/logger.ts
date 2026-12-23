import { inspect } from "node:util";
import { boundaryCast } from "./cast.ts";

export { errorData, type ErrorData } from "./errorData.ts";

export interface StepLog {
  runId: string;
  parentRunId?: string;
  requestId?: string;
  pipeline: string;
  step: string;
  ms: number;
  outcome: "ok" | `fail(${string})` | "error";
}

/**
 * Takes the log lines of a server. `message` says what happened and to what; `data` holds the rest, a failure under
 * the keys of {@link ErrorData}. The keys `time`, `level` and `message` belong to the line itself.
 */
export interface Logger {
  step(entry: StepLog): void;
  info(message: string, data?: Record<string, unknown>): void;
  warn?(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export function logWarn(logger: Logger, message: string, data?: Record<string, unknown>): void {
  if (logger.warn) logger.warn(message, data);
  else logger.info(message, data);
}

export function localIso(date: Date): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset}`;
}

const RESERVED = ["time", "level", "message"] as const;

function errorFields(error: Error): Record<string, unknown> {
  const code: unknown = Reflect.get(error, "code");
  const { name, message, stack, cause } = error;
  return {
    name,
    message,
    ...(code === undefined ? {} : { code }),
    stack,
    ...(cause === undefined ? {} : { cause }),
    ...(error instanceof AggregateError ? { errors: boundaryCast<unknown[]>(error.errors, "host") } : {}),
  };
}

const withErrors = (_key: string, value: unknown): unknown => (value instanceof Error ? errorFields(value) : value);

function isFlat(value: unknown): boolean {
  return value === null || (typeof value !== "object" && typeof value !== "bigint");
}

function allFlat(data: Record<string, unknown>): boolean {
  for (const key in data) if (!isFlat(data[key])) return false;
  return true;
}

function lineOf(level: string, message: string, data: Record<string, unknown>): string {
  const own = { time: localIso(new Date()), level, message };
  const line: Record<string, unknown> = { ...own, ...data };
  if ("time" in data || "level" in data || "message" in data) {
    Object.assign(line, own);
    for (const key of RESERVED) if (key in data) line[`data.${key}`] = data[key];
  }
  if (allFlat(data)) return JSON.stringify(line);
  try {
    return JSON.stringify(line, withErrors);
  } catch {
    return JSON.stringify(Object.fromEntries(Object.entries(line).map(([key, value]) => [key, isFlat(value) ? value : inspect(value, { depth: 3 })])));
  }
}

/**
 * Writes one JSON line per call, `warn` and `error` to stderr and the rest to stdout. An `Error` in the data prints
 * with its name, message, code, stack and causes. Data under `time`, `level` or `message` stands under `data.time`,
 * `data.level` or `data.message`, so it never replaces what the line itself says.
 */
export const consoleLogger: Logger = {
  step(entry) {
    console.log(JSON.stringify({ time: localIso(new Date()), level: "step", ...entry }));
  },
  info(message, data = {}) {
    console.log(lineOf("info", message, data));
  },
  warn(message, data = {}) {
    console.warn(lineOf("warn", message, data));
  },
  error(message, data = {}) {
    console.error(lineOf("error", message, data));
  },
};

export const silentLogger: Logger = {
  step() {},
  info() {},
  warn() {},
  error() {},
};
