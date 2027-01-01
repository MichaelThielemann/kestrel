import { incompleteCause } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { isKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { withoutOmissions } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { first, stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { NOT_NAMED } from "./complete.step.ts";
import { createJudge, judged, restoredAs } from "./complete.judge.ts";
import { joinedOmissions, refusedOmissions } from "./trash.omit.ts";
import type { PlacedEntry } from "./trash.places.ts";
import { argumentOf, trashOf, type Instance } from "./trash.steps.ts";
import type { TrashEntry } from "./trash.ts";
import type { ContentReason } from "./reasons.ts";

function confirmed(raw: Context["query"][string]): boolean {
  return first(raw) === "true";
}

async function holderOf(
  content: Instance,
  entry: TrashEntry,
  { fields, locale }: PlacedEntry,
): Promise<Result<string | undefined, KestrelError>> {
  for (const [field, raw] of Object.entries(content.model().types[entry.type]?.fields ?? {})) {
    const value = fields[field];
    if (value === undefined || value === null || !contentFieldDefinition(raw).unique) continue;
    const page = await content.list(
      entry.type,
      { [field]: value },
      locale === null ? { limit: 2 } : { limit: 2, locale },
    );
    if (isErr(page)) return page;
    const other = page.value.items.find((doc) => doc.id !== entry.documentId);
    if (other !== undefined) return ok(other.id);
  }
  return ok(undefined);
}

const withoutPath = (check: ImportCheck): ImportCheck =>
  check.path === undefined ? check : { ...check, path: { ...check.path, path: null } };

function conflictCause(check: ImportCheck, holder: string | undefined): string {
  if (check.reason !== "path") return `${holder ?? "another entry"} holds a value that must be unique`;
  const path = check.path?.path;
  const named = typeof path === "string" ? `path ${path}` : "its public path";
  const conflict = check.path?.conflict;
  if (conflict?.reason === "taken") return `${named} is taken by ${conflict.id ?? "another entry"}; free the path`;
  if (conflict?.reason === "reserved") return `${named} lies under a reserved path; only another slug helps`;
  if (conflict?.reason === "locale") return `${named} starts with a locale code; only another slug helps`;
  return `${named} cannot be used; only another slug helps`;
}

export function requireRestorableStep(content: Instance) {
  return stepFactory((arg: string) => {
    const { type, live, status, address, always } = argumentOf(content, "requireRestorable", arg, [
      "liveField",
      "live",
      "initial",
      "always",
      "address",
    ]);
    const trash = trashOf(content);
    const judge =
      status === undefined && !always
        ? undefined
        : createJudge(content, { type, ...(status === undefined ? {} : { status }), address });
    return async (ctx: Context) => {
      const entryId = ctx.params.entry;
      if (!entryId) return ctx.fail("VALIDATION", "missing entry");
      const read = await trash.read(entryId);
      if (isErr(read)) return ctx.fail(read.error);
      const entry: TrashEntry | null = read.value;
      if (entry === null || entry.type !== type)
        return ctx.fail("NOT_FOUND", `the trash of ${type} has no entry "${entryId}"`);
      const places = await trash.place(entry);
      if (isErr(places)) return ctx.fail(places.error);
      const { keptFields: kept, importCheck = { status: "new" } } = ctx;
      const omissions = joinedOmissions(places.value.omissions, ctx.restoreOmissions);
      const check: ImportCheck =
        kept === undefined || (address !== undefined && !isKept(kept, address))
          ? importCheck
          : withoutPath(importCheck);
      if (entry.kind === "document" && check.existingId === entry.documentId) {
        return ctx.fail("CONFLICT", `${type}/${entry.documentId} cannot be restored: it exists again`, {
          reason: "exists" satisfies ContentReason,
          existingId: entry.documentId,
        });
      }
      if (check.status === "conflict") {
        let holder = check.existingId;
        if (check.reason !== "path" && holder === entry.documentId) {
          const found = await holderOf(content, entry, places.value);
          if (isErr(found)) return ctx.fail(found.error);
          holder = found.value;
        }
        return ctx.fail("CONFLICT", `${type}/${entry.documentId} cannot be restored: ${conflictCause(check, holder)}`, {
          reason: check.reason ?? "conflict",
          ...(holder === undefined ? {} : { existingId: holder }),
          ...(typeof check.path?.path === "string" ? { path: check.path.path } : {}),
          ...(check.path?.conflict ? { pathReason: check.path.conflict.reason } : {}),
          ...(check.path?.conflict?.id === undefined ? {} : { holderId: check.path.conflict.id }),
        });
      }
      if (entry.kind === "document" && check.status !== "new") {
        const same = check.existingId === undefined;
        return ctx.fail(
          "CONFLICT",
          `${type}/${entry.documentId} cannot be restored: ${same ? "it exists again" : `${String(check.existingId)} holds a value that must be unique`}`,
          {
            reason: (same ? "exists" : "unique") satisfies ContentReason,
            existingId: check.existingId ?? entry.documentId,
          },
        );
      }
      const refusal = refusedOmissions(ctx, entry, omissions);
      if (refusal !== undefined) return ctx.fail(refusal);
      const fields = withoutOmissions(places.value.fields, omissions);
      const holdsLive = (fields: Record<string, unknown>) =>
        always || (live !== undefined && fields[live.field] === live.value);
      if ((always || live !== undefined) && !confirmed(ctx.query.confirmed)) {
        let comesBackLive = holdsLive(fields);
        if (!comesBackLive && entry.kind === "translation") {
          const current = await content.get(type, entry.documentId);
          if (isErr(current)) return ctx.fail(current.error);
          comesBackLive = current.value !== null && holdsLive(current.value);
        }
        if (comesBackLive) {
          const stored = await content.stored(type, entry.documentId);
          if (isErr(stored)) return ctx.fail(stored.error);
          const judgement = judged(
            () =>
              judge?.judge({
                saved: places.value.locale ?? content.model().defaultLocale,
                stored: stored.value,
                given: fields,
                keptFields: kept,
              }),
            { keptFields: kept },
          );
          if (isErr(judgement)) return ctx.fail(judgement.error);
          const { incomplete = null, shown = null } = judgement.value ?? {};
          const written = incomplete === null ? undefined : restoredAs(status, stored.value);
          const cause =
            shown === null ? "a required field is empty that this account may not see" : incompleteCause(shown);
          const state =
            written === undefined || (status !== undefined && isKept(kept, status.field)) ? undefined : written;
          const what =
            written !== undefined
              ? `was live and comes back ${state === undefined ? "offline" : `in the state ${state}`}: ${cause}`
              : `is live and comes back live${incomplete === null ? "" : `, although ${cause}`}`;
          return ctx.fail("CONFLICT", `${type}/${entry.documentId} ${what}; restore it with confirmed=true`, {
            reason: "confirm" satisfies ContentReason,
            ...(live === undefined || isKept(kept, live.field) ? {} : { field: live.field, value: live.value }),
            ...(state === undefined ? {} : { written: state }),
            ...(incomplete === null ? {} : (shown ?? NOT_NAMED)),
          });
        }
      }
      return ok(
        omissions.length === 0
          ? ctx
          : { ...ctx, body: withoutOmissions(ctx.body, omissions), payload: withoutOmissions(ctx.payload, omissions) },
      );
    };
  });
}
