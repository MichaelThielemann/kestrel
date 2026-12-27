import { failure, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import { isKept, keptFailure } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import {
  agreesToOmit,
  OMISSION_REASONS,
  OMIT_FIELDS,
  omissionName,
  type RestoreOmission,
} from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import type { TrashEntry } from "./trash.ts";

const joined = (parts: readonly string[]): string =>
  parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) ?? ""}`;
const quoted = (omissions: readonly RestoreOmission[]): string =>
  joined(omissions.map((omission) => `"${omissionName(omission)}"`));

function causesOf(omissions: readonly RestoreOmission[]): string {
  const gone = omissions.filter(({ reason }) => reason === "no-field");
  const other = omissions.filter(({ reason }) => reason === "value-mismatch");
  const taken = omissions.filter(({ reason }) => reason === "value-taken");
  const texts = omissions.flatMap(({ reason, field, path }) =>
    reason === "no-field" || reason === "value-mismatch" || reason === "value-taken"
      ? []
      : [`the HTML at ${path ?? `/${field}`} ${new MarkupRefused(reason).message}`],
  );
  return [
    ...(gone.length === 0 ? [] : [`the site has no place any more for what it holds in ${quoted(gone)}`]),
    ...(other.length === 0
      ? []
      : [
          `what it holds in ${quoted(other)} is no value ${other.length === 1 ? "the field takes" : "these fields take"}`,
        ]),
    ...(taken.length === 0 ? [] : [`another entry holds what it had in ${quoted(taken)}, which was unique`]),
    ...texts,
  ].join("; ");
}

/** `placed`, the omissions the trash finds itself, with those of the steps before that are not among them. */
export function joinedOmissions(
  placed: readonly RestoreOmission[],
  found: readonly RestoreOmission[] = [],
): RestoreOmission[] {
  return [
    ...placed,
    ...found.filter(
      ({ field, path, reason }) =>
        !placed.some((own) => own.field === field && own.path === path && own.reason === reason),
    ),
  ];
}

/**
 * The refusal to bring `entry` back while it holds `omissions`, which cannot come back, or `undefined` when there are none
 * or the request of `ctx` names exactly these. With one in a field the run must not name, no request can agree to them.
 */
export function refusedOmissions(
  ctx: Pick<Context, "query" | "keptFields">,
  { type, documentId }: Pick<TrashEntry, "type" | "documentId">,
  omissions: readonly RestoreOmission[],
): KestrelError | undefined {
  if (omissions.length === 0) return undefined;
  const hidden = omissions.filter(({ field }) => isKept(ctx.keptFields, field));
  if (hidden.length > 0)
    return keptFailure(
      hidden.some(({ reason }) => reason === "no-field" || reason === "value-taken")
        ? "kept-undeclared"
        : "kept-invalid",
      `${type}/${documentId} stays in the trash`,
      [...new Set(hidden.map(({ field }) => field))],
    );
  if (agreesToOmit(omissions, first(ctx.query[OMIT_FIELDS]))) return undefined;
  const names = omissions.map(omissionName).join(",");
  return failure("CONFLICT", `${type}/${documentId} cannot come back as it is: ${causesOf(omissions)}`, {
    details: { reason: omissions[0]?.reason, omit: omissions },
    hint: `send ${OMIT_FIELDS}=${names} to bring it back without ${omissions.length === 1 ? "this value, which is lost then" : "these values, which are lost then"}${omissions.some(({ reason }) => reason === "no-field") ? ", or declare the field again and bring it back whole" : ""}`,
  });
}

/** What {@link OMIT_FIELDS} is, for the query of a step. */
export const OMIT_FIELDS_QUERY: Record<string, JsonSchema> = {
  [OMIT_FIELDS]: {
    type: "string",
    description:
      "agrees to bring the entry back without the parts that cannot come back: the `path` of each entry of `details.omit`, or its `field` where it has none, separated by commas; other parts than these are asked about again",
  },
};

/** What a 409 of a step says that asks about the parts of an entry which cannot come back. */
export const CANNOT_RETURN = `the first \`reason\` of \`details.omit\` (${Object.keys(OMISSION_REASONS).join(", ")}), which lists the parts that cannot come back`;

/** What a 400 of such a step says when no request of the caller can agree to them. */
export const OMITS_KEPT =
  ", or a part that cannot come back in a field the caller may not see (`details.reason` `kept-undeclared`, `kept-invalid`)";
