import { err, failure, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";

/** `ai`: the text was generated and taken over unchanged; `mixed`: a generated text an editor changed afterwards. */
export const TEXT_ORIGIN_KINDS = ["ai", "mixed"] as const;
export type TextOriginKind = (typeof TEXT_ORIGIN_KINDS)[number];

/** The most characters `tool` and `model` of a text origin may hold. */
export const MAX_ORIGIN_CHARS = 200;

/** Where one text of an item in one language came from: the kind, the tool that suggested it and the model behind that tool. */
export interface TextOrigin {
  kind: TextOriginKind;
  tool: string;
  model: string;
}

/** The stored origins of an item: per text field, per locale. A text without an entry has no recorded origin. */
export type StoredTextOrigins = Record<string, Record<string, TextOrigin>>;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const ORIGIN_KEYS = new Set(["kind", "tool", "model"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKind(value: unknown): value is TextOriginKind {
  return TEXT_ORIGIN_KINDS.some((kind) => kind === value);
}

function boundedName(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_ORIGIN_CHARS && !CONTROL_CHARS.test(value);
}

function invalid(message: string): KestrelError<"VALIDATION"> {
  return failure("VALIDATION", `media/default: ${message}`);
}

/** Checks one origin: exactly `kind` (`ai` or `mixed`), `tool` and `model` (each 1 to {@link MAX_ORIGIN_CHARS} characters of one line, not blank). */
export function parseTextOrigin(path: string, value: unknown): Result<TextOrigin, KestrelError<"VALIDATION">> {
  if (!isPlainRecord(value)) return err(invalid(`${path} must be an object { kind, tool, model }`));
  const extra = Object.keys(value).find((key) => !ORIGIN_KEYS.has(key));
  if (extra !== undefined) return err(invalid(`${path} has the unknown member ${JSON.stringify(extra)}`));
  if (!isKind(value.kind)) return err(invalid(`${path}.kind must be ai or mixed`));
  for (const member of ["tool", "model"] as const) {
    if (!boundedName(value[member])) return err(invalid(`${path}.${member} must be a non-blank string of at most ${MAX_ORIGIN_CHARS} characters without control characters`));
  }
  return ok({ kind: value.kind, tool: String(value.tool), model: String(value.model) });
}

/**
 * Checks the `textOrigin` of a text change: an object whose members are text fields of `fields`, each an origin or
 * `null`. An origin needs a new, non-empty text of its field in the same change (`texts`), so an origin never outlives
 * or precedes the text it describes. `undefined` is no origin for any field.
 */
export function parseTextOriginPatch(value: unknown, fields: readonly string[], texts: Readonly<Record<string, unknown>>): Result<Record<string, TextOrigin | null>, KestrelError<"VALIDATION">> {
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
    if (typeof text !== "string" || text === "") return err(invalid(`textOrigin.${field} needs a new ${field} text in the same change`));
    out[field] = parsed.value;
  }
  return ok(out);
}

function storedOf(value: unknown): StoredTextOrigins {
  if (!isPlainRecord(value)) return {};
  const out: StoredTextOrigins = {};
  for (const [field, byLocale] of Object.entries(value)) {
    if (!isPlainRecord(byLocale)) continue;
    const kept: Record<string, TextOrigin> = {};
    for (const [locale, origin] of Object.entries(byLocale)) {
      const parsed = parseTextOrigin(field, origin);
      if (!isErr(parsed)) kept[locale] = parsed.value;
    }
    out[field] = kept;
  }
  return out;
}

/** The origin of each of `fields` in `locale`, read from a stored row value; a row without the value reads as no origin anywhere. */
export function textOriginsIn(stored: unknown, fields: readonly string[], locale: string): Record<string, TextOrigin | null> {
  const all = storedOf(stored);
  return Object.fromEntries(fields.map((field) => [field, all[field]?.[locale] ?? null]));
}

/** The stored origins after a text change in `locale`: every field `changed` names takes its origin from `origins`, and loses the one it had when `origins` holds none for it. */
export function nextTextOrigins(stored: unknown, locale: string, changed: readonly string[], origins: Readonly<Record<string, TextOrigin | null>>): StoredTextOrigins {
  const next = storedOf(stored);
  for (const field of changed) {
    const byLocale = { ...(next[field] ?? {}) };
    const origin = origins[field] ?? null;
    if (origin === null) delete byLocale[locale];
    else byLocale[locale] = origin;
    next[field] = byLocale;
  }
  return next;
}
