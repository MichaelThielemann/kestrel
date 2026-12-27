import type { Context } from "@michaelthielemann/kestrel/context";
import type {
  CorrectedAt,
  CorrectedLine,
  CorrectedMoreLine,
  Correction,
  NotedCorrections,
} from "../helpers/corrections.ts";
import { isRecord } from "../helpers/guards.ts";
import { CORRECTION_CHANGES, type CorrectionChange } from "../helpers/identifiers.ts";
import { markupLoss, mergedMarkupLoss } from "../helpers/markup.ts";
import { REMOVED_LIMIT } from "../helpers/text-characters.ts";
import { type Place, PlaceBits } from "./places.ts";

/** The length up to which a value stands in {@link Correction.written} and in the report of an import, counted as `String.length` counts. */
export const WRITTEN_LIMIT = 1024;

/** The length up to which the path of a correction is exact, counted as `String.length` counts; see {@link boundedPointer}. */
export const PATH_LIMIT = 1024;

/** How many corrections an answer, and the report of an import about one entry, name one by one; both give the number of all. */
export const CORRECTIONS_LIMIT = 50;

const CLEANED = "disallowed-markup" satisfies CorrectionChange;

/** The JSON Pointer to the place the `keys` lead to. */
export function pointerTo(...keys: ReadonlyArray<string | number>): string {
  return keys.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

const unescaped = (key: string): string => key.replaceAll("~1", "/").replaceAll("~0", "~");

/** The keys a JSON Pointer names on its way, as {@link pointerTo} takes them; a place in a list as text. */
export function keysOf(pointer: string): string[] {
  return pointer.split("/").slice(1).map(unescaped);
}

/** The name of the member a JSON Pointer into a body starts with: `blocks` for `/blocks/0/text`. */
export function fieldAt(pointer: string): string {
  const end = pointer.indexOf("/", 1);
  return unescaped(pointer.slice(1, end < 0 ? undefined : end));
}

function keysIn(path: CorrectedAt["path"]): Array<string | number> {
  if (typeof path === "string") return keysOf(path);
  const keys: Array<string | number> = [];
  for (let place: Place | undefined = path; place !== undefined; place = place.within) keys.push(place.key);
  return keys.reverse();
}

const ENDS = PATH_LIMIT / 2;
const withoutMiddle = (text: string, between: string): string =>
  text.length <= PATH_LIMIT ? text : `${text.slice(0, ENDS)}${between}${text.slice(-ENDS)}`;
const cutToLimit = (text: string): string =>
  text.length <= PATH_LIMIT ? text : withoutMiddle(text, "\u2026").replace(/\p{Cs}/gu, "\ufffd");

/**
 * The JSON Pointer to a place as an answer, a report or a log names it. One longer than {@link PATH_LIMIT} is cut in the
 * middle: its first and last 512 characters stay, with `…` between them, so it is told from an exact one by its length
 * of 1025 characters. It leads nowhere then, but its start still names the field.
 */
export function boundedPointer(path: CorrectedAt["path"]): string {
  if (typeof path === "string") return cutToLimit(path);
  return cutToLimit(pointerTo(...keysIn(path).map((key) => (typeof key === "string" ? withoutMiddle(key, "") : key))));
}

export function finderOf(places: PlaceBits): (path: CorrectedAt["path"]) => number {
  const placeAt = places.finder();
  return (path) => placeAt(typeof path === "string" ? keysOf(path) : path);
}

function rankIn(body: Readonly<Record<string, unknown>>): (field: string | undefined) => number {
  const places = new Map(Object.keys(body).map((key, i) => [key, i]));
  return (field) => places.get(field ?? "") ?? places.size;
}

/**
 * The first {@link CORRECTIONS_LIMIT} of `list` in the order `body` holds the fields `field` names; those of one field
 * keep their order, and those of a field the body does not have come last.
 */
export function firstInBody<T>(
  body: Readonly<Record<string, unknown>>,
  list: readonly T[],
  field: (one: T) => string | undefined,
): T[] {
  const rank = rankIn(body);
  return [...list].sort((a, b) => rank(field(a)) - rank(field(b))).slice(0, CORRECTIONS_LIMIT);
}

/** The value inside `value` at the place `pointer` names; `undefined` when there is none. */
export const valueAtPointer = (value: unknown, pointer: string): unknown => valueAt(value, keysOf(pointer));

function valueAt(value: unknown, keys: ReadonlyArray<string | number>): unknown {
  return keys.reduce(
    (inside: unknown, key) =>
      isRecord(inside) && Object.hasOwn(inside, key)
        ? inside[key]
        : Array.isArray(inside)
          ? inside[Number(key)]
          : undefined,
    value,
  );
}

const fits = (value: unknown): value is string => typeof value === "string" && value.length <= WRITTEN_LIMIT;

type Found = Omit<Correction, "path">;

function foundIn({ value, changes, removed, markup }: CorrectedAt): Found {
  const isRepeated = fits(value) && !changes.includes(CLEANED);
  return {
    ...(isRepeated ? { written: value } : {}),
    changes,
    ...(removed === undefined ? {} : { removed }),
    ...(markup === undefined ? {} : { markup: markupLoss(markup) }),
  };
}

function bothFound(first: Found | undefined, last: Found): Found {
  if (first === undefined) return last;
  const { written } = last;
  const changes = CORRECTION_CHANGES.filter(
    (change) => first.changes.includes(change) || last.changes.includes(change),
  );
  const removed = [...new Set([...(first.removed ?? []), ...(last.removed ?? [])])].slice(0, REMOVED_LIMIT);
  const markup =
    first.markup !== undefined && last.markup !== undefined
      ? mergedMarkupLoss(first.markup, last.markup)
      : (first.markup ?? last.markup);
  return {
    ...(written === undefined || changes.includes(CLEANED) ? {} : { written }),
    changes,
    ...(removed.length === 0 ? {} : { removed }),
    ...(markup === undefined ? {} : { markup }),
  };
}

const NOTED_NOW = 1 << CORRECTION_CHANGES.length;
export const EVERY_CHANGE = NOTED_NOW - 1;
const bitsOf = (changes: readonly CorrectionChange[]): number =>
  changes.reduce((bits, change) => bits | (1 << CORRECTION_CHANGES.indexOf(change)), 0);
export const inBits = (bits: number): CorrectionChange[] =>
  CORRECTION_CHANGES.filter((_, i) => (bits & (1 << i)) !== 0);

interface Listed {
  place: number;
  path: CorrectedAt["path"];
  found: Found;
}

interface Noted extends Listed {
  rank: number;
  sent: CorrectedAt["sent"];
  isKnown: boolean;
}

const isAt =
  (place: number) =>
  (one: Listed): boolean =>
    one.place === place;

function insertByRank(first: Noted[], one: Noted): void {
  let at = first.length;
  while (at > 0 && (first[at - 1]?.rank ?? 0) > one.rank) at -= 1;
  first.splice(at, 0, one);
  if (first.length > CORRECTIONS_LIMIT) first.pop();
}

function correctedLine(
  ctx: Context,
  { path, found, sent, isKnown }: Noted,
): Omit<CorrectedLine, "reason" | "document"> {
  const keys = keysIn(path);
  const field = sent?.field ?? keys[0];
  const value = sent === undefined ? valueAt(ctx.payload, keys) : sent.value;
  const isRepeated = !isKnown && fits(value) && !found.changes.includes(CLEANED);
  return {
    ...(field === undefined ? {} : { field: cutToLimit(String(field)) }),
    ...(isRepeated ? { value } : {}),
    path: boundedPointer(path),
    ...found,
  };
}

const NONE: NotedCorrections["changes"] = {
  "edge-white-space": 0,
  "control-characters": 0,
  "unicode-form": 0,
  "address-form": 0,
  shortened: 0,
  "disallowed-markup": 0,
};

function closingLine({ total, changes }: NotedCorrections): Omit<CorrectedMoreLine, "reason" | "document"> {
  const each = CORRECTION_CHANGES.filter((change) => changes[change] > 0);
  return {
    value: `${total} corrected values, each as sent in the file`,
    written: `each as stored in the entry; changes: ${each.map((change) => `${changes[change]} ${change}`).join(", ")}`,
    total,
    counts: Object.fromEntries(each.map((change) => [change, changes[change]])),
  };
}

/** Takes the corrections of a step one by one, see {@link correctionNotes}. */
export interface CorrectionNotes {
  /** Notes one value; one that was not changed is left out. */
  add: (one: CorrectedAt) => void;
  /** The context with everything added noted, and the lines of an import reported; the context as it was given when there is nothing. Call it once, at the end. */
  noted: () => Context;
}

/** What {@link noteCorrections} does, for a step that finds very many values and holds no list of them. */
export function correctionNotes(ctx: Context, document: string = ctx.params.id ?? ""): CorrectionNotes {
  const before = ctx.corrections;
  const rank = rankIn(ctx.payload);
  const changes = { ...(before?.changes ?? NONE) };
  let total = before?.total ?? 0;
  const first: Noted[] = [];
  let opened: { places: PlaceBits; placeAt: ReturnType<typeof finderOf> } | undefined;
  const open = (): NonNullable<typeof opened> => {
    const places = new PlaceBits(before?.places, EVERY_CHANGE);
    return { places, placeAt: finderOf(places) };
  };
  return {
    add(one) {
      if (one.changes.length === 0) return;
      opened ??= open();
      const { places, placeAt } = opened;
      const place = placeAt(one.path);
      const known = places.at(place);
      const bits = bitsOf(one.changes);
      places.set(place, known | bits | NOTED_NOW);
      if (known === 0) total += 1;
      for (const change of inBits(bits & ~known)) changes[change] += 1;
      if ((known & NOTED_NOW) !== 0) {
        const again = first.find(isAt(place));
        if (again !== undefined) again.found = bothFound(again.found, foundIn(one));
        return;
      }
      const at = rank(places.fieldOf(place));
      if (first.length === CORRECTIONS_LIMIT && at >= (first.at(-1)?.rank ?? 0)) return;
      insertByRank(first, {
        place,
        path: one.path,
        found: foundIn(one),
        rank: at,
        sent: one.sent,
        isKnown: known !== 0,
      });
    },
    noted() {
      if (opened === undefined) return ctx;
      const { places, placeAt } = opened;
      const listed: Listed[] = (before?.corrections ?? []).map(({ path: shown, ...found }, i) => {
        const path = before?.named[i] ?? shown;
        return { place: placeAt(path), path, found };
      });
      for (const one of first) {
        const known = listed.find(isAt(one.place));
        one.found = bothFound(known?.found, one.found);
        if (known !== undefined) known.found = one.found;
        else if (!one.isKnown) listed.push(one);
      }
      const named = firstInBody(ctx.payload, listed, ({ place }) => places.fieldOf(place));
      const corrections: NotedCorrections = {
        corrections: named.map(({ path, found }) => ({ path: boundedPointer(path), ...found })),
        total,
        changes,
        places,
        named: named.map(({ path }) => path),
      };
      for (const one of first) ctx.transferJob?.report({ reason: "corrected", document, ...correctedLine(ctx, one) });
      if (total > CORRECTIONS_LIMIT)
        ctx.transferJob?.report({ reason: "corrected-more", document, ...closingLine(corrections) });
      return { ...ctx, corrections };
    },
  };
}

/** The fields of the body in which the steps of a run have corrected something. */
export function correctedFields({ corrections }: Pick<Context, "corrections">): string[] {
  return corrections?.places.fields() ?? [];
}
