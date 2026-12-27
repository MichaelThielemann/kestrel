import { randomUUID } from "node:crypto";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { FOUND_FILES, STATE, STATUS } from "./constants.ts";
import type { IndexCandidate } from "./entries.ts";
import { filesKept, transientOnly } from "./helpers.ts";
import { pendingOf } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, StateRow, StatusRow } from "./types.ts";
import { createWaitingPages, type WaitingPages } from "./waitingpages.ts";

const NONE = "{}";

/** Records the files of published pages that are online without a status row, so that they go when the page goes. */
export interface FoundFiles {
  /**
   * Looks for such pages while there are more published pages than rendered ones, until an index export has listed
   * rendered pages only. After that it looks once per process, when there are more published pages than rows of them,
   * and asks for another index export, unless the last search found no file and ended with the same numbers. A failure
   * is logged, and the next call looks again.
   */
  record(): Promise<void>;
  /** Looks for them in a database that was restored, also when no row seems to be missing, and asks for another index export. */
  recordRestored(): Promise<Result<void, DeliveryError>>;
}

export function createFoundFiles(rt: Runtime): FoundFiles {
  const { content, db, logger, now, deliveredTypes, deliveredLocales, state } = rt.env;
  const { dbFailure, logged, writeState } = rt.base;
  let isCompared = false;

  const missingRows = async (recovered: boolean): Promise<Result<string, DeliveryError>> => {
    const missing: Record<string, number> = {};
    for (const type of deliveredTypes) {
      for (const locale of deliveredLocales) {
        const published = await content.list(type, rt.exportfiles.filterFor(type), {
          ...(locale === "" ? {} : { locale }),
          limit: 1,
        });
        if (isErr(published)) return err(transientOnly(published.error, "content@1"));
        const rows = await db.count(STATUS, {
          type,
          locale,
          state: { in: ["live", "error", "withheld"] },
          ...(recovered ? {} : { path: { ne: null } }),
        });
        if (isErr(rows)) return err(dbFailure(rows.error));
        if (published.value.total > rows.value) missing[`${type}/${locale}`] = published.value.total - rows.value;
      }
    }
    return ok(JSON.stringify(missing));
  };

  const dropNote = async (): Promise<Result<void, DeliveryError>> => {
    const dropped = await db.deleteMany(STATE, { id: FOUND_FILES });
    return isErr(dropped) ? err(dbFailure(dropped.error)) : ok();
  };

  const wasSearched = async (missing: string): Promise<Result<boolean, DeliveryError>> => {
    const last = await db.findOne<StateRow>(STATE, { id: FOUND_FILES });
    if (isErr(last)) return err(dbFailure(last.error));
    if (missing !== NONE || last.value === null) return ok(last.value?.value === missing);
    const dropped = await dropNote();
    return isErr(dropped) ? dropped : ok(false);
  };

  const isNeeded = async (recovered: boolean): Promise<Result<boolean, DeliveryError>> => {
    if (recovered && isCompared) return ok(false);
    const missing = await missingRows(recovered);
    if (isErr(missing)) return missing;
    const searched = recovered ? await wasSearched(missing.value) : ok(false);
    if (isErr(searched)) return searched;
    return ok(missing.value !== NONE && !searched.value);
  };

  const recordPages = async (
    pages: readonly IndexCandidate[],
    found: WaitingPages,
    search: { taken: Set<string>; count: number },
  ): Promise<Result<void, DeliveryError>> => {
    if (pages.length === 0) return ok();
    const known = await db.findMany<StatusRow>(
      STATUS,
      { id: { in: pages.map(({ rowId }) => rowId) } },
      { limit: pages.length },
    );
    if (isErr(known)) return err(dbFailure(known.error));
    const rows = new Map(known.value.items.map((row) => [row.id, row]));
    for (const { rowId, type, docId, locale, path } of pages) {
      const row = rows.get(rowId);
      const isTaken = search.taken.has(path);
      search.taken.add(path);
      if (
        row !== undefined &&
        (isTaken || filesKept(row) || (pendingOf(row) ?? []).some((entry) => entry.path === path))
      )
        continue;
      const dropped = search.count === 0 ? await dropNote() : ok();
      if (isErr(dropped)) return dropped;
      const writtenKeys = isTaken ? {} : found.filesAt(path);
      const at = now();
      const recorded: Result<unknown, PersistenceError> =
        row === undefined
          ? await db.createOne<StatusRow>(STATUS, {
              id: rowId,
              type,
              docId,
              locale,
              state: "draft",
              path: null,
              writtenKeys,
              error: null,
              errorReason: null,
              withheld: null,
              publishedAt: null,
              updatedAt: at,
              version: 0,
              sourceRowVersion: 0,
              depSet: null,
              depCount: null,
              staleAt: at,
              staleToken: randomUUID(),
              staleRetryAt: at,
              staleAttempts: 0,
              staleError: null,
              staleReason: null,
              claimedBy: null,
              claimedAt: null,
              pendingRemoval: null,
            })
          : await db.updateMany<StatusRow>(
              STATUS,
              { id: rowId, version: row.version, path: null, state: { in: ["draft", "error"] } },
              { writtenKeys },
            );
      if (!isErr(recorded)) search.count += 1;
      else if (recorded.error.code !== "CONFLICT") return err(dbFailure(recorded.error));
    }
    return ok();
  };

  const recordAll = async (restored: boolean): Promise<Result<number, DeliveryError>> => {
    const recovered = await rt.exportfiles.hasRecovered();
    if (isErr(recovered)) return recovered;
    const needed = restored ? ok(true) : await isNeeded(recovered.value);
    if (isErr(needed)) return needed;
    const forgotten = needed.value && recovered.value ? await rt.exportfiles.forgetRecovered() : ok();
    if (isErr(forgotten)) return forgotten;
    isCompared ||= recovered.value;
    if (!needed.value) return ok(0);
    const found = createWaitingPages(rt);
    const visitWaiting = found.walk();
    const search = { taken: new Set<string>(), count: 0 };
    for (const type of deliveredTypes) {
      const visited = await visitWaiting(type, (pages) => recordPages(pages, found, search));
      if (isErr(visited)) return visited;
    }
    if (search.count === 0 && recovered.value && found.listsPages()) {
      const left = await missingRows(true);
      logged(
        "could not note that the files of pages without a status row were searched, the next start searches them again",
        {},
      )(isErr(left) ? left : await writeState(FOUND_FILES, left.value));
    }
    return ok(search.count);
  };

  const recordAndTell = async (restored: boolean): Promise<Result<void, DeliveryError>> => {
    const recorded = await recordAll(restored);
    if (isErr(recorded)) return recorded;
    const count = recorded.value;
    if (count === 0) return ok();
    logWarn(
      logger,
      `delivery/static: ${count} published ${count === 1 ? "page is" : "pages are"} online, but no status row names the stored files, as after a lost or restored database; they are recorded now, and the pages are rendered again`,
      { code: "status-rows-missing", count },
    );
    state.loop?.wake();
    return ok();
  };

  return {
    async record() {
      const failed = (error: unknown): void =>
        logger.error(
          "delivery/static: could not look for the stored files of published pages that no status row names, so such a page stays online when it is withdrawn; the next recovery pass looks again",
          errorData(error),
        );
      await recordAndTell(false).then((recorded) => {
        if (isErr(recorded)) failed(recorded.error);
      }, failed);
    },
    recordRestored: () => recordAndTell(true),
  };
}
