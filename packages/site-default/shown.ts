import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import { concurrentClaim } from "./blockers.ts";
import type { PathConflict } from "./paths.ts";
import type { SiteReason } from "./reasons.ts";
import type { Route } from "./routes.ts";
import type { PathFieldError } from "./table.ts";

/**
 * Names other entries as a run with `kept` that handles an entry of `type` may: by their id when the label comes from a
 * field the run may not see, or from an entry of another type, of which `kept` says nothing.
 */
export function namedFor(kept: KeptFields | undefined, type: string, route: Route | undefined): <T extends { type: string; id: string; label: string }>(entry: T) => T {
  return (entry) => (kept === undefined || (entry.type === type && route !== undefined && !isKept(kept, route.labelField)) ? entry : { ...entry, label: entry.id });
}

/** Whether a run with `kept` may not see a field an address of the type is made of. */
export const hidesAddress = (kept: KeptFields | undefined, route: Route): boolean => [route.slugField, route.parentField].some((field) => field !== null && isKept(kept, field));

/** A refusal of the path index with the entries in its `conflicts` named by `named`. */
export function shownConflicts<E extends KestrelError>(error: E, named: (conflict: PathConflict) => PathConflict): E {
  const conflicts: unknown = error.details?.conflicts;
  if (!Array.isArray(conflicts)) return error;
  const isConflict = (value: unknown): value is PathConflict => typeof value === "object" && value !== null && "id" in value && "type" in value && "label" in value;
  return { ...error, details: { ...error.details, conflicts: conflicts.filter(isConflict).map(named) } };
}

const WITHOUT_THE_ADDRESS: Readonly<Record<PathFieldError["reason"], string>> = {
  taken: "the address is taken",
  reserved: "the address lies under a reserved path",
  locale: "the address starts with a locale code",
};

/** A refusal of an address without the address and its parts, for a run that may not see a field they are made of. The reasons stay. */
export function withoutAddress(error: KestrelError): KestrelError {
  const { fields, conflicts, ...details } = error.details ?? {};
  if (details.reason === ("claimed-concurrently" satisfies SiteReason)) return { ...error, message: concurrentClaim([]), details: { ...details, paths: [] } };
  if (!Array.isArray(fields)) return error;
  const isReason = (value: unknown): value is PathFieldError["reason"] => typeof value === "string" && Object.hasOwn(WITHOUT_THE_ADDRESS, value);
  const refused = fields.flatMap((entry: unknown) => (isRecord(entry) && isReason(entry.reason) ? [{ field: entry.field, message: WITHOUT_THE_ADDRESS[entry.reason], reason: entry.reason, locale: entry.locale }] : []));
  if (refused.length === 0) return error;
  const named = Array.isArray(conflicts) ? { conflicts: conflicts.filter(isRecord).map((conflict) => Object.fromEntries(Object.entries(conflict).filter(([key]) => key !== "path"))) } : {};
  return { ...error, message: [...new Set(refused.map(({ message }) => message))].join("; "), details: { ...details, fields: refused, ...named } };
}
