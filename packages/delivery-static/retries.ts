import { errorData } from "@michaelthielemann/kestrel/logger";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { COPY_SUFFIX, FAILURES_LISTED, ROW_PAGE, STATUS, UNPUBLISH_TRIES } from "./constants.ts";
import { chunks, firstVersion, hashesKnown } from "./helpers.ts";
import { statusIdOf, type OutputRef } from "./keys.ts";
import {
  atOnce,
  dueOf,
  filesPathOf,
  isRemovalMark,
  isStoreFailure,
  isWithdrawn,
  pendingOf,
  refusedText,
  removalMark,
  UNMARKED,
} from "./leftfiles.ts";
import { storageCauseOf, type DeliveryReason } from "./reasons.ts";
import type { RefusedRemoval } from "./removal.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError, PendingRemoval, PublishStatus, RenderUpload, StatusRow } from "./types.ts";

/** A row stored for an output that has none any more, so that a render still under way loses against it. */
export function tombstoneOf(output: OutputRef, at: number): Omit<StatusRow, "createdAt"> {
  const { type, docId, locale } = output;
  return {
    id: statusIdOf(type, docId, locale),
    type,
    docId,
    locale,
    state: "deleted",
    ...FILELESS,
    publishedAt: null,
    updatedAt: at,
    version: firstVersion(),
    depSet: null,
    depCount: null,
    ...UNMARKED,
    claimedBy: null,
    claimedAt: null,
    pendingRemoval: null,
  };
}

const FILELESS = {
  path: null,
  writtenKeys: {},
  writtenHashes: null,
  error: null,
  errorReason: null,
  failedPath: null,
  failedAsset: null,
  withheld: null,
} as const;

/** What a removal left over: the first failure and the files, or `null` when nothing is left. */
export type Settled = { error: DeliveryError; left: PendingRemoval[] } | null;

/** Removes the files outputs left, records what the store refused as a failure of the output, and tries it again. */
export function createRetries(rt: Runtime) {
  const { config, db, logger, now, claimTtlMs, startedAt, dependencies, deliveredTypes, state } = rt.env;
  const { dbFailure, attemptsOf, backoffMs, pagedRows, readRow, toPublic } = rt.base;

  const abandonedBefore = (at: number): number => Math.max(at - claimTtlMs, startedAt - 1);

  const withFailure = (entry: PendingRemoval, error: string, reason: DeliveryReason | null): PendingRemoval => {
    const failed: PendingRemoval = { ...entry, since: entry.since ?? now(), error };
    if (reason === null) delete failed.reason;
    else failed.reason = reason;
    return failed;
  };

  const noted = (row: Pick<StatusRow, "state">, refused: readonly RefusedRemoval[]): Settled => {
    const [first] = refused;
    if (first === undefined) return null;
    const what = (keys: readonly string[]) =>
      isWithdrawn(row) ? "withdrawn" : keys.every((key) => key.endsWith(COPY_SUFFIX)) ? "copy" : "moved";
    return {
      error: first.error,
      left: refused.map(({ entry, error }) =>
        withFailure(entry, refusedText(what(entry.keys), error), storageCauseOf(error)),
      ),
    };
  };

  const leftOf = (row: StatusRow): PendingRemoval[] | null => {
    const keys = Object.values(rt.removal.recordedKeys(row));
    const path = filesPathOf(config.prefix, row);
    const own =
      path === null
        ? []
        : rt.removal.leftBehind(path, keys, { own: false, ...(hashesKnown(row, keys) ? { hashed: true } : {}) });
    const left = [...atOnce(pendingOf(row) ?? []), ...own];
    return left.length === 0 ? null : left;
  };

  const withdrawn = (row: StatusRow) => ({
    state: "deleted" as const,
    ...FILELESS,
    version: (row.version ?? 0) + 1,
    updatedAt: now(),
    depSet: null,
    depCount: null,
    ...UNMARKED,
    claimedBy: null,
    claimedAt: null,
    pendingRemoval: leftOf(row),
    removeAt: null,
  });

  const reopened = (row: StatusRow): Partial<StatusRow> => {
    const version = (row.version ?? 0) + 1;
    return {
      state: "draft",
      ...FILELESS,
      writtenKeys: null,
      version,
      sourceRowVersion: version,
      updatedAt: now(),
      depSet: null,
      depCount: null,
      pendingRemoval: leftOf(row),
    };
  };

  const shownError = (left: readonly PendingRemoval[]): string | null => left.at(-1)?.error ?? null;

  const failedAttempt = (
    row: Pick<StatusRow, "state">,
    attempts: number,
    left: readonly PendingRemoval[],
  ): Partial<StatusRow> => ({
    staleAttempts: attempts,
    staleError: shownError(left),
    staleReason: left.at(-1)?.reason ?? null,
    staleRetryAt: row.state === "deleted" ? null : now() + backoffMs(attempts),
  });

  const firstFailure = (row: Pick<StatusRow, "state">, left: readonly PendingRemoval[]): Partial<StatusRow> => ({
    staleToken: removalMark(),
    staleAt: now(),
    ...failedAttempt(row, 1, left),
  });

  const logRefused = (output: OutputRef, { error, left }: NonNullable<Settled>, attempts: number): void =>
    logger.error(
      "delivery/static: could not delete files that have to go, so they are still online; the deletion is repeated",
      {
        type: output.type,
        docId: output.docId,
        locale: output.locale,
        attempts,
        files: left.map(({ path, keys }) => ({ path, keys })),
        ...errorData(error),
      },
    );

  const settle = async (row: StatusRow, counts: boolean): Promise<Result<Settled, DeliveryError>> => {
    const gone = row.state === "deleted";
    const ownKeys = gone && row.path !== null ? Object.values(await rt.removal.ownedKeys(row)) : [];
    const own = gone && row.path !== null ? rt.removal.leftBehind(row.path, ownKeys, { own: false }) : [];
    const { due, waiting, removeAt } = dueOf([...(pendingOf(row) ?? []), ...own], now());
    const refused = await rt.removal.removePending(
      { id: row.id, state: row.state, path: gone ? null : row.path },
      due,
      gone ? null : row.writtenKeys,
      hashesKnown(row, ownKeys) ? own : [],
    );
    const settled = noted(row, refused);
    const left = [...(settled?.left ?? []), ...waiting];
    const saved = await db.updateMany<StatusRow>(
      STATUS,
      { id: row.id, version: row.version, state: row.state },
      { ...(gone ? FILELESS : {}), pendingRemoval: left.length === 0 ? null : left, removeAt },
    );
    if (isErr(saved)) return err(dbFailure(saved.error));
    if (saved.value === 0) return ok(null);
    const token = row.staleToken;
    const attempts = attemptsOf(row) + 1;
    let marked: Awaited<ReturnType<typeof db.updateMany>> = ok(0);
    if (settled === null)
      marked = isRemovalMark(token)
        ? await db.updateMany<StatusRow>(STATUS, { id: row.id, staleToken: token }, UNMARKED)
        : marked;
    else if (token === null)
      marked = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version, staleToken: null },
        firstFailure(row, settled.left),
      );
    else if (counts && isRemovalMark(token))
      marked = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, staleToken: token },
        failedAttempt(row, attempts, settled.left),
      );
    if (isErr(marked)) return err(dbFailure(marked.error));
    if (settled !== null) state.loop?.wake();
    return ok(settled);
  };

  const retry = async (row: StatusRow): Promise<Result<Settled, DeliveryError>> => {
    const settled = await settle(row, true);
    if (!isErr(settled) && settled.value !== null) logRefused(row, settled.value, attemptsOf(row) + 1);
    return settled;
  };

  const finishWithdrawal = async (row: StatusRow): Promise<Result<PublishStatus | null, DeliveryError>> => {
    if (row.path !== null || pendingOf(row) !== null) {
      const settled = await retry(row);
      if (isErr(settled)) return settled;
      if (settled.value !== null && !isStoreFailure(settled.value.error)) return err(settled.value.error);
    }
    const uploads = await rt.lateuploads.settleUploadsOf(row);
    if (isErr(uploads)) return uploads;
    const after = await readRow(row.type, row.docId, row.locale);
    if (isErr(after)) return after;
    return ok(after.value === null || pendingOf(after.value) === null ? null : toPublic(after.value));
  };

  const resumeRowRemovals = async (at: number): Promise<Result<void, DeliveryError>> => {
    const givenUp: Array<OutputRef & { path: string }> = [];
    let untried = 0;
    let last: DeliveryError | undefined;
    const walked = await pagedRows(
      { pendingRemoval: { ne: null }, claimedBy: null, updatedAt: { lte: abandonedBefore(at) } },
      async (rows) => {
        for (const row of rows) {
          if (row.state !== "deleted" && dueOf(pendingOf(row) ?? [], at).due.length === 0) continue;
          if (row.staleToken === null) untried += 1;
          if (state.stopping || (row.staleToken === null && untried > ROW_PAGE)) continue;
          const due =
            row.staleToken === null ||
            (isRemovalMark(row.staleToken) &&
              attemptsOf(row) < dependencies.maxAttempts &&
              (row.staleRetryAt ?? 0) <= at);
          const settled = due ? await retry(row) : await settle(row, false);
          if (isErr(settled))
            logger.error(
              "delivery/static: could not record what became of the files an output left, the next recovery pass tries again",
              { id: row.id, ...errorData(settled.error) },
            );
          else if (settled.value !== null && !due) {
            givenUp.push(
              ...settled.value.left.map(({ path }) => ({ type: row.type, docId: row.docId, locale: row.locale, path })),
            );
            last = settled.value.error;
          }
        }
        return ok();
      },
    );
    const listed = [
      ...givenUp.filter(({ type }) => !rt.failures.isModelType(type)),
      ...givenUp.filter(({ type }) => rt.failures.isModelType(type)),
    ].slice(0, FAILURES_LISTED);
    if (last !== undefined)
      logger.error(
        "delivery/static: files that have to go still could not be deleted, so they are still online; every recovery pass tries again",
        { count: givenUp.length, outputs: listed, ...errorData(last) },
      );
    return walked;
  };

  const removeWaited = async (row: StatusRow): Promise<Result<void, DeliveryError>> => {
    const settled = await retry(row);
    return isErr(settled) ? settled : ok();
  };

  const resumeWaited = (at: number): Promise<Result<void, DeliveryError>> =>
    pagedRows({ removeAt: { lte: at }, claimedBy: null }, async (rows) => {
      for (const row of rows) {
        if (state.stopping) continue;
        const removed = await removeWaited(row);
        if (isErr(removed))
          logger.error(
            "delivery/static: could not remove the files a moved page left, the next recovery pass tries again",
            { id: row.id, ...errorData(removed.error) },
          );
      }
      return ok();
    });

  const resumePending = async (at: number): Promise<Result<void, DeliveryError>> => {
    const waited = await resumeWaited(at);
    if (isErr(waited)) return waited;
    const rows = await resumeRowRemovals(at);
    return isErr(rows) ? rows : rt.lateuploads.resumeLostRenders(at);
  };

  const sweepTombstones = async (at: number): Promise<Result<number, DeliveryError>> => {
    let swept = 0;
    const tombstones = await db.findMany<StatusRow>(
      STATUS,
      { state: "deleted", updatedAt: { lte: at - claimTtlMs }, pendingRemoval: null },
      { limit: ROW_PAGE },
    );
    if (isErr(tombstones)) return err(dbFailure(tombstones.error));
    for (const row of tombstones.value.items) {
      if (row.path !== null) {
        const settled = await retry(row);
        if (isErr(settled) || settled.value !== null) continue;
      }
      const deleted = await db.deleteMany(STATUS, { id: row.id, version: row.version, state: "deleted", path: null });
      if (isErr(deleted)) return err(dbFailure(deleted.error));
      swept += deleted.value;
    }
    return ok(swept);
  };

  const rearm = async (rows: readonly StatusRow[]): Promise<Result<number, DeliveryError>> => {
    const at = now();
    for (const deleted of [false, true]) {
      for (const chunk of chunks(
        rows.filter((row) => (row.state === "deleted") === deleted),
        ROW_PAGE,
      )) {
        const armed = await db.updateMany<StatusRow>(
          STATUS,
          { id: { in: chunk.map((row) => row.id) }, staleAttempts: { gte: dependencies.maxAttempts } },
          { staleRetryAt: deleted ? null : at, staleAttempts: 0, staleError: null, staleReason: null },
        );
        if (isErr(armed)) return err(dbFailure(armed.error));
        state.deletedRearmed ||= deleted;
      }
    }
    const dispatched = await rt.marking.dispatch(rows.filter((row) => deliveredTypes.includes(row.type)));
    return isErr(dispatched) ? dispatched : ok(rows.length);
  };

  const retryRearmed = async (): Promise<Result<void, DeliveryError>> => {
    if (!state.deletedRearmed) return ok();
    state.deletedRearmed = false;
    return pagedRows(
      { state: "deleted", staleToken: { ne: null }, staleAttempts: 0, claimedBy: null },
      async (rows) => {
        for (const row of rows) {
          if (state.stopping || !isRemovalMark(row.staleToken)) continue;
          const settled = await retry(row);
          if (isErr(settled)) return settled;
        }
        return ok();
      },
    );
  };

  const noteLate = async ({ output, path, keys, hashes }: RenderUpload, error: DeliveryError): Promise<void> => {
    const failed = (cause: DeliveryError): void =>
      logger.error(
        "delivery/static: could not record on its status that the files of a render that lost are still stored",
        { ...output, path, ...errorData(cause) },
      );
    const late: PendingRemoval = { path, keys, own: false, expected: hashes };
    for (let tries = 0; tries < UNPUBLISH_TRIES; tries++) {
      const found = await readRow(output.type, output.docId, output.locale);
      if (isErr(found)) return failed(found.error);
      if (found.value === null) {
        const gone = { state: "deleted" as const };
        const left = noted(gone, [{ entry: late, error }])?.left ?? [];
        const created = await db.createOne<StatusRow>(STATUS, {
          ...tombstoneOf(output, now()),
          pendingRemoval: left,
          ...firstFailure(gone, left),
        });
        if (!isErr(created)) return;
        if (created.error.code !== "CONFLICT") return failed(dbFailure(created.error));
        continue;
      }
      const row = found.value;
      const known = pendingOf(row) ?? [];
      const left = noted(row, [{ entry: late, error }])?.left ?? [];
      if (known.some((entry) => entry.expected !== undefined && entry.path === path)) return;
      const added = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version },
        { pendingRemoval: [...known, ...left] },
      );
      if (isErr(added)) return failed(dbFailure(added.error));
      if (added.value === 0) continue;
      const marked = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version, staleToken: null },
        firstFailure(row, left),
      );
      if (isErr(marked)) return failed(dbFailure(marked.error));
      state.loop?.wake();
      return;
    }
  };

  return {
    removeWaited,
    abandonedBefore,
    noted,
    withdrawn,
    reopened,
    shownError,
    firstFailure,
    logRefused,
    settle,
    retry,
    finishWithdrawal,
    resumePending,
    sweepTombstones,
    rearm,
    retryRearmed,
    noteLate,
  };
}
