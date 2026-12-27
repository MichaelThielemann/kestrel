import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import {
  BREAK_REFERENCES,
  consentCount,
  REFERENCED,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { Context } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Referrer } from "./impl.ts";

/** The documents that refer to something, as far as a caller may read them. */
export interface Uses {
  referrers: Referrer[];
  /** How many documents refer to it, those the caller may not read included. */
  total: number;
  /** How many of them the caller may not read. */
  hidden: number;
}

/** Which of `types` a caller may not read. */
export type HiddenTypes = (
  identity: Identity | undefined,
  types: Iterable<string>,
) => Promise<Result<Set<string>, AuthzError>>;

/** How many different documents `referrers` names. */
export const documentsIn = (referrers: readonly Referrer[]): number =>
  new Set(referrers.map(({ type, id }) => JSON.stringify([type, id]))).size;

/** What `identity` may know of `referrers`: those it may read, and how many there are. */
export async function usesFor(
  hiddenTypes: HiddenTypes,
  identity: Identity | undefined,
  referrers: readonly Referrer[],
): Promise<Result<Uses, AuthzError>> {
  const hidden = await hiddenTypes(
    identity,
    referrers.map(({ type }) => type),
  );
  if (isErr(hidden)) return hidden;
  const visible = referrers.filter(({ type }) => !hidden.value.has(type));
  const total = documentsIn(referrers);
  return ok({ referrers: visible, total, hidden: total - documentsIn(visible) });
}

/** How many referring documents the request of a delete agrees to leave with a broken reference. */
export function referencesConsent(ctx: Context): Result<number | undefined, KestrelError> {
  const agreed = consentCount(ctx.query[BREAK_REFERENCES]);
  if (agreed === "malformed")
    return ctx.fail("VALIDATION", `references/default: ${BREAK_REFERENCES} is not a whole number`, {
      parameter: BREAK_REFERENCES,
    });
  return ok(agreed);
}

/** {@link referencesConsent} of a request that names one number per id, as `{ [id]: number }` in its body. */
export function consentPerId(ctx: Context): Result<ReadonlyMap<string, number>, KestrelError> {
  const raw = ctx.body[BREAK_REFERENCES];
  const agreed = new Map<string, number>();
  if (raw === undefined) return ok(agreed);
  const entries = isRecord(raw) ? Object.entries(raw) : [];
  for (const [id, value] of entries) {
    const count = consentCount(value);
    if (typeof count === "number") agreed.set(id, count);
  }
  if (!isRecord(raw) || agreed.size !== entries.length)
    return ctx.fail(
      "VALIDATION",
      `references/default: body.${BREAK_REFERENCES} does not name a whole number for each id`,
      { parameter: BREAK_REFERENCES },
    );
  return ok(agreed);
}

/** The refusal of a delete `uses` refers to when `agreed` is too few, `undefined` when it may go on. `said` words what was not deleted and how to call it after that. */
export function refusedUse(
  said: { kept: string; it: string },
  uses: Uses,
  agreed: number | undefined,
  details: Record<string, unknown> = {},
): KestrelError<"CONFLICT"> | undefined {
  const { total, hidden, referrers } = uses;
  if (total === 0 || (agreed !== undefined && total <= agreed)) return undefined;
  const documents = total === 1 ? "1 document refers" : `${total} documents refer`;
  const asked = agreed === undefined ? "" : `, and ${BREAK_REFERENCES}=${agreed} was sent for fewer`;
  return failure("CONFLICT", `${said.kept}, because ${documents} to ${said.it}${asked}`, {
    details: { reason: REFERENCED, consent: BREAK_REFERENCES, total, hidden, referrers, ...details },
    hint: `remove the references, or send ${BREAK_REFERENCES}=${total} to delete ${said.it} and leave them broken`,
  });
}
