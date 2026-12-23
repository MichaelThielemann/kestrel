import { isError, memberOf, stringMember } from "./causes.ts";
import { errorData, limited, membersOf, stackOf, textOf, thrownName, UNREADABLE } from "./errorData.ts";
import { isKestrelError } from "./errors.ts";

export { errorData, thrownName, type ErrorData } from "./errorData.ts";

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

const RESERVED: ReadonlySet<string> = new Set(["time", "level", "message"]);
const ERRORS_PER_LINE = 20;
const DEPTH_LIMIT = 50;
const LINE_LIMIT = 64_000;
const MESSAGE_LIMIT = 16_000;
const SHORT_TEXT = 200;
const VALUE_LENGTH = 6;
const CUT = "[cut]";

interface LineState {
  open: Set<object>;
  errorsLeft: number;
  left: number;
}

function knownMembers(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const known: Record<string, unknown> = {};
  for (const key of keys) {
    const member = memberOf(value, key);
    if (typeof member === "string") known[key] = limited(member);
    else if (typeof member === "number") known[key] = member;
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
    name: thrownName(error),
    message: limited(stringMember(error, "message") ?? ""),
    ...knownMembers(error, ["code", "errno", "syscall", "path"]),
    ...(Object.keys(metadata).length === 0 ? {} : { $metadata: metadata }),
    stack: stackOf(error),
    ...(cause === undefined ? {} : { cause: linkField(cause) }),
    ...(members.length === 0 ? {} : { errors: members.map(linkField) }),
  };
}

function readMember(holder: object, key: string | number): unknown {
  try {
    return Reflect.get(holder, key);
  } catch {
    return UNREADABLE;
  }
}

function plainText(text: string, line: LineState): string {
  const head = text.length > line.left ? text.slice(0, Math.max(0, line.left)) : text;
  const length = head.length > SHORT_TEXT ? JSON.stringify(head).length : head.length;
  const kept = length > line.left ? Math.floor((line.left * head.length) / length) : head.length;
  line.left -= length;
  return limited(text, kept);
}

function plainList(list: readonly unknown[], line: LineState): unknown[] {
  const copy: unknown[] = [];
  for (let index = 0; index < list.length; index += 1) {
    if (line.left <= 0) return [...copy, CUT];
    copy.push(plain(readMember(list, index), line));
  }
  return copy;
}

function plainMembers(value: object, line: LineState, reserved?: ReadonlySet<string>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  const keys = Object.keys(value);
  for (let index = 0; index < keys.length; index += 1) {
    if (line.left <= 0) {
      copy[CUT] = keys.length - index;
      break;
    }
    const key = keys[index] ?? "";
    line.left -= key.length + 3;
    copy[key === "__proto__" || reserved?.has(key) === true ? `data.${key}` : key] = plain(readMember(value, key), line);
  }
  return copy;
}

function plainCopy(value: object, line: LineState): unknown {
  return Array.isArray(value) ? plainList(value, line) : plainMembers(value, line);
}

function plainObject(value: object, line: LineState): unknown {
  if (isError(value)) {
    line.errorsLeft -= 1;
    return line.errorsLeft < 0 ? plainText(textOf(value), line) : plainCopy(errorFields(value), line);
  }
  if (isKestrelError(value)) return plainCopy(errorData(value), line);
  const toJson: unknown = Reflect.get(value, "toJSON");
  if (typeof toJson !== "function") return plainCopy(value, line);
  const json: unknown = Reflect.apply(toJson, value, [""]);
  return typeof json === "object" && json !== null && !isError(json) && !isKestrelError(json) ? plainCopy(json, line) : plain(json, line);
}

function plain(value: unknown, line: LineState): unknown {
  line.left -= VALUE_LENGTH;
  if (typeof value === "string") return plainText(value, line);
  if (typeof value === "bigint") return plainText(String(value), line);
  if (typeof value === "function") return undefined;
  if (typeof value !== "object" || value === null) return value;
  if (line.open.has(value)) return "[circular]";
  if (line.open.size >= DEPTH_LIMIT) return "[object]";
  line.open.add(value);
  try {
    return plainObject(value, line);
  } catch {
    return UNREADABLE;
  } finally {
    line.open.delete(value);
  }
}

function lineFields(data: unknown, line: LineState): Record<string, unknown> {
  if (data === null) return {};
  if (typeof data !== "object") return { data: plain(data, line) };
  line.open.add(data);
  try {
    return plainMembers(isError(data) ? errorFields(data) : data, line, RESERVED);
  } catch {
    return { data: UNREADABLE };
  }
}

function lineOf(level: string, message: unknown, data: unknown): string {
  const line: LineState = { open: new Set(), errorsLeft: ERRORS_PER_LINE, left: LINE_LIMIT };
  const text = plain(typeof message === "string" ? limited(message, MESSAGE_LIMIT) : message, line);
  return JSON.stringify({ time: localIso(new Date()), level, message: text, ...lineFields(data, line) });
}

/**
 * Writes one JSON line per call, `warn` and `error` to stderr and the rest to stdout. An `Error` in the data prints
 * with its name, message, stack and causes, and of its other members only `code`, `errno`, `syscall`, `path`,
 * `$metadata.httpStatusCode` and `$metadata.requestId`, wherever it stands and whatever its own `toJSON` answers. A
 * `KestrelError` prints as its {@link errorData}, a `BigInt` as its digits, a circle as `[circular]`, data nested deeper
 * than 50 levels as `[object]` and a member that cannot be read as `unreadable value`. A line holds about 64 000
 * characters: a longer text says how many are missing, and `[cut]` stands where members were left out, with their
 * number in an object. Data under `time`, `level` or `message` stands under `data.time`,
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
