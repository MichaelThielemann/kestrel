import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { type CorrectedAt, noteCorrections, pointerTo } from "./corrections.ts";
import type { CorrectedValue } from "./identifiers.ts";
import { nestsTooDeep } from "./json-depth.ts";
import { removedCharacters, unstorableCharactersIn, withoutUnstorableCharacters } from "./text-characters.ts";

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function storable(value: unknown): boolean {
  if (typeof value === "string") return unstorableCharactersIn(value).length === 0;
  if (Array.isArray(value)) return value.every(storable);
  return !isPlain(value) || Object.values(value).every(storable);
}

function corrected(value: unknown, path: string, found: CorrectedAt[]): unknown {
  if (typeof value === "string") {
    const text = correctText(value);
    if (text.changes.length > 0) found.push({ path, ...text });
    return text.value;
  }
  if (Array.isArray(value)) return value.map((item, i) => corrected(item, `${path}/${i}`, found));
  if (!isPlain(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, corrected(item, `${path}${pointerTo(key)}`, found)]));
}

/**
 * A text somebody typed: without U+0000 and without a surrogate that lacks its partner, which neither a text column
 * nor a browser holds. Everything else stays as typed, white space and the other control characters too.
 */
export function correctText(text: string): CorrectedValue {
  const found = unstorableCharactersIn(text);
  return found.length === 0 ? { value: text, changes: [] } : { value: withoutUnstorableCharacters(text), changes: ["control-characters"], removed: removedCharacters(found) };
}

/** `value` with {@link correctText} applied to every text in it, however deep it stands, and the corrected ones with their JSON Pointers below `path`. The names of members stay, and so does a value that is no JSON, and one over `JSON_DEPTH_LIMIT` of `helpers/json-depth`, which no write takes. */
export function correctTexts<T>(value: T, path: string): { value: T; corrected: CorrectedAt[] } {
  if (nestsTooDeep(value) || storable(value)) return { value, corrected: [] };
  const found: CorrectedAt[] = [];
  return { value: boundaryCast<T>(corrected(value, path, found), "host"), corrected: found };
}

/** The value of {@link correctTexts} alone, for a caller that has nobody to tell or tells it elsewhere. */
export function storableTexts<T>(value: T): T {
  return correctTexts(value, "").value;
}

/**
 * `ctx` with {@link correctTexts} applied to the body the request sent, and each corrected text noted as
 * {@link noteCorrections} notes it, about `document` in the run of an import. A value only the query carries is no text
 * to store and stays, and so do the members in `except`, which the caller corrects by another rule.
 */
export function correctSentTexts(ctx: Context, { except = [], document }: { except?: readonly string[]; document?: string } = {}): Context {
  const found: CorrectedAt[] = [];
  const payload = Object.fromEntries(
    Object.entries(ctx.payload).map(([key, value]) => {
      if (except.includes(key) || (Object.hasOwn(ctx.query, key) && !Object.hasOwn(ctx.body, key))) return [key, value];
      const texts = correctTexts(value, pointerTo(key));
      for (const one of texts.corrected) found.push(one);
      return [key, texts.value];
    }),
  );
  return found.length === 0 ? ctx : { ...noteCorrections(ctx, found, document), payload };
}
