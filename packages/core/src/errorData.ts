import { causeChain, isError, memberOf, stringMember } from "./causes.ts";
import { isKestrelError } from "./errors.ts";
import { errorCodeOf } from "./errorCode.ts";

/** What a log line says about a failure, read along its `cause` chain from the outside in. */
export interface ErrorData extends Record<string, unknown> {
  /** The text of the failure itself. */
  error: string;
  /** The texts of its causes, the outer one first, joined with `: `. */
  cause?: string;
  /** The code of a `KestrelError`. */
  code?: string;
  /** The first `details.reason` of the chain. */
  reason?: string;
  /** The first `hint` of the chain. */
  hint?: string;
  /** The stack of every `Error` of the chain. */
  stack?: string;
}

const TEXT_LIMIT = 4000;
const NAME_LIMIT = 200;
const STACK_LIMIT = 12_000;
const MEMBER_LIMIT = 10;
const MEMBER_DEPTH = 2;

/** What stands in a log line for a value that throws while it is read. */
export const UNREADABLE = "unreadable value";

/** A text cut to `limit` characters, with the number of those left out. */
export function limited(text: string, limit = TEXT_LIMIT): string {
  return text.length > limit ? `${text.slice(0, limit)}… (${text.length - limit} more characters)` : text;
}

/** The first members of an `AggregateError`, none for any other error. */
export function membersOf(error: Error): unknown[] {
  if (!(error instanceof AggregateError)) return [];
  try {
    const members = memberOf(error, "errors");
    return Array.isArray(members) ? members.slice(0, MEMBER_LIMIT) : [];
  } catch {
    return [];
  }
}

/** The name of a thrown `Error`, or the type of any other thrown value. */
export function thrownName(thrown: unknown): string {
  return isError(thrown) ? limited(stringMember(thrown, "name") || "Error", NAME_LIMIT) : typeof thrown;
}

/** The message of a thrown `Error`, with the name of the system behind it where Node has none for the error number, or the text of any other thrown value. */
export function thrownMessage(thrown: unknown): string {
  if (!(thrown instanceof Error)) return String(thrown);
  const code = errorCodeOf(thrown);
  return code === undefined || code === stringMember(thrown, "code") ? thrown.message : `${thrown.message} (${code})`;
}

/** The stack of an `Error` with its message and itself cut to a bounded length. */
export function stackOf(error: Error): string | undefined {
  const message = stringMember(error, "message") ?? "";
  const stack = stringMember(error, "stack");
  return stack === undefined
    ? undefined
    : limited(message.length > TEXT_LIMIT ? stack.replace(message, () => limited(message)) : stack, STACK_LIMIT);
}

function withKnown(text: string, known: readonly (string | undefined)[]): string {
  const missing = known.flatMap((part) =>
    part === undefined || text.includes(part) ? [] : [limited(part, NAME_LIMIT)],
  );
  return missing.length === 0 ? text : `${text} (${missing.join(", ")})`;
}

function errorText(error: Error, depth: number): string {
  const members =
    depth < MEMBER_DEPTH
      ? membersOf(error)
          .map((member) => textOf(member, depth + 1))
          .join("; ")
      : "";
  const text =
    [stringMember(error, "message") ?? "", members].filter((part) => part !== "").join(": ") || thrownName(error);
  const request = stringMember(memberOf(error, "$metadata"), "requestId");
  return withKnown(limited(text), [errorCodeOf(error), request === undefined ? undefined : `request ${request}`]);
}

function objectText(value: object): string {
  const type = limited(
    stringMember(memberOf(Object.getPrototypeOf(value), "constructor"), "name") || "object",
    NAME_LIMIT,
  );
  const message = stringMember(value, "message");
  return withKnown(limited(message === undefined ? type : `${type}: ${message}`), [stringMember(value, "code")]);
}

/**
 * The text of a failure or of anything that was thrown. Of an object that is neither an `Error` nor a `KestrelError`
 * it names the type, the `message` and the `code` only, since the other members may hold what no log may.
 */
export function textOf(value: unknown, depth = 0): string {
  try {
    if (isError(value)) return errorText(value, depth);
    if (isKestrelError(value)) return limited(value.message);
    if (typeof value === "string") return limited(value);
    if (typeof value === "object" && value !== null) return objectText(value);
    return typeof value === "function" ? "function" : String(value);
  } catch {
    return UNREADABLE;
  }
}

function namedText(link: unknown): string {
  const text = textOf(link);
  const name = thrownName(link);
  return isError(link) && name !== "Error" && !text.startsWith(name) ? `${name}: ${text}` : text;
}

function firstString(links: readonly unknown[], pick: (link: unknown) => string | undefined): string | undefined {
  for (const link of links) {
    const value = isError(link) || isKestrelError(link) ? pick(link) : undefined;
    if (value !== undefined) return limited(value);
  }
  return undefined;
}

/**
 * The log data of a failure, a `KestrelError` or anything that was thrown, for the `data` of a `Logger` call beside
 * the ids. For the log alone: it holds the texts of the causes, the stacks and the hint, which no answer may carry.
 * It never throws, whatever it is given, and every text it returns has a bounded length.
 */
export function errorData(failure: unknown): ErrorData {
  const links = causeChain(failure);
  const data: ErrorData = { error: textOf(failure) };
  if (links.length > 1) data.cause = links.slice(1).map(namedText).join(": ");
  if (isKestrelError(failure)) data.code = failure.code;
  const reason = firstString(links, (link) => stringMember(memberOf(link, "details"), "reason"));
  if (reason !== undefined) data.reason = reason;
  const hint = firstString(links, (link) => stringMember(link, "hint"));
  if (hint !== undefined) data.hint = hint;
  const stacks = links.flatMap((link) => (isError(link) ? (stackOf(link) ?? []) : []));
  if (stacks.length > 0) data.stack = stacks.join("\ncaused by: ");
  return data;
}
