import { inspect } from "node:util";
import { isError, memberOf, stringMember } from "./causes.ts";
import { errorData, limited, membersOf, stackOf, textOf, UNREADABLE } from "./errorData.ts";
import { isKestrelError } from "./errors.ts";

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

const ERRORS_PER_LINE = 20;

function isFlat(value: unknown): boolean {
  return value === null || (typeof value !== "object" && typeof value !== "bigint");
}

function knownMembers(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const known: Record<string, unknown> = {};
  for (const key of keys) {
    const member = memberOf(value, key);
    if (typeof member === "string" || typeof member === "number") known[key] = member;
  }
  return known;
}

function linkField(link: unknown): unknown {
  if (isError(link)) return link;
  return isKestrelError(link) ? errorData(link) : textOf(link);
}

function errorFields(error: Error): Record<string, unknown> {
  const metadata = knownMembers(memberOf(error, "$metadata"), ["httpStatusCode", "requestId"]);
  const cause = memberOf(error, "cause");
  const members = membersOf(error);
  return {
    name: stringMember(error, "name"),
    message: limited(stringMember(error, "message") ?? ""),
    ...knownMembers(error, ["code", "errno", "syscall", "path"]),
    ...(Object.keys(metadata).length === 0 ? {} : { $metadata: metadata }),
    stack: stackOf(error),
    ...(cause === undefined ? {} : { cause: linkField(cause) }),
    ...(members.length === 0 ? {} : { errors: members.map(linkField) }),
  };
}

function withErrors(): (key: string, value: unknown) => unknown {
  let left = ERRORS_PER_LINE;
  return (_key, value) => {
    if (!isError(value)) return value;
    left -= 1;
    return left < 0 ? textOf(value) : errorFields(value);
  };
}

function printed(value: unknown): unknown {
  if (isFlat(value) || isError(value)) return value;
  try {
    return limited(inspect(value, { depth: 3 }));
  } catch {
    return UNREADABLE;
  }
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
    return JSON.stringify(line, withErrors());
  } catch {
    return JSON.stringify(Object.fromEntries(Object.entries(line).map(([key, value]) => [key, printed(value)])), withErrors());
  }
}

/**
 * Writes one JSON line per call, `warn` and `error` to stderr and the rest to stdout. An `Error` in the data prints
 * with its name, message, stack and causes, and of its other members `code`, `errno`, `syscall`, `path` and the
 * request id in `$metadata` alone. Data under `time`, `level` or `message` stands under `data.time`,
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
