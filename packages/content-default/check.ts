import type { FieldDefinition, FieldType } from "@michaelthielemann/kestrel-contracts/content";
import { SLUG_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { FieldType as StorageType } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isLongerThan } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The `persistence@2` type each content field type is stored as. */
export const FIELD_STORAGE: Readonly<Record<FieldType, StorageType>> = {
  text: "string",
  richtext: "string",
  slug: "string",
  enum: "string",
  ref: "string",
  number: "number",
  date: "number",
  boolean: "boolean",
  json: "json",
};

function isCalendarDay(day: string): boolean {
  const ms = Date.parse(day);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

/** Judges a value against the type of its field; a `stored` one is not held to the options of a choice. */
export function check(
  def: FieldDefinition,
  value: unknown,
  stored = false,
): { ok: true; value: unknown } | { ok: false; message: string } {
  switch (def.type) {
    case "text":
    case "richtext":
      return typeof value === "string" ? { ok: true, value } : { ok: false, message: "expected a string" };
    case "slug":
      if (typeof value !== "string") return { ok: false, message: "expected a string" };
      if (isLongerThan(value, SLUG_MAX_LENGTH))
        return { ok: false, message: `is longer than ${SLUG_MAX_LENGTH} characters; shorten it` };
      return SLUG.test(value) ? { ok: true, value } : { ok: false, message: 'expected a slug like "my-page"' };
    case "ref":
      return typeof value === "string" && value !== ""
        ? { ok: true, value }
        : { ok: false, message: "expected a reference id" };
    case "enum":
      return typeof value === "string" && (stored || (def.options ?? []).includes(value))
        ? { ok: true, value }
        : { ok: false, message: `expected one of ${(def.options ?? []).join(", ")}` };
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? { ok: true, value }
        : { ok: false, message: "expected a number" };
    case "boolean":
      return typeof value === "boolean" ? { ok: true, value } : { ok: false, message: "expected a boolean" };
    case "date": {
      const ms =
        typeof value === "number"
          ? value
          : typeof value === "string" &&
              (ISO_DATE.test(value) || ISO_DATE_TIME.test(value)) &&
              isCalendarDay(value.slice(0, 10))
            ? Date.parse(value)
            : Number.NaN;
      return Number.isFinite(ms)
        ? { ok: true, value: ms }
        : { ok: false, message: "expected an ISO date with offset or milliseconds" };
    }
    case "json":
      return value !== undefined ? { ok: true, value } : { ok: false, message: "expected a value" };
  }
}
