import { createHash } from "node:crypto";
import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { isLongerThan, LENGTH_LIMITS } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";

/** `ai`: the text was generated and taken over unchanged; `mixed`: a generated text an editor changed afterwards. */
export const TEXT_ORIGIN_KINDS = ["ai", "mixed"] as const;
export type TextOriginKind = (typeof TEXT_ORIGIN_KINDS)[number];

/** The most characters `tool` and `model` of a text origin may hold. */
export const MAX_ORIGIN_CHARS = LENGTH_LIMITS.aiTool;

/** Where one text of an item in one language came from: the kind, the tool that suggested it and the model behind that tool. */
export interface TextOrigin {
  kind: TextOriginKind;
  tool: string;
  model: string;
}

/** A stored origin: the origin and the hex sha256 digest of the exact text it was recorded for. */
export interface StoredTextOrigin extends TextOrigin {
  textSha256: string;
}

/** The stored origins of an item: per text field, per locale. A text without an entry has no recorded origin. */
export type StoredTextOrigins = Record<string, Record<string, StoredTextOrigin>>;

const ORIGIN_KEYS = new Set(["kind", "tool", "model"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKind(value: unknown): value is TextOriginKind {
  return TEXT_ORIGIN_KINDS.some((kind) => kind === value);
}

function boundedName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !isLongerThan(value, MAX_ORIGIN_CHARS);
}

function invalid(message: string): KestrelError<"VALIDATION"> {
  return failure("VALIDATION", `media/default: ${message}`);
}

/** Checks one origin: exactly `kind` (`ai` or `mixed`), `tool` and `model` (each 1 to {@link MAX_ORIGIN_CHARS} characters, not blank). */
export function parseTextOrigin(path: string, value: unknown): Result<TextOrigin, KestrelError<"VALIDATION">> {
  if (!isPlainRecord(value)) return err(invalid(`${path} must be an object { kind, tool, model }`));
  const extra = Object.keys(value).find((key) => !ORIGIN_KEYS.has(key));
  if (extra !== undefined) return err(invalid(`${path} has the unknown member ${JSON.stringify(extra)}`));
  if (!isKind(value.kind)) return err(invalid(`${path}.kind must be ai or mixed`));
  for (const member of ["tool", "model"] as const) {
    if (!boundedName(value[member]))
      return err(invalid(`${path}.${member} must be a non-blank string of at most ${MAX_ORIGIN_CHARS} characters`));
  }
  return ok({ kind: value.kind, tool: String(value.tool), model: String(value.model) });
}

/**
 * Checks the `textOrigin` of a text change: an object whose members are text fields of `fields`, each an origin or
 * `null`. An origin needs a new, non-empty text of its field in the same change (`texts`), so an origin never outlives
 * or precedes the text it describes. `undefined` is no origin for any field.
 */
export function parseTextOriginPatch(
  value: unknown,
  fields: readonly string[],
  texts: Readonly<Record<string, unknown>>,
): Result<Record<string, TextOrigin | null>, KestrelError<"VALIDATION">> {
  if (value === undefined) return ok({});
  if (!isPlainRecord(value)) return err(invalid("textOrigin must be an object keyed by text field"));
  const out: Record<string, TextOrigin | null> = {};
  for (const [field, origin] of Object.entries(value)) {
    if (!fields.includes(field)) return err(invalid(`textOrigin.${field} names no text field (${fields.join(", ")})`));
    if (origin === null) {
      out[field] = null;
      continue;
    }
    const parsed = parseTextOrigin(`textOrigin.${field}`, origin);
    if (isErr(parsed)) return parsed;
    const text = texts[field];
    if (typeof text !== "string" || text === "")
      return err(invalid(`textOrigin.${field} needs a new ${field} text in the same change`));
    out[field] = parsed.value;
  }
  return ok(out);
}

function fingerprintOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function storedOf(value: unknown): StoredTextOrigins {
  if (!isPlainRecord(value)) return {};
  const out: StoredTextOrigins = {};
  for (const [field, byLocale] of Object.entries(value)) {
    if (!isPlainRecord(byLocale)) continue;
    const kept: Record<string, StoredTextOrigin> = {};
    for (const [locale, stored] of Object.entries(byLocale)) {
      if (!isPlainRecord(stored) || typeof stored.textSha256 !== "string") continue;
      const parsed = parseTextOrigin(field, { kind: stored.kind, tool: stored.tool, model: stored.model });
      if (!isErr(parsed)) kept[locale] = { ...parsed.value, textSha256: stored.textSha256 };
    }
    out[field] = kept;
  }
  return out;
}

/**
 * The origin of each of `fields` in `locale` of a stored row: `null` where none is recorded, and where the recorded one
 * was taken for another text than the one the row holds now. A row without origins reads as no origin anywhere.
 */
export function textOriginsIn(
  row: Readonly<Record<string, unknown>>,
  fields: readonly string[],
  locale: string,
): Record<string, TextOrigin | null> {
  const all = storedOf(row.textOrigin);
  return Object.fromEntries(
    fields.map((field) => {
      const stored = all[field]?.[locale];
      const texts = row[field];
      const text = isPlainRecord(texts) ? texts[locale] : undefined;
      if (stored === undefined || typeof text !== "string" || fingerprintOf(text) !== stored.textSha256)
        return [field, null];
      return [field, { kind: stored.kind, tool: stored.tool, model: stored.model }];
    }),
  );
}

/** The stored origins after a text change in `locale`: every field `changed` names, with its new text, takes its origin from `origins` together with the fingerprint of that text, and loses the one it had when `origins` holds none for it. */
export function nextTextOrigins(
  stored: unknown,
  locale: string,
  changed: Readonly<Record<string, string | null>>,
  origins: Readonly<Record<string, TextOrigin | null>>,
): StoredTextOrigins {
  const next = storedOf(stored);
  for (const [field, text] of Object.entries(changed)) {
    const byLocale = { ...(next[field] ?? {}) };
    const origin = origins[field] ?? null;
    if (origin === null || text === null || text === "") delete byLocale[locale];
    else byLocale[locale] = { ...origin, textSha256: fingerprintOf(text) };
    next[field] = byLocale;
  }
  return next;
}
