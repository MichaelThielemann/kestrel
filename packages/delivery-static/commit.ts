import { randomUUID } from "node:crypto";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { statusIdOf, type OutputRef } from "./keys.ts";
import type { DeliveryError, Flight, RenderOutcome, StatusRow, Target, Work } from "./types.ts";
import { DEPENDENCY_SETS, REMARKABLE, STATUS } from "./constants.ts";
import { hashesKnown, hashesOf, readsOf, sourceOf } from "./helpers.ts";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { Runtime } from "./runtime.ts";

export function createCommit(rt: Runtime) {
  const { config, db, logger, now, state } = rt.env;
  const { dbFailure, backoffMs, toPublic, readRow, logged } = rt.base;

  const commit = async (flight: Flight, output: OutputRef, before: StatusRow | null, renderId: string, target: Target, work: Work): Promise<Result<RenderOutcome, DeliveryError>> => {
    const uploads = { settled: true };
    const outcome = await write(flight, output, before, renderId, target, work, uploads);
    if (work.upload !== undefined && uploads.settled && !isErr(outcome)) await rt.removal.dropUpload(renderId);
    return outcome;
  };

  const write = async (flight: Flight, output: OutputRef, before: StatusRow | null, renderId: string, target: Target, work: Work, uploads: { settled: boolean }): Promise<Result<RenderOutcome, DeliveryError>> => {
    const mayKeep = target.state === "withheld" && target.withheld.reason === "redirected" && config.redirectedFiles === "keep" && before !== null && before.path === target.path;
    const own = mayKeep ? await rt.removal.ownFiles(before) : ok({ kept: {}, hashes: {}, foreign: {}, unknown: [] });
    if (isErr(own)) return own;
    const { kept, hashes: keptHashes, foreign, unknown } = own.value;
    const set = await rt.depsets.recordSet(output, before, renderId, work.set);
    const dropOwnSet = async (): Promise<void> => {
      if (set === null) return;
      const rowsGone = await rt.depsets.deleteDependencyRows(set.created);
      if (isErr(rowsGone)) {
        logger.error("delivery/static: could not remove the dependencies of a render that lost, the sweep removes them", { ...output, error: rowsGone.error.message });
        return;
      }
      const removed = await db.deleteMany(DEPENDENCY_SETS, { id: set.setId });
      if (isErr(removed)) logger.error("delivery/static: could not remove the dependency set of a render that lost, the sweep removes it", { ...output, error: removed.error.message });
    };
    const at = now();
    const version = (before?.version ?? 0) + 1;
    const oldPath = before === null ? null : before.path;
    const withheld = target.state === "withheld" ? target.withheld : null;
    const newKeys: Record<string, string> | null = target.state === "live" ? work.written : target.state === "withheld" ? kept : target.path === null ? {} : null;
    const failedAtPath = target.state === "error" && target.path !== null && work.renderPath === target.path && work.hashes !== undefined;
    const beforeHashes = before === null ? undefined : hashesOf(before);
    const errorHashes = failedAtPath ? { ...beforeHashes, ...work.hashes } : (beforeHashes ?? null);
    const newHashes: Record<string, string[]> | null = target.state === "live" ? (work.hashes ?? {}) : target.state === "withheld" ? keptHashes : target.path === null ? null : errorHashes;
    const beforeKeys = before === null ? [] : Object.values(rt.removal.recordedKeys(before));
    const leftPath = before !== null && oldPath !== null && oldPath !== target.path ? rt.removal.leftBehind(oldPath, beforeKeys, { own: false }) : [];
    const currentKeys = new Set(Object.values(work.written));
    const leftFormats = before !== null && oldPath !== null && oldPath === target.path && target.state === "live" ? rt.removal.leftBehind(oldPath, beforeKeys.filter((key) => !currentKeys.has(key)), { own: true }) : [];
    const leftWithheld = before !== null && oldPath !== null && oldPath === target.path && target.state === "withheld" ? (mayKeep ? rt.removal.leftBehind(oldPath, Object.keys(foreign), { own: false, expected: foreign }) : rt.removal.leftBehind(oldPath, beforeKeys, { own: true })) : [];
    const leftPartway = work.renderPath !== null && work.renderPath !== target.path ? rt.removal.leftBehind(work.renderPath, Object.values(work.written), { own: false }) : [];
    const carried = before === null ? null : rt.removal.pendingOf(before);
    const pendingList = [...(carried ?? []), ...leftPath, ...leftFormats, ...leftWithheld, ...leftPartway];
    const pending = pendingList.length === 0 ? null : pendingList;
    const keptSource = target.state === "error" && target.path !== null && (before?.state === "live" || before?.state === "error") ? sourceOf(before) : null;
    const sourceUpdatedAt = target.state === "live" || target.state === "withheld" ? target.sourceUpdatedAt : keptSource;
    const fields: Partial<Omit<StatusRow, "id">> = {
      state: target.state,
      path: target.path,
      error: target.error,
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
    };
    let won: boolean;
    if (before) {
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
        claimedBy: null,
        claimedAt: null,
        pendingRemoval: pending,
      });
      if (isErr(created) && created.error.code !== "CONFLICT") {
        await dropOwnSet();
        return err(dbFailure(created.error));
      }
      won = !isErr(created);
    }

    if (won) {
      const ownId = before?.id ?? statusIdOf(output.type, output.docId, output.locale);
      if (pending !== null) {
        const hashed = [...(before !== null && hashesKnown(before, beforeKeys) ? leftPath : []), ...leftPartway];
        const failed = await rt.removal.removePending(ownId, target.path, pending, newKeys ?? before?.writtenKeys ?? null, hashed);
        for (const { entry, error } of failed) {
          const what = entry.own ? "files a re-render no longer writes" : leftPartway.includes(entry) ? "the files of a render that failed partway" : "the files of a path this output left";
          logger.error(`delivery/static: could not remove ${what}, the recovery pass removes them`, { ...output, path: entry.path, ...errorData(error) });
        }
        if (failed.length === 0) {
          const cleared = await db.updateMany<StatusRow>(STATUS, { id: ownId, version }, { pendingRemoval: null });
          if (isErr(cleared)) logger.error("delivery/static: could not record that the files an output left are removed, the recovery pass removes them again", { ...output, error: cleared.error.message });
        }
      }
      if (unknown.length > 0) logWarn(logger, `delivery/static: ${output.type}/${output.docId}${output.locale === "" ? "" : `/${output.locale}`} is redirected and keeps the files stored at ${target.path}, but its status row does not say whether its own render stored them; check that they show this page`, { ...output, path: target.path, keys: unknown });
      const previousSet = before?.depSet ?? null;
      if (previousSet !== null && previousSet !== set?.setId) logged("could not retire the previous dependency set, the sweep removes it", output)(await rt.depsets.setState(previousSet, "retired"));
      if (set !== null) logged("could not adopt the new dependency set, the sweep adopts it", output)(await rt.depsets.setState(set.setId, "current"));
      if (previousSet !== null && previousSet !== set?.setId) logged("could not remove the previous dependency set, the sweep removes it", output)(await rt.depsets.deleteSet(previousSet, set?.inheritsPrevious === true));
      const keepsItsMark = work.failure !== null && typeof before?.staleToken === "string";
      let overlaps = false;
      if (target.state !== "draft" && !keepsItsMark) {
        const listed = before !== null && before.path === target.path && REMARKABLE.includes(before.state);
        const watched = withheld?.reason ?? (target.state === "live" && !listed ? "redirected" : null);
        const reads = withheld !== null ? [] : set === null ? null : readsOf(work.set);
        const checked = await rt.changes.overlapped(flight, output, reads, target.state === "live" ? target.path : null, watched);
        if (isErr(checked)) logger.error("delivery/static: could not read the change log, the output is marked again to be safe", { ...output, error: checked.error.message });
        overlaps = isErr(checked) || checked.value;
      }
      if (overlaps) {
        const remarked = await rt.marking.remark(ownId, output, "whose render overlapped a change");
        if (isErr(remarked)) return remarked;
      } else if (work.failure === null && before?.staleToken) {
        const cleared = await db.updateMany<StatusRow>(STATUS, { id: ownId, staleToken: before.staleToken }, { staleToken: null, staleAt: null, staleRetryAt: null, staleAttempts: 0, staleError: null });
        if (isErr(cleared)) return err(dbFailure(cleared.error));
      } else if (work.failure !== null && !keepsItsMark) {
        const failedAt = now();
        const marked = await db.updateMany<StatusRow>(STATUS, { id: ownId, version, staleToken: null }, { staleAt: failedAt, staleToken: randomUUID(), staleRetryAt: failedAt + backoffMs(1), staleAttempts: 1, staleError: work.failure });
        if (isErr(marked)) return err(dbFailure(marked.error));
        if (marked.value > 0) state.loop?.wake();
      }
      await rt.datafiles.pageChanged(output.type, output.docId, rt.datafiles.servedAt(before), rt.datafiles.servedAt(target));
      const after = await db.findOne<StatusRow>(STATUS, { id: ownId });
      if (isErr(after)) return err(dbFailure(after.error));
      return ok({ status: after.value === null ? null : toPublic(after.value), failure: work.failure });
    }

    const after = await readRow(output.type, output.docId, output.locale);
    if (isErr(after)) return after;
    const current = after.value;
    if (current === null && before?.state === "deleted") {
      await dropOwnSet();
      return write(flight, output, null, renderId, target, work, uploads);
    }
    const stillServed = current !== null && (current.state === "live" || current.state === "error");
    if (Object.keys(work.written).length > 0 && work.renderPath !== null && !(stillServed && current.path === work.renderPath)) {
      const settled: Result<unknown, DeliveryError> = work.upload === undefined ? ok() : await rt.removal.settleUpload({ ...work.upload, keys: Object.values(work.written) });
      if (isErr(settled)) {
        uploads.settled = false;
        logger.error("delivery/static: could not remove the files of a render that lost, the recovery pass removes them", { ...output, path: work.renderPath, ...errorData(settled.error) });
      }
    }
    await dropOwnSet();
    if (stillServed || current?.state === "withheld") {
      const remarked = await rt.marking.remark(current.id, output, "after a newer write won against its render");
      if (isErr(remarked)) return remarked;
    }
    const reread = await readRow(output.type, output.docId, output.locale);
    if (isErr(reread)) return reread;
    return ok({ status: reread.value === null || reread.value.state === "deleted" ? null : toPublic(reread.value), failure: work.failure });
  };

  return { commit };
}
