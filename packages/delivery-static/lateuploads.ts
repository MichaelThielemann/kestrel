import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { eachPage } from "@michaelthielemann/kestrel-contracts/helpers/paging";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { OutputRef } from "./keys.ts";
import type { DeliveryError, PendingRemoval, RenderUpload, StateRow, StatusRow } from "./types.ts";
import { KEPT_HASHES, LOST_RENDER, ROW_PAGE, STATE, UNPUBLISH_TRIES } from "./constants.ts";
import { hashesOf } from "./helpers.ts";
import { dueOf, isStoreFailure, pendingOf } from "./leftfiles.ts";
import type { PathOwners } from "./removal.ts";
import type { Runtime } from "./runtime.ts";

/** Notes what a render is about to store before its first upload, and settles the files of a render that lost: by itself when it ends, by a withdrawal of its page meanwhile, or by a recovery pass. */
export function createLateUploads(rt: Runtime) {
  const { db, logger, now, claimTtlMs } = rt.env;
  const { dbFailure, pagedRows } = rt.base;
  const {
    afterRemoval,
    disown,
    dropClaims,
    holding,
    keptChanging,
    ownersOf,
    recordHashes,
    removeFiles,
    removeStaleKeys,
    underPath,
  } = rt.removal;

  const noteUpload = async (renderId: string, upload: RenderUpload): Promise<Result<void, DeliveryError>> => {
    const created = await db.createOne<StateRow>(STATE, {
      id: `${LOST_RENDER}${renderId}`,
      value: JSON.stringify(upload),
      seq: null,
      updatedAt: now(),
    });
    return isErr(created) && created.error.code !== "CONFLICT" ? err(dbFailure(created.error)) : ok();
  };

  const dropUpload = async (renderId: string): Promise<void> => {
    const dropped = await db.deleteMany(STATE, { id: `${LOST_RENDER}${renderId}` });
    if (isErr(dropped))
      logger.error("delivery/static: could not drop the note of a finished upload, a later recovery pass settles it", {
        id: `${LOST_RENDER}${renderId}`,
        ...errorData(dropped.error),
      });
  };

  const settleUpload = async (
    upload: RenderUpload,
    options: { marksOwn: boolean } = { marksOwn: true },
  ): Promise<Result<{ complete: boolean }, DeliveryError>> => {
    const { path, hashes } = upload;
    const noted = Object.fromEntries(
      upload.keys
        .filter((key) => underPath(key, path) && hashes[key] !== undefined)
        .map((key) => [key, hashes[key] ?? ""]),
    );
    const held = await holding(noted);
    if (isErr(held)) return held;
    const settled = held.value.length === 0 ? ok() : await settleHeld(upload, held.value, options.marksOwn);
    return isErr(settled) ? settled : ok({ complete: held.value.length === Object.keys(noted).length });
  };

  const staysAt = async (path: string): Promise<Result<(key: string, hash?: string) => boolean, DeliveryError>> => {
    const entries: PendingRemoval[] = [];
    const walked = await pagedRows({ removeAt: { ne: null } }, (rows) => {
      for (const row of rows)
        entries.push(...dueOf(pendingOf(row) ?? [], now()).waiting.filter((entry) => entry.path === path));
      return ok();
    });
    if (isErr(walked)) return walked;
    return ok((key, hash) =>
      entries.some(({ keys, expected }) => keys.includes(key) && (hash === undefined || expected?.[key] === hash)),
    );
  };

  const settleHeld = async (
    { path, output, hashes }: RenderUpload,
    held: readonly string[],
    marksOwn: boolean,
  ): Promise<Result<void, DeliveryError>> => {
    const isOwn = (row: StatusRow): boolean =>
      row.type === output.type && row.docId === output.docId && row.locale === output.locale;
    const holdsOwn = (row: StatusRow, key: string): boolean =>
      hashesOf(row)?.[key]?.includes(hashes[key] ?? "") === true;
    const othersIn = ({ serving, keeping }: PathOwners): StatusRow[] =>
      [...serving, ...keeping].filter((row) => !isOwn(row));
    const warn = (others: readonly StatusRow[], what: string): void => {
      if (others.length === 0) return;
      const pages = others.map((row) => `${row.type}/${row.docId}${row.locale === "" ? "" : `/${row.locale}`}`);
      const late = `${output.type}/${output.docId}${output.locale === "" ? "" : `/${output.locale}`}`;
      logWarn(
        logger,
        `delivery/static: a render of ${late} ended after the page had left ${path}, where ${pages.join(", ")} is delivered; ${what}`,
        { path, late, delivered: pages },
      );
    };
    const recordReplaced = async (serving: readonly StatusRow[]): Promise<Result<boolean, DeliveryError>> => {
      for (const row of serving.filter(isOwn)) {
        const older = held.flatMap((key) => {
          const known = hashesOf(row)?.[key];
          const hash = hashes[key];
          return known === undefined || hash === undefined || known.includes(hash)
            ? []
            : [[key, [hash, ...known].slice(0, KEPT_HASHES)] as const];
        });
        if (older.length === 0) continue;
        const recorded = await recordHashes(row, Object.fromEntries(older));
        if (isErr(recorded) || !recorded.value) return recorded;
      }
      return disown(
        serving.filter((row) => !isOwn(row)),
        held,
        (_row, key, stored) => stored === hashes[key],
      );
    };
    let owners = await ownersOf(path);
    for (let tries = 1; !isErr(owners) && owners.value.serving.length > 0; tries++) {
      const { serving } = owners.value;
      if (serving.some((row) => held.every((key) => holdsOwn(row, key)))) return ok();
      const recorded = await recordReplaced(serving);
      if (isErr(recorded)) return recorded;
      if (recorded.value) {
        warn(othersIn(owners.value), "that page is rendered again, because the late render replaced its file");
        return marksOwn || !serving.every(isOwn) ? afterRemoval(path) : ok();
      }
      if (tries === UNPUBLISH_TRIES) return err(keptChanging(path));
      owners = await ownersOf(path);
    }
    if (isErr(owners)) return owners;
    const { keeping } = owners.value;
    const stays = await staysAt(path);
    if (isErr(stays)) return stays;
    const foreign = held.filter((key) => !keeping.some((row) => holdsOwn(row, key)) && !stays.value(key, hashes[key]));
    if (foreign.length === 0) return ok();
    const claims = await dropClaims(keeping, foreign);
    if (isErr(claims)) return claims;
    const removed = await removeFiles(path, foreign);
    if (!isErr(removed))
      warn(
        othersIn(owners.value),
        "that address is redirected and kept its files, which the late render had replaced, so they are removed",
      );
    return removed;
  };

  const parseUpload = (value: string | null): RenderUpload | { path: string; keys: string[] } | null => {
    if (value === null) return null;
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        !isRecord(parsed) ||
        typeof parsed.path !== "string" ||
        !Array.isArray(parsed.keys) ||
        !parsed.keys.every((key) => typeof key === "string")
      )
        return null;
      const { path, keys, hashes, output } = parsed;
      if (
        !isRecord(hashes) ||
        !isRecord(output) ||
        typeof output.type !== "string" ||
        typeof output.docId !== "string" ||
        typeof output.locale !== "string"
      )
        return { path, keys };
      return {
        path,
        keys,
        hashes: Object.fromEntries(
          Object.entries(hashes).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        ),
        output: { type: output.type, docId: output.docId, locale: output.locale },
      };
    } catch {
      return null;
    }
  };

  const settleNote = async (
    note: RenderUpload | { path: string; keys: string[] },
  ): Promise<Result<{ complete: boolean }, DeliveryError>> => {
    if ("output" in note) return settleUpload(note);
    const stays = await staysAt(note.path);
    if (isErr(stays)) return stays;
    const removed = await removeStaleKeys(
      note.path,
      note.keys.filter((key) => !stays.value(key)),
    );
    return isErr(removed) ? removed : ok({ complete: true });
  };

  const settleUploadsOf = async ({
    type,
    docId,
    locale,
  }: Pick<OutputRef, "type" | "docId"> & { locale?: string }): Promise<Result<void, DeliveryError>> => {
    let failed: Result<void, DeliveryError> = ok();
    const walked = await eachPage<StateRow>(db, STATE, { pageSize: ROW_PAGE, from: LOST_RENDER }, async (rows) => {
      for (const row of rows) {
        if (!row.id.startsWith(LOST_RENDER)) return ok("stop");
        const entry = parseUpload(row.value);
        if (entry === null || !("output" in entry)) continue;
        const { output } = entry;
        if (output.type !== type || output.docId !== docId || (locale !== undefined && output.locale !== locale))
          continue;
        const settled = await settleUpload(entry);
        if (!isErr(settled)) continue;
        logger.error(
          "delivery/static: could not remove the files of a render under way while its page was withdrawn, the recovery pass removes them",
          { ...output, path: entry.path, ...errorData(settled.error) },
        );
        await rt.retries.noteLate(entry, settled.error);
        if (!isStoreFailure(settled.error) && !isErr(failed)) failed = settled;
      }
      return ok();
    });
    return isErr(walked) ? err(dbFailure(walked.error)) : failed;
  };

  const resumeLostRenders = async (at: number): Promise<Result<void, DeliveryError>> => {
    const walked = await eachPage<StateRow>(
      db,
      STATE,
      { filter: { updatedAt: { lte: rt.retries.abandonedBefore(at) } }, pageSize: ROW_PAGE, from: LOST_RENDER },
      async (rows) => {
        for (const row of rows) {
          if (!row.id.startsWith(LOST_RENDER)) return ok("stop");
          const entry = parseUpload(row.value);
          const old = row.updatedAt === null || row.updatedAt <= at - claimTtlMs;
          const settled = entry === null ? ok({ complete: true }) : await settleNote(entry);
          if (isErr(settled)) {
            logger.error(
              "delivery/static: could not remove the files of a render that lost, the next recovery pass tries again",
              { path: entry?.path, ...errorData(settled.error) },
            );
            if (entry !== null && "output" in entry) await rt.retries.noteLate(entry, settled.error);
          }
          const looked = entry !== null && "output" in entry ? await rt.servedat.lookAgain(entry.output) : ok();
          if (isErr(looked))
            logger.error(
              "delivery/static: could not look again for the pages that link to a page, the next recovery pass tries again",
              { path: entry?.path, ...errorData(looked.error) },
            );
          if (isErr(settled) || isErr(looked) || (!settled.value.complete && !old)) continue;
          const cleared = await db.deleteMany(STATE, { id: row.id });
          if (isErr(cleared))
            logger.error(
              "delivery/static: could not record that the files of a render that lost are removed, the next recovery pass removes them again",
              { id: row.id, ...errorData(cleared.error) },
            );
        }
        return ok();
      },
    );
    return isErr(walked) ? err(dbFailure(walked.error)) : ok();
  };

  return { noteUpload, dropUpload, settleUpload, settleUploadsOf, resumeLostRenders };
}
