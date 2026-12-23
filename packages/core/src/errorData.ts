import { inspect } from "node:util";
import { isKestrelError } from "./errors.ts";
import { isRecord } from "./guards.ts";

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

const CHAIN_LIMIT = 10;

function chainOf(outer: unknown): unknown[] {
  const links = [outer];
  for (let link = causeOf(outer); link !== undefined && link !== null && links.length < CHAIN_LIMIT && !links.includes(link); link = causeOf(link)) links.push(link);
  return links;
}

function causeOf(link: unknown): unknown {
  return typeof link === "object" && link !== null ? Reflect.get(link, "cause") : undefined;
}

function errorText(error: Error): string {
  const members = error instanceof AggregateError && Array.isArray(error.errors) ? error.errors.slice(0, CHAIN_LIMIT).map((member: unknown) => textOf(member)).join("; ") : "";
  const text = [error.message, members].filter((part) => part !== "").join(": ") || error.name;
  const code: unknown = Reflect.get(error, "code");
  return typeof code === "string" && !text.includes(code) ? `${text} (${code})` : text;
}

function textOf(link: unknown): string {
  if (link instanceof Error) return errorText(link);
  if (isKestrelError(link)) return link.message;
  return typeof link === "string" ? link : inspect(link, { depth: 1, breakLength: Number.POSITIVE_INFINITY, maxStringLength: 200, maxArrayLength: 10 });
}

function namedText(link: unknown): string {
  const text = textOf(link);
  return link instanceof Error && link.name !== "Error" && !text.startsWith(link.name) ? `${link.name}: ${text}` : text;
}

function firstString(links: readonly unknown[], pick: (link: Record<string, unknown>) => unknown): string | undefined {
  for (const link of links) {
    const value = isRecord(link) ? pick(link) : undefined;
    if (typeof value === "string") return value;
  }
  return undefined;
}

/**
 * The log data of a failure, a `KestrelError` or anything that was thrown, for the `data` of a `Logger` call beside
 * the ids. For the log alone: it holds the texts of the causes, the stacks and the hint, which no answer may carry.
 */
export function errorData(failure: unknown): ErrorData {
  const links = chainOf(failure);
  const data: ErrorData = { error: textOf(failure) };
  if (links.length > 1) data.cause = links.slice(1).map(namedText).join(": ");
  if (isKestrelError(failure)) data.code = failure.code;
  const reason = firstString(links, (link) => (isRecord(link.details) ? link.details.reason : undefined));
  if (reason !== undefined) data.reason = reason;
  const hint = firstString(links, (link) => link.hint);
  if (hint !== undefined) data.hint = hint;
  const stacks = links.flatMap((link) => (link instanceof Error && typeof link.stack === "string" ? [link.stack] : []));
  if (stacks.length > 0) data.stack = stacks.join("\ncaused by: ");
  return data;
}
