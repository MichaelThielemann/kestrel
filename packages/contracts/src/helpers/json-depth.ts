import { failure, type KestrelError } from "../errors.ts";
import { isRecord } from "./guards.ts";

/**
 * The most lists and objects that may stand inside each other in the value of a `json` field, on every way that writes
 * one. Each step that reads a stored value takes one of this depth without running out of call stack.
 */
export const JSON_DEPTH_LIMIT = 512;

/** `details.reason` of a value over {@link JSON_DEPTH_LIMIT}. */
export const VALUE_TOO_DEEP = "value-too-deep";

/** What is wrong with a value over {@link JSON_DEPTH_LIMIT}. */
export const TOO_DEEP_CAUSE = `more than ${JSON_DEPTH_LIMIT} lists and objects stand inside each other in it`;
/** What to do about it before the next write. */
export const TOO_DEEP_FIX =
  "take out the lists and objects that only wrap others, or spread the content over several entries";

/** Whether more than {@link JSON_DEPTH_LIMIT} lists and objects stand inside each other in `value`. It needs no call stack of that depth, and stops at the first place that has more. */
export function nestsTooDeep(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const open: unknown[][] = [Array.isArray(value) ? value : Object.values(value)];
  const next: number[] = [0];
  while (open.length > 0) {
    const top = open.length - 1;
    const members = open[top] ?? [];
    const index = next[top] ?? 0;
    if (index >= members.length) {
      open.pop();
      next.pop();
      continue;
    }
    next[top] = index + 1;
    const member = members[index];
    if (typeof member !== "object" || member === null) continue;
    if (open.length >= JSON_DEPTH_LIMIT) return true;
    const inner: unknown[] = Array.isArray(member) ? member : Object.values(member);
    if (inner.length === 0) continue;
    open.push(inner);
    next.push(0);
  }
  return false;
}

/**
 * Hands `value` and everything inside it to `visit`, each list and object before its members and these in their order,
 * until `visit` answers `false`. It needs no call stack of the depth of `value`.
 */
export function visitValues(value: unknown, visit: (value: unknown) => boolean): void {
  const open: unknown[] = [value];
  while (open.length > 0) {
    const current = open.pop();
    if (!visit(current)) return;
    if (typeof current !== "object" || current === null) continue;
    const members: unknown[] = Array.isArray(current) ? current : Object.values(current);
    for (let index = members.length - 1; index >= 0; index -= 1) open.push(members[index]);
  }
}

/** The first field of `data` whose value {@link nestsTooDeep}. */
export function tooDeepField(data: Readonly<Record<string, unknown>>): string | undefined {
  return Object.keys(data).find((field) => nestsTooDeep(data[field]));
}

/** What is wrong with a field over the limit, to be put behind its name. */
export const TOO_DEEP_SENTENCE = `was not stored: ${TOO_DEEP_CAUSE}; ${TOO_DEEP_FIX}`;

/**
 * The refusal of a write because `field` of a `type` entry is over {@link JSON_DEPTH_LIMIT}, or `undefined` when none of
 * `data` is. `where` is the module that refuses. With `fromTrash` it says that the entry stays in the trash and names no
 * fix, since no step changes what the trash holds.
 */
export function depthRefusal(
  where: string,
  type: string,
  data: Readonly<Record<string, unknown>>,
  fromTrash = false,
): KestrelError<"VALIDATION"> | undefined {
  const field = tooDeepField(data);
  if (field === undefined) return undefined;
  const effect = fromTrash ? `keeps the entry in the trash: ${TOO_DEEP_CAUSE}` : TOO_DEEP_SENTENCE;
  return failure("VALIDATION", `${where}: the value of ${type}.${field} ${effect}`, {
    details: { reason: VALUE_TOO_DEEP, field, limit: JSON_DEPTH_LIMIT },
  });
}

/**
 * The failure of a step that `thrown` ended while it read `result`, a stored entry of `type` or a `{ items }` list of
 * them, because a value over {@link JSON_DEPTH_LIMIT} used up the call stack: it names the entry and the field. Such a
 * value was stored before the limit was checked. Throws `thrown` again when it has another cause.
 */
export function unreadableDepth(
  where: string,
  type: string,
  result: unknown,
  thrown: unknown,
): KestrelError<"INTERNAL"> {
  const entries: unknown[] =
    isRecord(result) && Array.isArray(result.items) && !Object.hasOwn(result, "id") ? result.items : [result];
  if (thrown instanceof RangeError) {
    for (const entry of entries) {
      const field = isRecord(entry) ? tooDeepField(entry) : undefined;
      if (!isRecord(entry) || field === undefined) continue;
      const id = typeof entry.id === "string" ? entry.id : undefined;
      return failure(
        "INTERNAL",
        `${where}: ${type}${id === undefined ? "" : `/${id}`} cannot be read because of its field "${field}": ${TOO_DEEP_CAUSE}; save the entry with another value in this field`,
        {
          details: {
            reason: VALUE_TOO_DEEP,
            type,
            ...(id === undefined ? {} : { id }),
            field,
            limit: JSON_DEPTH_LIMIT,
          },
        },
      );
    }
  }
  throw thrown;
}
