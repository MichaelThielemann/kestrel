import type { FieldError } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { depthRefusal } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { isKept, keptFailure } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import type { Err } from "@michaelthielemann/kestrel/result";

/** The stored values of the fields a write leaves as they are, by field. */
export type Held = Readonly<Record<string, unknown>>;

export const NOTHING_HELD: Held = {};

/** The fields a write must leave as they are: a stored value stays, and a required one is judged by it. No failure names such a field. */
export interface KeepingOptions {
  keptFields?: KeptFields | undefined;
}

/** The refusal of a write to `type` because a value nests too deep, see `depthRefusal`. It names no field the write must leave as it is. */
export function tooDeepRefusal(
  type: string,
  data: Readonly<Record<string, unknown>>,
  kept: KeptFields | undefined,
  fromTrash = false,
): KestrelError<"VALIDATION"> | undefined {
  const refusal = depthRefusal("content/default", type, data, fromTrash);
  const field = refusal?.details?.field;
  if (refusal === undefined || typeof field !== "string" || !isKept(kept, field)) return refusal;
  return keptFailure(
    "kept-invalid",
    fromTrash ? "content/default: the entry stays in the trash" : `${type}: nothing was written`,
    [field],
    { refusal: refusal.message },
  );
}

const listed = (errors: readonly FieldError[]): string =>
  errors.map(({ field, message }) => `${field} ${message}`).join("; ");

/** The refusal of a write to `type` for `errors`, naming each field. */
export function fieldFailure(type: string, errors: FieldError[]): Err<KestrelError<"VALIDATION">> {
  return err(failure("VALIDATION", `${type}: ${listed(errors)}`, { details: { fields: errors } }));
}

/** {@link fieldFailure}, which names no field of `fields` the write must leave as it is. */
export function refusedFields(
  type: string,
  fields: Readonly<Record<string, unknown>>,
  errors: FieldError[],
  kept: KeptFields | undefined,
): Err<KestrelError<"VALIDATION">> {
  const hidden = errors.filter(({ field }) => Object.hasOwn(fields, field) && isKept(kept, field));
  if (hidden.length === 0) return fieldFailure(type, errors);
  return err(
    keptFailure(
      hidden.every(({ message }) => message === "required") ? "kept-required" : "kept-invalid",
      `${type}: nothing was written`,
      hidden.map(({ field }) => field),
      { refusal: listed(hidden) },
    ),
  );
}
