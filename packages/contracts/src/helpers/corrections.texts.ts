import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { type CorrectionNotes, correctionNotes, keysOf } from "../internal/corrections.ts";
import { type Place, placeOf } from "../internal/places.ts";
import type { CorrectedAt } from "./corrections.ts";
import type { CorrectedValue } from "./identifiers.ts";
import { nestsTooDeep } from "./json-depth.ts";
import { removedCharacters, unstorableCharactersIn, withoutUnstorableCharacters } from "./text-characters.ts";

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function storable(value: unknown): boolean {
  if (typeof value === "string") return withoutUnstorableCharacters(value) === value;
  if (Array.isArray(value)) return value.every(storable);
  return !isPlain(value) || Object.values(value).every(storable);
}

type Tell = CorrectionNotes["add"];

function corrected(value: unknown, place: Place | undefined, tell: Tell | undefined): unknown {
  if (typeof value === "string") {
    if (tell === undefined) return withoutUnstorableCharacters(value);
    const text = correctText(value);
    if (text.changes.length > 0) tell({ path: place ?? "", ...text });
    return text.value;
  }
  if (Array.isArray(value)) return value.map((item, key) => corrected(item, { within: place, key }, tell));
  if (!isPlain(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, corrected(item, { within: place, key }, tell)]),
  );
}

const correctIn = <T>(value: T, place?: Place, tell?: Tell): T =>
  nestsTooDeep(value) || storable(value) ? value : boundaryCast<T>(corrected(value, place, tell), "host");

const CHANGES: CorrectedValue["changes"] = ["control-characters"];

/**
 * A text somebody typed: without U+0000 and without a surrogate that lacks its partner, which neither a text column
 * nor a browser holds. Everything else stays as typed, white space and the other control characters too.
 */
export function correctText(text: string): CorrectedValue {
  const value = withoutUnstorableCharacters(text);
  return value === text
    ? { value, changes: [] }
    : { value, changes: CHANGES, removed: removedCharacters(unstorableCharactersIn(text)) };
}

/** `value` with {@link correctText} applied to every text in it, however deep it stands, and the corrected ones with their places below the JSON Pointer `path`. The names of members stay, and so does a value that is no JSON, and one over `JSON_DEPTH_LIMIT` of `helpers/json-depth`, which no write takes. */
export function correctTexts<T>(value: T, path: string): { value: T; corrected: CorrectedAt[] } {
  const found: CorrectedAt[] = [];
  return { value: correctIn(value, placeOf(keysOf(path)), (one) => void found.push(one)), corrected: found };
}

/** The value of {@link correctTexts} alone, for a caller that has nobody to tell or tells it elsewhere. */
export function storableTexts<T>(value: T): T {
  return correctIn(value);
}

/**
 * `ctx` with {@link correctTexts} applied to the body the request sent, and each corrected text noted as
 * {@link noteCorrections} notes it, about `document` in the run of an import. A value only the query carries is no text
 * to store and stays, and so do the members in `except`, which the caller corrects by another rule.
 */
export function correctSentTexts(
  ctx: Context,
  { except = [], document }: { except?: readonly string[]; document?: string } = {},
): Context {
  const notes = correctionNotes(ctx, document);
  const payload = Object.fromEntries(
    Object.entries(ctx.payload).map(([key, value]) => {
      const isLeft = except.includes(key) || (Object.hasOwn(ctx.query, key) && !Object.hasOwn(ctx.body, key));
      return [key, isLeft ? value : correctIn(value, { within: undefined, key }, notes.add)];
    }),
  );
  const noted = notes.noted();
  return noted === ctx ? ctx : { ...noted, payload };
}
