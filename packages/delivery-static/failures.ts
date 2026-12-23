import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { FAILURES_LISTED, STATUS } from "./constants.ts";
import { isRemovalMark, pendingOf } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, FailedOutput, StaleStatus, StatusRow } from "./types.ts";

const ERROR_CHARS = 300;

function shortened(text: string): string {
  const [line = ""] = text.split("\n", 1);
  const short = Array.from(line).slice(0, ERROR_CHARS).join("");
  return short === text ? text : `${short}…`;
}

function newestFirst(a: FailedOutput, b: FailedOutput): number {
  return b.since - a.since || a.type.localeCompare(b.type) || a.docId.localeCompare(b.docId) || a.locale.localeCompare(b.locale);
}

/** Lists the renders that failed and the files the blob store did not delete. */
export function createFailures(rt: Runtime) {
  const { db, dependencies } = rt.env;
  const { dbFailure, attemptsOf, pagedRows } = rt.base;

  const attemptsLeft = (row: StatusRow): number => Math.max(0, dependencies.maxAttempts - attemptsOf(row));

  const failedRender = (row: StatusRow): Omit<FailedOutput, "type" | "docId" | "locale"> | null => {
    const marked = row.staleToken !== null && !isRemovalMark(row.staleToken);
    const error = (marked ? row.staleError : null) ?? row.error;
    if (error === null || row.state === "deleted") return null;
    return { path: row.path, what: "render", error: shortened(error), since: (marked ? row.staleAt : null) ?? row.updatedAt, attemptsLeft: marked ? attemptsLeft(row) : 0 };
  };

  const readFailures = async (stale: number): Promise<Result<StaleStatus["failures"], DeliveryError>> => {
    const untried = await db.count(STATUS, { staleToken: { ne: null }, staleAttempts: 0 });
    if (isErr(untried)) return err(dbFailure(untried.error));
    const failures: StaleStatus["failures"] = { total: 0, retrying: Math.max(0, stale - untried.value), outputs: [] };
    const add = ({ type, docId, locale }: StatusRow, failure: Omit<FailedOutput, "type" | "docId" | "locale"> | null): void => {
      if (failure === null) return;
      failures.total += 1;
      failures.outputs = [...failures.outputs, { type, docId, locale, ...failure }].sort(newestFirst).slice(0, FAILURES_LISTED);
    };
    const failed = await pagedRows({ state: "error" }, (rows) => {
      for (const row of rows) add(row, failedRender(row));
      return ok();
    });
    if (isErr(failed)) return failed;
    const kept = await pagedRows({ state: { ne: "error" }, staleError: { ne: null } }, (rows) => {
      for (const row of rows) add(row, failedRender(row));
      return ok();
    });
    if (isErr(kept)) return kept;
    const left = await pagedRows({ pendingRemoval: { ne: null } }, (rows) => {
      for (const row of rows) {
        for (const { path, since, error } of pendingOf(row) ?? []) {
          if (error !== undefined) add(row, { path, what: "removal", error, since: since ?? row.updatedAt, attemptsLeft: attemptsLeft(row) });
        }
      }
      return ok();
    });
    return isErr(left) ? left : ok(failures);
  };

  return { readFailures };
}
