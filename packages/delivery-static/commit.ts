import { randomUUID } from "node:crypto";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { publishedLocale } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { unreadOf } from "./declared.ts";
import { statusIdOf, type OutputRef } from "./keys.ts";
import type {
  DeliveryError,
  Flight,
  PendingRemoval,
  RenderNote,
  RenderOutcome,
  StatusRow,
  Target,
  Work,
} from "./types.ts";
import { ALL_OUTPUTS, DEPENDENCY_SETS, REMARKABLE, STATUS } from "./constants.ts";
import { filesKept, hashesKnown, hashesOf, readsOf, sourceOf, transientOnly } from "./helpers.ts";
import { atOnce, dueOf, filesPathOf, isRemovalMark, pendingOf, removalMark, UNMARKED } from "./leftfiles.ts";
import type { Settled } from "./retries.ts";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";

export function createCommit(rt: Runtime) {
  const { config, content, site, db, logger, now, claimTtlMs, sharedStore, state } = rt.env;
  const { siteRules, dbFailure, backoffMs, toPublic, maskEarlierError, readRow, logged } = rt.base;

  const movedSince = async (output: OutputRef, path: string | null): Promise<Result<boolean, DeliveryError>> => {
    const rules = siteRules(output.type);
    const options = { ...(output.locale === "" ? {} : { locale: output.locale }), rules };
    const view = await publishedLocale(content, output.type, output.docId, options.locale, rules.filter, {
      fallback: config.fallback,
    });
    if (isErr(view)) return err(transientOnly(view.error, "content@1"));
    if (view.value === null || unreadOf(view.value) !== undefined) return ok(path !== null);
    const linked = await site.resolveLinks(output.type, view.value, options);
    if (isErr(linked)) return err(transientOnly(linked.error, "site@1"));
    return ok(site.pathOf(output.type, linked.value, options) !== path);
  };

  const keptFor = (entry: PendingRemoval, before: StatusRow, notBefore: number): PendingRemoval => {
    const hashes = hashesOf(before);
    const known = entry.keys.flatMap((key) =>
      hashes?.[key]?.length === 1 ? [[key, hashes[key][0] ?? ""] as const] : [],
    );
    const recorded = hashesKnown(before, entry.keys) ? { hashed: true } : {};
    return {
      ...entry,
      ...recorded,
      ...(known.length === entry.keys.length ? { expected: Object.fromEntries(known) } : {}),
      notBefore,
    };
  };

  const commit = async (
    flight: Flight,
    output: OutputRef,
    before: StatusRow | null,
    renderId: string,
    target: Target,
    work: Work,
  ): Promise<Result<RenderOutcome, DeliveryError>> => {
    const note: RenderNote = { id: renderId, stored: work.upload !== undefined, settled: true };
    const outcome = await write(flight, output, before, renderId, target, work, note);
    if (note.stored && note.settled && !isErr(outcome)) await rt.removal.dropUpload(renderId);
    return outcome;
  };

  const write = async (
    flight: Flight,
    output: OutputRef,
    before: StatusRow | null,
    renderId: string,
    target: Target,
    work: Work,
    note: RenderNote,
  ): Promise<Result<RenderOutcome, DeliveryError>> => {
    const mayKeep =
      target.state === "withheld" &&
      target.withheld.reason === "redirected" &&
      config.redirectedFiles === "keep" &&
      before !== null &&
      filesPathOf(config.prefix, before) === target.path;
    const own = mayKeep ? await rt.removal.ownFiles(before) : ok({ kept: {}, hashes: {}, foreign: {}, unknown: [] });
    if (isErr(own)) return own;
    const masked = before === null ? ok() : await maskEarlierError(before);
    if (isErr(masked)) return masked;
    const { kept, hashes: keptHashes, foreign, unknown } = own.value;
    const set = await rt.depsets.recordSet(output, before, renderId, work.set);
    const dropOwnSet = async (): Promise<void> => {
      if (set === null) return;
      const rowsGone = await rt.depsets.deleteDependencyRows(set.created);
      if (isErr(rowsGone)) {
        logger.error(
          "delivery/static: could not remove the dependencies of a render that lost, the sweep removes them",
          { ...output, ...errorData(rowsGone.error) },
        );
        return;
      }
      const removed = await db.deleteMany(DEPENDENCY_SETS, { id: set.setId });
      if (isErr(removed))
        logger.error(
          "delivery/static: could not remove the dependency set of a render that lost, the sweep removes it",
          { ...output, ...errorData(removed.error) },
        );
    };
    const at = now();
    const version = (before?.version ?? 0) + 1;
    const staysFound =
      before !== null && before.path === null && target.path === null && work.failure !== null && filesKept(before);
    const oldPath = before === null || staysFound ? null : filesPathOf(config.prefix, before);
    const withheld = target.state === "withheld" ? target.withheld : null;
    const newKeys: Record<string, string> | null =
      target.state === "live"
        ? work.written
        : target.state === "withheld"
          ? kept
          : target.path === null && !staysFound
            ? {}
            : null;
    const failedAtPath =
      target.state === "error" && target.path !== null && work.renderPath === target.path && work.hashes !== undefined;
    const beforeHashes = before === null ? undefined : hashesOf(before);
    const errorHashes = failedAtPath ? { ...beforeHashes, ...work.hashes } : (beforeHashes ?? null);
    const newHashes: Record<string, string[]> | null =
      target.state === "live"
        ? (work.hashes ?? {})
        : target.state === "withheld"
          ? keptHashes
          : target.path === null
            ? null
            : errorHashes;
    const beforeKeys = before === null ? [] : Object.values(rt.removal.recordedKeys(before));
    const isMove =
      config.movedFilesSeconds > 0 &&
      target.state === "live" &&
      work.failure === null &&
      (before?.state === "live" || before?.state === "error");
    const gone =
      before !== null && oldPath !== null && oldPath !== target.path
        ? rt.removal.leftBehind(oldPath, beforeKeys, { own: false })
        : [];
    const leftPath =
      isMove && before !== null
        ? gone.map((entry) => keptFor(entry, before, at + config.movedFilesSeconds * 1000))
        : gone;
    const currentKeys = new Set(Object.values(work.written));
    const leftFormats =
      before !== null && oldPath !== null && oldPath === target.path && target.state === "live"
        ? rt.removal.leftBehind(
            oldPath,
            beforeKeys.filter((key) => !currentKeys.has(key)),
            { own: true },
          )
        : [];
    const leftWithheld =
      before !== null && oldPath !== null && oldPath === target.path && target.state === "withheld"
        ? mayKeep
          ? rt.removal.leftBehind(oldPath, Object.keys(foreign), { own: false, expected: foreign })
          : rt.removal.leftBehind(oldPath, beforeKeys, { own: true })
        : [];
    const leftPartway =
      work.renderPath !== null && work.renderPath !== target.path
        ? rt.removal.leftBehind(work.renderPath, Object.values(work.written), { own: false })
        : [];
    const carried = (before === null ? null : pendingOf(before)) ?? [];
    const stillDelivered = target.state === "live" || (target.state === "error" && target.path !== null);
    const superseded = (entry: PendingRemoval): boolean =>
      entry.notBefore !== undefined && leftPath.some(({ path }) => path === entry.path);
    const pendingList = [
      ...(stillDelivered ? carried.filter((entry) => !superseded(entry)) : atOnce(carried)),
      ...leftPath,
      ...leftFormats,
      ...leftWithheld,
      ...leftPartway,
    ];
    const pending = pendingList.length === 0 ? null : pendingList;
    const { due, waiting, removeAt } = dueOf(pendingList, at);
    const held = before?.staleToken ?? null;
    const removalToken = due.length > 0 && work.failure === null && held === null ? removalMark() : null;
    const removalWaits =
      removalToken === null
        ? {}
        : { ...UNMARKED, staleToken: removalToken, staleAt: at, staleRetryAt: at + claimTtlMs };
    const keptSource =
      target.state === "error" && target.path !== null && (before?.state === "live" || before?.state === "error")
        ? sourceOf(before)
        : null;
    const sourceUpdatedAt =
      target.state === "live" || target.state === "withheld" ? target.sourceUpdatedAt : keptSource;
    const errorReason = target.state === "error" ? target.reason : null;
    const failedPath = work.failure === null ? null : (work.attempted ?? null);
    const failedAsset = work.failure?.asset ?? null;
    const fields: Partial<Omit<StatusRow, "id">> = {
      state: target.state,
      path: target.path,
      error: target.error,
      errorReason,
      failedPath,
      failedAsset,
      withheld,
      updatedAt: at,
      sourceUpdatedAt,
      sourceRowVersion: version,
      version,
      depSet: set?.setId ?? null,
      depCount: set?.count ?? null,
      ...(target.state === "live" ? { publishedAt: at } : {}),
      ...(newKeys === null ? {} : { writtenKeys: newKeys }),
      writtenHashes: newHashes,
      pendingRemoval: pending,
      removeAt,
      ...removalWaits,
    };
    const moved =
      sharedStore && work.failure === null && pending !== null ? await movedSince(output, target.path) : ok(false);
    if (isErr(moved)) {
      await dropOwnSet();
      return moved;
    }
    const left = moved.value ? ok() : await rt.servedat.leaves(output, before, target.path, note);
    if (isErr(left)) {
      await dropOwnSet();
      return left;
    }
    let won: boolean;
    if (moved.value) won = false;
    else if (before) {
      const swapped = await db.updateMany<StatusRow>(STATUS, { id: before.id, version: before.version }, fields);
      if (isErr(swapped)) {
        await dropOwnSet();
        return err(dbFailure(swapped.error));
      }
      won = swapped.value === 1;
    } else {
      const created = await db.createOne<StatusRow>(STATUS, {
        id: statusIdOf(output.type, output.docId, output.locale),
        type: output.type,
        docId: output.docId,
        locale: output.locale,
        state: target.state,
        path: target.path,
        writtenKeys: newKeys,
        writtenHashes: newHashes,
        error: target.error,
        errorReason,
        failedPath,
        failedAsset,
        withheld,
        publishedAt: target.state === "live" ? at : null,
        updatedAt: at,
        sourceUpdatedAt,
        sourceRowVersion: 1,
        version: 1,
        depSet: set?.setId ?? null,
        depCount: set?.count ?? null,
        staleAt: null,
        staleToken: null,
        staleRetryAt: null,
        staleAttempts: 0,
        staleError: null,
        staleReason: null,
        claimedBy: null,
        claimedAt: null,
        pendingRemoval: pending,
        removeAt,
      });
      if (isErr(created) && created.error.code !== "CONFLICT") {
        await dropOwnSet();
        return err(dbFailure(created.error));
      }
      won = !isErr(created);
    }

    if (won) {
      const ownId = before?.id ?? statusIdOf(output.type, output.docId, output.locale);
      let refused: Settled = null;
      if (due.length > 0) {
        const hashed = [...(before !== null && hashesKnown(before, beforeKeys) ? leftPath : []), ...leftPartway];
        refused = rt.retries.noted(
          target,
          await rt.removal.removePending(
            { id: ownId, state: target.state, path: target.path },
            due,
            newKeys ?? before?.writtenKeys ?? null,
            hashed,
          ),
        );
        if (refused !== null) rt.retries.logRefused(output, refused, 1);
        const recorded = await db.updateMany<StatusRow>(
          STATUS,
          { id: ownId, version },
          { pendingRemoval: refused === null && waiting.length === 0 ? null : [...(refused?.left ?? []), ...waiting] },
        );
        if (isErr(recorded))
          logger.error(
            "delivery/static: could not record what became of the files an output left, the recovery pass removes them again",
            { ...output, ...errorData(recorded.error) },
          );
      }
      if (unknown.length > 0)
        logWarn(
          logger,
          `delivery/static: ${output.type}/${output.docId}${output.locale === "" ? "" : `/${output.locale}`} is redirected and keeps the files stored at ${target.path}, but its status row does not say whether its own render stored them; check that they show this page`,
          { ...output, path: target.path, keys: unknown },
        );
      const previousSet = before?.depSet ?? null;
      if (previousSet !== null && previousSet !== set?.setId)
        logged(
          "could not retire the previous dependency set, the sweep removes it",
          output,
        )(await rt.depsets.setState(previousSet, "retired"));
      if (set !== null)
        logged(
          "could not adopt the new dependency set, the sweep adopts it",
          output,
        )(await rt.depsets.setState(set.setId, "current"));
      if (previousSet !== null && previousSet !== set?.setId)
        logged(
          "could not remove the previous dependency set, the sweep removes it",
          output,
        )(await rt.depsets.deleteSet(previousSet, set?.inheritsPrevious === true));
      const keepsItsMark = work.failure !== null && held !== null && !isRemovalMark(held);
      let overlaps = false;
      if (target.state !== "draft" && !keepsItsMark) {
        const listed = before !== null && before.path === target.path && REMARKABLE.includes(before.state);
        const watched = withheld?.reason ?? (target.state === "live" && !listed ? "redirected" : null);
        const reads = withheld !== null ? [] : set === null ? null : readsOf(work.set);
        const checked = await rt.changes.overlapped(
          flight,
          output,
          reads,
          target.state === "live" ? target.path : null,
          watched,
        );
        if (isErr(checked))
          logger.error("delivery/static: could not read the change log, the output is marked again to be safe", {
            ...output,
            ...errorData(checked.error),
          });
        overlaps = isErr(checked) || checked.value;
      }
      if (overlaps) {
        const remarked = await rt.marking.remark(ownId, output, "whose render overlapped a change");
        if (isErr(remarked)) return remarked;
      } else if (work.failure === null && (held ?? removalToken) !== null) {
        const settled = await db.updateMany<StatusRow>(
          STATUS,
          { id: ownId, staleToken: held ?? removalToken },
          refused === null ? UNMARKED : rt.retries.firstFailure(target, refused.left),
        );
        if (isErr(settled)) return err(dbFailure(settled.error));
        if (refused !== null) state.loop?.wake();
      } else if (work.failure !== null && !keepsItsMark) {
        const failedAt = now();
        const marked = await db.updateMany<StatusRow>(
          STATUS,
          { id: ownId, version, staleToken: held },
          {
            staleAt: failedAt,
            staleToken: randomUUID(),
            staleRetryAt: failedAt + backoffMs(1),
            staleAttempts: 1,
            staleError: work.failure.error,
            staleReason: work.failure.reason,
          },
        );
        if (isErr(marked)) return err(dbFailure(marked.error));
        if (marked.value > 0) state.loop?.wake();
      } else if (work.failure !== null) {
        const renewed = await db.updateMany<StatusRow>(
          STATUS,
          { id: ownId, version, staleToken: held },
          { staleError: work.failure.error, staleReason: work.failure.reason },
        );
        if (isErr(renewed)) return err(dbFailure(renewed.error));
      }
      await rt.datafiles.pageChanged(
        output.type,
        output.docId,
        rt.datafiles.servedAt(before),
        rt.datafiles.servedAt(target),
      );
      if (removeAt !== null) state.loop?.wake();
      const after = await db.findOne<StatusRow>(STATUS, { id: ownId });
      if (isErr(after)) return err(dbFailure(after.error));
      await rt.servedat.settle(output, before, after.value, note);
      return ok({ status: after.value === null ? null : toPublic(after.value), failure: work.failure });
    }

    const after = await readRow(output.type, output.docId, output.locale);
    if (isErr(after)) return after;
    const current = after.value;
    if (current === null && before?.state === "deleted") {
      await dropOwnSet();
      return write(flight, output, null, renderId, target, work, note);
    }
    const stillServed = current !== null && (current.state === "live" || current.state === "error");
    if (
      Object.keys(work.written).length > 0 &&
      work.renderPath !== null &&
      !(stillServed && current.path === work.renderPath)
    ) {
      const settled: Result<unknown, DeliveryError> =
        work.upload === undefined
          ? ok()
          : await rt.removal.settleUpload({ ...work.upload, keys: Object.values(work.written) });
      if (isErr(settled)) {
        note.settled = false;
        logger.error(
          "delivery/static: could not remove the files of a render that lost, the recovery pass removes them",
          { ...output, path: work.renderPath, ...errorData(settled.error) },
        );
        if (work.upload !== undefined)
          await rt.retries.noteLate({ ...work.upload, keys: Object.values(work.written) }, settled.error);
      }
    }
    await dropOwnSet();
    const missed = current?.state === "draft" && target.state !== "draft";
    if (current !== null && (stillServed || current.state === "withheld" || missed)) {
      const remarked = await rt.marking.remark(
        current.id,
        output,
        moved.value
          ? "after another process moved the page while it was rendered"
          : "after a newer write won against its render",
        ALL_OUTPUTS,
      );
      if (isErr(remarked)) return remarked;
    }
    const reread = await readRow(output.type, output.docId, output.locale);
    if (isErr(reread)) return reread;
    return ok({
      status: reread.value === null || reread.value.state === "deleted" ? null : toPublic(reread.value),
      failure: work.failure,
    });
  };

  return { commit };
}
