import "@michaelthielemann/kestrel-contracts/importGaps";
import type { LostPart, UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { fieldAt } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { DROP_UNDECLARED, UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { ok, type Result } from "@michaelthielemann/kestrel/result";
import type { ContentReason } from "./reasons.ts";

/** The member of an answer that says how many of them the write deleted. */
export const DROPPED_UNDECLARED = "_droppedUndeclared";

/** How many undeclared parts a write may delete: as many as its caller names, or all there are. */
export type DropConsent = number | "all";

const PLACES_TOLD = 3;

function told({ path, kind, name, cause }: LostPart): string {
  if (kind === "value") return `all of ${path}, too large to tell its parts apart${cause === undefined ? "" : ` (${cause})`}`;
  return kind === "type" ? `the block "${name}" at ${path}` : `"${name}" at ${path}`;
}

/**
 * The refusal of a write to `entry` that would delete `loss` without `consent` to that many parts, or `undefined` when it
 * may. It names no place in a field that the write must leave as it is, but counts it.
 */
export function refusedLoss(entry: string, loss: UndeclaredLoss, consent: DropConsent | undefined, kept: KeptFields | undefined): KestrelError<"CONFLICT"> | undefined {
  const { total, unhidden } = loss;
  if (consent === "all" || consent === total) return undefined;
  const places = loss.places.filter(({ path }) => !isKept(kept, fieldAt(path)));
  const named = places.slice(0, PLACES_TOLD).map(told);
  const more = total - named.length;
  const parts = named.length === 0 ? "" : `: ${named.join(", ")}${more === 0 ? "" : ` and ${more} more`}`;
  const visible = unhidden === 0 ? "" : `; ${unhidden === 1 ? "a hidden block becomes" : `${unhidden} hidden blocks become`} visible to visitors`;
  const asked = consent === undefined ? "" : `, and ${DROP_UNDECLARED}=${consent} was sent for another number`;
  return failure("CONFLICT", `content/default: ${entry} was not written, because that deletes ${total === 1 ? "a stored part" : `${total} stored parts`} the site no longer declares${parts}${visible}${asked}; ${loss.places.some(({ kind }) => kind !== "value") ? `declare ${total === 1 ? "it" : "them"} again to keep ${total === 1 ? "it" : "them"}, or ` : ""}send ${DROP_UNDECLARED}=${total} to delete ${total === 1 ? "it" : "them"}`, {
    details: { reason: UNDECLARED satisfies ContentReason, places, total, unhidden },
  });
}

/** What a run may delete: what its request says in {@link DROP_UNDECLARED}, or for an entry of a transfer file (`imports`) everything when the creator of the job agreed to that. */
export function consentOf(ctx: Context, imports: boolean): Result<{ dropUndeclared?: DropConsent }, KestrelError> {
  if (imports && ctx.removeUndeclared === true) return ok({ dropUndeclared: "all" });
  const raw = ctx.query[DROP_UNDECLARED];
  if (raw === undefined) return ok({});
  const text = typeof raw === "number" ? String(raw) : first(raw);
  if (text === undefined || !/^\d{1,15}$/.test(text)) return ctx.fail("VALIDATION", `content/default: ${DROP_UNDECLARED} must be the number of parts the refusal named in details.total, a non-negative integer`);
  return ok({ dropUndeclared: Number(text) });
}

/** `schema`, the document a write answers, with the member {@link DROPPED_UNDECLARED}. */
export function withDropped(schema: JsonSchema): JsonSchema {
  return { ...schema, properties: { ...(isRecord(schema.properties) ? schema.properties : {}), [DROPPED_UNDECLARED]: { type: "integer", description: "how many parts of the stored document that the site no longer declares the write deleted; absent when it deleted none" } } };
}
