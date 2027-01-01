import type { DeliveredPath } from "@michaelthielemann/kestrel-contracts/deliveredPaths";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { MARK_CHUNK, MARKABLE, ROW_PAGE, STATUS } from "./constants.ts";
import { chunks, filesKept, hashesOf } from "./helpers.ts";
import { statusIdOf, type OutputRef } from "./keys.ts";
import { adoption, filesPathOf } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";
import type { Delivery, DeliveryError, RenderNote, StatusRow } from "./types.ts";

type Served = Pick<StatusRow, "state" | "path" | "writtenKeys">;

/**
 * At which address the files of each output lie, and what follows when that changes: `leaves` runs before a render or a
 * removal is stored, `settle` takes the row before and after it, and `lookAgain` marks the outputs a `settle` that never
 * ran or failed has not marked. `isAwaited` tells whether an output that shows the address `linked` of a document, or none,
 * waits until the document answers at `current`.
 */
export function createServedAt(rt: Runtime) {
  const { config, db, logger, deliveredTypes, deliveredLocales } = rt.env;
  const { dbFailure, maskEarlierError, pagedRows, readRow, logged } = rt.base;

  const addressOf = (row: Served | null): string | null => {
    if (row === null) return null;
    if (MARKABLE.includes(row.state)) return filesPathOf(config.prefix, row);
    return row.state === "withheld" && filesKept(row) ? row.path : null;
  };

  const answersAt = (row: StatusRow | null): string | null => (row?.state === "withheld" ? row.path : addressOf(row));

  const isDelivered = ({ type, locale }: OutputRef): boolean =>
    deliveredTypes.includes(type) && deliveredLocales.includes(locale);

  const isAwaited = async (
    output: OutputRef,
    linked: string | null,
    current: string,
  ): Promise<Result<boolean, DeliveryError>> => {
    if (!isDelivered(output)) return ok(false);
    const row = await readRow(output.type, output.docId, output.locale);
    if (isErr(row)) return row;
    return ok(linked === null ? answersAt(row.value) !== current : addressOf(row.value) === linked);
  };

  const deliveredPaths: Delivery["deliveredPaths"] = async (documents) => {
    const wanted = documents.filter(isDelivered);
    const found = new Map<string, string | null>();
    for (const type of new Set(wanted.map((document) => document.type))) {
      const ids = [...new Set(wanted.filter((document) => document.type === type).map(({ docId }) => docId))];
      for (const chunk of chunks(ids, MARK_CHUNK)) {
        const walked = await pagedRows({ type, docId: { in: chunk } }, (rows) => {
          for (const row of rows) found.set(statusIdOf(row.type, row.docId, row.locale), addressOf(row));
          return ok();
        });
        if (isErr(walked)) return walked;
      }
    }
    return ok(
      documents.map((document): DeliveredPath =>
        isDelivered(document)
          ? { delivered: true, path: found.get(statusIdOf(document.type, document.docId, document.locale)) ?? null }
          : { delivered: false },
      ),
    );
  };

  const othersAt = async (path: string, id: string): Promise<Result<StatusRow[], DeliveryError>> => {
    const rows = await db.findMany<StatusRow>(
      STATUS,
      { path, state: { in: MARKABLE }, id: { ne: id } },
      { limit: ROW_PAGE },
    );
    return isErr(rows) ? err(dbFailure(rows.error)) : ok(rows.value.items);
  };

  const isReplaced = async (
    row: StatusRow,
    stored: Record<string, string[]>,
  ): Promise<Result<boolean, DeliveryError>> => {
    if (row.path === null || !MARKABLE.includes(row.state)) return ok(false);
    const disowned = Object.entries(hashesOf(row) ?? {}).filter(([, known]) => known.length === 0);
    for (const [key] of disowned) {
      const holds = await rt.removal.storedHash(key);
      if (isErr(holds)) return holds;
      if (holds.value !== null && stored[key]?.includes(holds.value) !== true) return ok(true);
    }
    const others = await othersAt(row.path, row.id);
    if (isErr(others)) return others;
    if (others.value.length === 0) return ok(false);
    const own = await rt.removal.ownFiles(row);
    if (isErr(own)) return own;
    return ok(!filesKept({ writtenKeys: own.value.kept }) && Object.keys(own.value.foreign).length > 0);
  };

  const takeOver = async (path: string, id: string): Promise<void> => {
    const others = await othersAt(path, id);
    const failed = (cause: DeliveryError): void =>
      logger.error(
        "delivery/static: could not record that another page has replaced the files of a page whose render failed, so its status still names their address until its next render",
        { path, by: id, ...errorData(cause) },
      );
    if (isErr(others)) return failed(others.error);
    for (const row of others.value.filter(({ state }) => state === "error")) {
      const linking = await rt.dependents.markLinking(row);
      if (isErr(linking)) return failed(linking.error);
      const masked = await maskEarlierError(row);
      if (isErr(masked)) return failed(masked.error);
      const version = (row.version ?? 0) + 1;
      const taken = await db.updateMany<StatusRow>(
        STATUS,
        { id: row.id, version: row.version, state: "error" },
        { ...adoption(row), path: null, writtenKeys: {}, writtenHashes: null, version, sourceRowVersion: version },
      );
      if (isErr(taken)) return failed(dbFailure(taken.error));
      if (taken.value === 1) await rt.datafiles.pageChanged(row.type, row.docId, path, null);
    }
  };

  const leaves = async (
    output: OutputRef,
    before: StatusRow | null,
    path: string | null,
    note: RenderNote,
  ): Promise<Result<void, DeliveryError>> => {
    if (answersAt(before) === path) return ok();
    if (path !== null && !note.stored) {
      const noted = await rt.lateuploads.noteUpload(note.id, { path, keys: [], hashes: {}, output });
      if (isErr(noted)) return noted;
      note.stored = true;
    }
    return rt.dependents.markLinking(output);
  };

  const lookAgain = async (output: OutputRef): Promise<Result<void, DeliveryError>> => {
    const row = await readRow(output.type, output.docId, output.locale);
    if (isErr(row)) return row;
    const answers = answersAt(row.value);
    return answers === null ? ok() : rt.dependents.markLinking(output, answers);
  };

  const settle = async (
    output: OutputRef,
    before: StatusRow | null,
    after: StatusRow | null,
    note: RenderNote,
  ): Promise<void> => {
    const answers = answersAt(after);
    if (answers !== null && answers !== answersAt(before)) {
      const looked = await rt.dependents.markLinking(output, answers);
      note.settled &&= !isErr(looked);
      logged(
        "could not look again for the pages that link to a page at its new address, so one that was rendered at the same time may lead elsewhere until a recovery pass looks again",
        { ...output, path: answers },
      )(looked);
    }
    const now = addressOf(after);
    if (after === null || now === addressOf(before)) return;
    if (now !== null && after.state === "live") await takeOver(now, after.id);
    logged(
      "could not announce that a page is served at another address, so a redirect to it waits for the next recovery pass",
      { ...output, path: now },
    )(await rt.scheduler.announcePaths());
  };

  return { deliveredPaths, isAwaited, isReplaced, leaves, settle, lookAgain };
}
