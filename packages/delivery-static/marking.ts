import { randomUUID } from "node:crypto";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { statusIdOf, type OutputRef } from "./keys.ts";
import type { DeliveryError, RowState, StatusRow } from "./types.ts";
import { MARKABLE, REMARKABLE, MARK_CHUNK, OUTPUT_STALE, STATUS } from "./constants.ts";
import { chunks, errorText, transient } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createMarking(rt: Runtime) {
  const { db, logger, events, now, dependencies, deliveredTypes, deliveredLocales, state } = rt.env;
  const { dbFailure, pagedRows } = rt.base;

  const dispatch = async (rows: readonly StatusRow[]): Promise<Result<void, DeliveryError>> => {
    if (rows.length === 0) return ok();
    if (dependencies.render === "background") {
      state.loop?.wake();
      return ok();
    }
    for (const row of rows) {
      try {
        await events?.emit(OUTPUT_STALE, { type: row.type, docId: row.docId, locale: row.locale, coalesceKey: statusIdOf(row.type, row.docId, row.locale) });
      } catch (error) {
        return err(transient(`delivery/static: could not queue the re-render of ${row.type}/${row.docId}/${row.locale} (${errorText(error)})`));
      }
    }
    return ok();
  };

  const dispatchToken = async (token: string): Promise<Result<number, DeliveryError>> => {
    let count = 0;
    const walked = await pagedRows({ staleToken: token }, async (rows) => {
      count += rows.length;
      return dispatch(rows);
    });
    if (isErr(walked)) return walked;
    return ok(count);
  };

  const writeMarks = async (ids: readonly string[], states: RowState[]): Promise<Result<string, DeliveryError>> => {
    const token = randomUUID();
    const at = now();
    for (const chunk of chunks([...new Set(ids)], MARK_CHUNK)) {
      const marked = await db.updateMany<StatusRow>(STATUS, { id: { in: chunk }, state: { in: states }, type: { in: deliveredTypes }, locale: { in: deliveredLocales } }, { staleAt: at, staleToken: token, staleRetryAt: at, staleAttempts: 0, staleError: null, staleReason: null });
      if (isErr(marked)) return err(dbFailure(marked.error));
    }
    return ok(token);
  };

  const markRows = async (ids: readonly string[], states: RowState[]): Promise<Result<number, DeliveryError>> => {
    if (ids.length === 0) return ok(0);
    const token = await writeMarks(ids, states);
    if (isErr(token)) return token;
    return dispatchToken(token.value);
  };

  const remark = async (rowId: string, output: OutputRef, why: string, states: RowState[] = REMARKABLE): Promise<Result<void, DeliveryError>> => {
    const token = await writeMarks([rowId], states);
    if (isErr(token)) {
      logger.error(`delivery/static: could not mark an output ${why}`, { ...output, ...errorData(token.error) });
      return err(transient(`delivery/static: could not mark ${output.type}/${output.docId}/${output.locale} ${why} – try again (${token.error.message})`, token.error));
    }
    const dispatched = await dispatchToken(token.value);
    if (isErr(dispatched)) logger.error(`delivery/static: marked an output ${why} but could not raise its job; it stays marked and the recovery pass raises it`, { ...output, ...errorData(dispatched.error) });
    return ok();
  };

  const markOwners = async (path: string): Promise<Result<void, DeliveryError>> => {
    const owners = await db.findMany<StatusRow>(STATUS, { path, state: { in: MARKABLE } }, { limit: 10 });
    if (isErr(owners)) return err(dbFailure(owners.error));
    if (owners.value.items.length === 0) return ok();
    const marked = await markRows(owners.value.items.map((row) => row.id), MARKABLE);
    if (isErr(marked)) return marked;
    return ok();
  };

  return { dispatch, dispatchToken, writeMarks, markRows, remark, markOwners };
}
