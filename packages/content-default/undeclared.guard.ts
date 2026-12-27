import "@michaelthielemann/kestrel-contracts/importGaps";
import type { Completeness, LostPart, UndeclaredLoss } from "@michaelthielemann/kestrel-contracts/completeness";
import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { DROP_UNDECLARED, UNDECLARED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isKept, keptFailure, withoutKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { undeclaredLoss } from "@michaelthielemann/kestrel-contracts/helpers/undeclared-loss";
import type { KeptFields } from "@michaelthielemann/kestrel-contracts/keptFields";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { err, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { ContentReason } from "./reasons.ts";

/** The member of an answer that says how many of them the write deleted. */
export const DROPPED_UNDECLARED = "_droppedUndeclared";

/** How many undeclared parts a write may delete: as many as its caller names, or all there are. */
export type DropConsent = number | "all";

const PLACES_TOLD = 3;

function told({ path, kind, name, cause }: LostPart): string {
  if (kind === "value")
    return `all of ${path}, too large to tell its parts apart${cause === undefined ? "" : ` (${cause})`}`;
  return kind === "type" ? `the block "${name}" at ${path}` : `"${name}" at ${path}`;
}

function refusedLoss(
  entry: string,
  { places, total, unhidden }: UndeclaredLoss,
  consent: DropConsent | undefined,
): KestrelError<"CONFLICT"> | undefined {
  if (consent === "all" || consent === total) return undefined;
  const named = places.slice(0, PLACES_TOLD).map(told);
  const more = total - named.length;
  const parts = named.length === 0 ? "" : `: ${named.join(", ")}${more === 0 ? "" : ` and ${more} more`}`;
  const visible =
    unhidden === 0
      ? ""
      : `; ${unhidden === 1 ? "a hidden block becomes" : `${unhidden} hidden blocks become`} visible to visitors`;
  const asked = consent === undefined ? "" : `, and ${DROP_UNDECLARED}=${consent} was sent for another number`;
  return failure(
    "CONFLICT",
    `content/default: ${entry} was not written, because that deletes ${total === 1 ? "a stored part" : `${total} stored parts`} the site no longer declares${parts}${visible}${asked}; ${places.some(({ kind }) => kind !== "value") ? `declare ${total === 1 ? "it" : "them"} again to keep ${total === 1 ? "it" : "them"}, or ` : ""}send ${DROP_UNDECLARED}=${total} to delete ${total === 1 ? "it" : "them"}`,
    {
      details: { reason: UNDECLARED satisfies ContentReason, places, total, unhidden },
    },
  );
}

/** What a write puts in place of the stored values of an entry of `type`, by field; `entry` is how a refusal names the entry. */
export interface ReplacedEntry {
  type: string;
  entry: string;
  stored: Readonly<Record<string, unknown>>;
  written: Readonly<Record<string, unknown>>;
}

/**
 * How many undeclared parts of the stored entry the write deletes, or its refusal without `dropUndeclared` for that many.
 * A write that would delete some in a field its caller must not change is refused in any case, without a place or a
 * number: the caller cannot agree to what it does not see. The names of these fields reach the log alone.
 */
export function deletedParts(
  completeness: Completeness | undefined,
  { type, entry, stored, written }: ReplacedEntry,
  { dropUndeclared, keptFields }: { dropUndeclared?: DropConsent | undefined; keptFields?: KeptFields | undefined },
): Result<number, KestrelError<"CONFLICT" | "VALIDATION">> {
  const unseen = Object.entries(written).flatMap(([field, value]) =>
    isKept(keptFields, field) && undeclaredLoss(completeness, type, stored, { [field]: value }) !== null ? [field] : [],
  );
  if (unseen.length > 0)
    return err(keptFailure("kept-undeclared", `content/default: ${entry} was not written`, unseen));
  const loss = undeclaredLoss(completeness, type, withoutKept(keptFields, stored), withoutKept(keptFields, written));
  if (loss === null) return ok(0);
  const refusal = refusedLoss(entry, loss, dropUndeclared);
  return refusal === undefined ? ok(loss.total) : err(refusal);
}

/** What a run may delete: what its request says in {@link DROP_UNDECLARED}. */
export function consentOf(ctx: Context): Result<{ dropUndeclared?: DropConsent }, KestrelError> {
  const raw = ctx.query[DROP_UNDECLARED];
  if (raw === undefined) return ok({});
  const text = typeof raw === "number" ? String(raw) : first(raw);
  if (text === undefined || !/^\d{1,15}$/.test(text))
    return ctx.fail(
      "VALIDATION",
      `content/default: ${DROP_UNDECLARED} must be the number of parts the refusal named in details.total, a non-negative integer`,
    );
  return ok({ dropUndeclared: Number(text) });
}

/** {@link consentOf} for an entry of a transfer file: everything when the creator of the job agreed to that. */
export function importConsentOf(ctx: Context): Result<{ dropUndeclared?: DropConsent }, KestrelError> {
  return ctx.removeUndeclared === true ? ok({ dropUndeclared: "all" }) : consentOf(ctx);
}

/** `schema`, the document a write answers, with the member {@link DROPPED_UNDECLARED}. */
export function withDropped(schema: JsonSchema): JsonSchema {
  return {
    ...schema,
    properties: {
      ...(isRecord(schema.properties) ? schema.properties : {}),
      [DROPPED_UNDECLARED]: {
        type: "integer",
        description:
          "how many parts of the stored document that the site no longer declares the write deleted; absent when it deleted none",
      },
    },
  };
}
