import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { FAILURES_LISTED, MARKABLE, STATUS, WITHHELD_LISTED } from "./constants.ts";
import { filesKept } from "./helpers.ts";
import { errorsOf, isRemovalMark, pendingOf } from "./leftfiles.ts";
import { deliveryReasonOf, type DeliveryReason } from "./reasons.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, FailedOutput, StaleStatus, StatusRow, TypeStatus, WithheldOutput } from "./types.ts";

const ERROR_CHARS = 1000;

type Found = Omit<FailedOutput, "type" | "docId" | "locale" | "error" | "reason"> & {
  error: string | null;
  reason: DeliveryReason | null;
};

function shortened(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let left = ERROR_CHARS;
  for (const line of lines) {
    const chars = Array.from(line);
    if (chars.length > left) {
      if (kept.length === 0) kept.push(`${chars.slice(0, left).join("")}…`);
      break;
    }
    kept.push(line);
    left -= chars.length + 1;
  }
  const more = lines.length - kept.length;
  return more === 0 ? kept.join("\n") : [...kept, `${more} more`].join("\n");
}

function newestFirst(a: FailedOutput, b: FailedOutput): number {
  return b.since - a.since || a.docId.localeCompare(b.docId) || a.locale.localeCompare(b.locale);
}

/** Counts and lists the renders that failed, the files that have to go and are still stored, and the withheld outputs. */
export function createFailures(rt: Runtime) {
  const { config, db, dependencies, model, deliveredTypes, deliveredLocales } = rt.env;
  const { dbFailure, attemptsOf, pagedRows } = rt.base;

  const isModelType = (type: string): boolean => Object.hasOwn(model.types, type);

  const attemptsLeft = (row: StatusRow): number => Math.max(0, dependencies.maxAttempts - attemptsOf(row));

  const failedRender = (row: StatusRow): Found | null => {
    const marked = row.staleToken !== null && !isRemovalMark(row.staleToken);
    const stored = errorsOf(row);
    const ofMark = marked && stored.staleError !== null;
    const error = ofMark ? stored.staleError : stored.error;
    if (error === null || row.state === "deleted") return null;
    return {
      path: row.path,
      ...(stored.failedPath === null ? {} : { failedPath: stored.failedPath }),
      ...(stored.failedAsset === null ? {} : { failedAsset: stored.failedAsset }),
      what: "render",
      error: shortened(error),
      reason: ofMark ? stored.staleReason : stored.reason,
      since: (marked ? row.staleAt : null) ?? row.updatedAt,
      attemptsLeft: marked ? attemptsLeft(row) : 0,
    };
  };

  const eachFound = async (
    scope: Filter,
    visit: (row: StatusRow, found: Found) => void,
  ): Promise<Result<void, DeliveryError>> => {
    for (const filter of [{ state: "error" }, { state: { ne: "error" }, staleError: { ne: null } }]) {
      const failed = await pagedRows({ ...scope, ...filter }, (rows) => {
        for (const row of rows) {
          const found = failedRender(row);
          if (found !== null) visit(row, found);
        }
        return ok();
      });
      if (isErr(failed)) return failed;
    }
    return pagedRows({ ...scope, pendingRemoval: { ne: null } }, (rows) => {
      for (const row of rows) {
        for (const { path, since, error, reason } of (pendingOf(row) ?? []).filter(
          (entry) => entry.notBefore === undefined || entry.error !== undefined,
        ))
          visit(row, {
            path,
            what: "removal",
            error: error ?? null,
            reason: deliveryReasonOf(reason),
            since: since ?? row.updatedAt,
            attemptsLeft: attemptsLeft(row),
          });
      }
      return ok();
    });
  };

  const eachWithheld = (scope: Filter, visit: (output: WithheldOutput) => void): Promise<Result<void, DeliveryError>> =>
    pagedRows({ ...scope, state: "withheld" }, (rows) => {
      for (const { type, docId, locale, path, withheld, writtenKeys } of rows) {
        if (withheld !== undefined && withheld !== null && path !== null)
          visit({ type, docId, locale, path, ...withheld, filesKept: filesKept({ writtenKeys }) });
      }
      return ok();
    });

  const readNumbers = async (
    stale: number,
  ): Promise<Result<Pick<StaleStatus, "failures" | "removals" | "withheld">, DeliveryError>> => {
    const untried = await db.count(STATUS, { staleToken: { ne: null }, staleAttempts: 0 });
    if (isErr(untried)) return err(dbFailure(untried.error));
    const unsettled = await db.count(STATUS, { state: "deleted", path: { ne: null } });
    if (isErr(unsettled)) return err(dbFailure(unsettled.error));
    const serving = { state: { in: MARKABLE }, path: { ne: null } };
    const delivered = await db.count(STATUS, {
      ...serving,
      type: { in: deliveredTypes },
      locale: { in: deliveredLocales },
    });
    if (isErr(delivered)) return err(dbFailure(delivered.error));
    const served = await db.count(STATUS, serving);
    if (isErr(served)) return err(dbFailure(served.error));
    const failures = { total: 0, retrying: Math.max(0, stale - untried.value), withoutType: 0 };
    let removals = unsettled.value + Math.max(0, served.value - delivered.value);
    const found = await eachFound({}, (row, { what, error }) => {
      if (what === "removal") removals += 1;
      if (error === null) return;
      failures.total += 1;
      if (!isModelType(row.type)) failures.withoutType += 1;
    });
    if (isErr(found)) return found;
    const withheld = { redirected: 0, gone: 0, redirectedFiles: config.redirectedFiles };
    const counted = await eachWithheld({}, (output) => {
      if (!rt.undelivered.isOutside(output)) withheld[output.reason] += 1;
      else if (output.filesKept) removals += 1;
    });
    return isErr(counted) ? counted : ok({ failures, removals, withheld });
  };

  const readTypeStatus = async (type: string): Promise<Result<TypeStatus, DeliveryError>> => {
    if (!isModelType(type)) throw new Error(`delivery/static: the content model has no type "${type}"`);
    const failures: TypeStatus["failures"] = { total: 0, outputs: [] };
    const found = await eachFound({ type }, ({ docId, locale }, { error, reason, ...failure }) => {
      if (error === null) return;
      failures.total += 1;
      failures.outputs = [
        ...failures.outputs,
        { type, docId, locale, ...failure, error, ...(reason === null ? {} : { reason }) },
      ]
        .sort(newestFirst)
        .slice(0, FAILURES_LISTED);
    });
    if (isErr(found)) return found;
    const withheld: TypeStatus["withheld"] = { redirected: 0, gone: 0, outputs: [] };
    if (!deliveredTypes.includes(type)) return ok({ failures, withheld, withoutText: { total: 0, outputs: [] } });
    const withoutText = await rt.exportfiles.readWithoutText(type);
    if (isErr(withoutText)) return withoutText;
    const listed = await eachWithheld({ type, locale: { in: deliveredLocales } }, (output) => {
      withheld[output.reason] += 1;
      if (withheld[output.reason] <= WITHHELD_LISTED) withheld.outputs.push(output);
    });
    return isErr(listed) ? listed : ok({ failures, withheld, withoutText: withoutText.value });
  };

  return { isModelType, readNumbers, readTypeStatus };
}
