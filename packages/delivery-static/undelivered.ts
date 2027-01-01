import { err, isErr, ok, type KestrelError, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import type { OutputRef } from "./keys.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { DeliveredSet, DeliveryError, StateRow, StatusRow, UndeliveredCount } from "./types.ts";
import { DELIVERED_CONFIG, DELIVERED_SWEEP, STATE, STATUS, UNPUBLISH_TRIES } from "./constants.ts";
import { OPENED, transient } from "./helpers.ts";
import { isStoreFailure, pendingOf } from "./leftfiles.ts";
import { tombstoneOf } from "./retries.ts";
import type { Runtime } from "./runtime.ts";

export function createUndelivered(rt: Runtime) {
  const { db, logger, now, dependencies, locales, deliveredTypes, deliveredLocales, state } = rt.env;
  const { dbFailure, readRow, pagedRows, logged, writeState } = rt.base;

  const isCount = (value: unknown): value is UndeliveredCount =>
    isRecord(value) &&
    typeof value.type === "string" &&
    typeof value.locale === "string" &&
    typeof value.count === "number";
  const isStringList = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((v) => typeof v === "string");

  const readDelivered = async (): Promise<Result<DeliveredSet | null, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: DELIVERED_CONFIG });
    if (isErr(row)) return err(dbFailure(row.error));
    const raw = row.value?.value;
    if (raw === null || raw === undefined) return ok(null);
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        !isStringList(parsed.types) ||
        !isStringList(parsed.locales) ||
        typeof parsed.at !== "number" ||
        !Array.isArray(parsed.outputs)
      )
        return ok(null);
      const struckTypes = isStringList(parsed.struckTypes) ? parsed.struckTypes : [];
      const struckLocales = isStringList(parsed.struckLocales) ? parsed.struckLocales : [];
      return ok({
        types: parsed.types,
        locales: parsed.locales,
        struckTypes,
        struckLocales,
        at: parsed.at,
        outputs: parsed.outputs.filter(isCount),
        ...(typeof parsed.sweep === "number" ? { sweep: parsed.sweep } : {}),
      });
    } catch {
      return ok(null);
    }
  };

  const deliveredOutputsWait = async (): Promise<Result<boolean, DeliveryError>> => {
    if (state.rendersInFlight > 0) return ok(true);
    const delivered = { type: { in: deliveredTypes }, locale: { in: deliveredLocales } };
    for (const filter of [
      { ...delivered, staleToken: { ne: null }, staleAttempts: { lt: dependencies.maxAttempts } },
      { ...delivered, claimedBy: { ne: null } },
    ]) {
      const busy = await db.count(STATUS, filter);
      if (isErr(busy)) return err(dbFailure(busy.error));
      if (busy.value > 0) return ok(true);
    }
    return rt.orphans.publishedWithoutRow({ ne: "deleted" }, OPENED);
  };

  const sameList = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && a.every((v, i) => v === b[i]);
  const struckSince = (recorded: readonly string[], struck: readonly string[], current: readonly string[]): string[] =>
    [...new Set([...struck, ...recorded])].filter((v) => !current.includes(v)).sort();
  const countKey = (count: Pick<UndeliveredCount, "type" | "locale">): string => `${count.type}\u0000${count.locale}`;
  const addCounts = (into: Map<string, UndeliveredCount>, counts: readonly UndeliveredCount[]): void => {
    for (const count of counts) {
      const key = countKey(count);
      into.set(key, { ...count, count: (into.get(key)?.count ?? 0) + count.count });
    }
  };
  const sortedCounts = (counts: Map<string, UndeliveredCount>): UndeliveredCount[] =>
    [...counts.values()].sort((a, b) =>
      a.type === b.type ? (a.locale < b.locale ? -1 : 1) : a.type < b.type ? -1 : 1,
    );

  const isOutside = (row: Pick<StatusRow, "type" | "locale">): boolean =>
    !deliveredTypes.includes(row.type) || !deliveredLocales.includes(row.locale);

  const countOutside = async (): Promise<Result<number, DeliveryError>> => {
    const live = { state: { ne: "deleted" } };
    const inside = await db.count(STATUS, { ...live, type: { in: deliveredTypes }, locale: { in: deliveredLocales } });
    if (isErr(inside)) return err(dbFailure(inside.error));
    const all = await db.count(STATUS, live);
    if (isErr(all)) return err(dbFailure(all.error));
    return ok(Math.max(0, all.value - inside.value));
  };

  const retireUndelivered = async (): Promise<Result<UndeliveredCount[], DeliveryError>> => {
    const types = [...deliveredTypes].sort();
    const localeList = [...deliveredLocales].sort();
    const stored = await readDelivered();
    if (isErr(stored)) return stored;
    const previous: DeliveredSet = stored.value ?? {
      types,
      locales: localeList,
      struckTypes: [],
      struckLocales: [],
      at: now(),
      outputs: [],
    };
    const sweeping = previous.sweep !== DELIVERED_SWEEP;
    const same = sameList(previous.types, types) && sameList(previous.locales, localeList);
    let struckTypes = struckSince(previous.types, previous.struckTypes, types);
    let struckLocales = struckSince(previous.locales, previous.struckLocales, localeList);
    const filters: Filter[] = [];
    if (struckTypes.length > 0) filters.push({ state: { ne: "deleted" }, type: { in: struckTypes } });
    if (struckLocales.length > 0) filters.push({ state: { ne: "deleted" }, locale: { in: struckLocales } });
    const walkOutside = async (
      visit: (rows: StatusRow[]) => Promise<Result<void, DeliveryError>>,
    ): Promise<Result<void, DeliveryError>> => {
      if (sweeping) return pagedRows({ state: { ne: "deleted" } }, (rows) => visit(rows.filter(isOutside)));
      for (const filter of filters) {
        const walked = await pagedRows(filter, visit);
        if (isErr(walked)) return walked;
      }
      return ok();
    };
    let pending = 0;
    if (sweeping) {
      const counted = await countOutside();
      if (isErr(counted)) return counted;
      pending = counted.value;
    } else {
      for (const filter of filters) {
        const counted = await db.count(STATUS, filter);
        if (isErr(counted)) return err(dbFailure(counted.error));
        pending += counted.value;
      }
    }
    if (pending === 0 && same && !sweeping) return ok([]);
    const waiting = pending === 0 ? ok(false) : await deliveredOutputsWait();
    if (isErr(waiting)) return waiting;
    if (waiting.value) {
      if (!state.undeliveredWaitLogged)
        logger.info(
          "delivery/static: unpublishing the outputs of types and locales that are no longer delivered waits while delivered outputs are marked, rendering or not rendered yet; delivery.markAll or delivery.checkBuild renders the missing ones",
        );
      state.undeliveredWaitLogged = true;
      return ok([]);
    }
    const retired = new Map<string, UndeliveredCount>();
    const strayTypes = new Set<string>();
    const strayLocales = new Set<string>();
    const walked =
      pending === 0 && !sweeping
        ? ok()
        : await walkOutside(async (rows) => {
            for (const row of rows) {
              if (sweeping) {
                if (!deliveredTypes.includes(row.type)) strayTypes.add(row.type);
                if (!deliveredLocales.includes(row.locale)) strayLocales.add(row.locale);
              }
              const output: OutputRef = { type: row.type, docId: row.docId, locale: row.locale };
              const swapped = await db.updateMany<StatusRow>(
                STATUS,
                { id: row.id, version: row.version },
                rt.retries.withdrawn(row),
              );
              if (isErr(swapped) || swapped.value === 0) {
                if (isErr(swapped))
                  logger.error(
                    "delivery/static: could not unpublish an output that is no longer delivered, the next recovery pass tries again",
                    { ...output, ...errorData(swapped.error) },
                  );
                continue;
              }
              if (row.depSet !== null)
                logged(
                  "could not remove the dependency set of an output that is no longer delivered, the sweep removes it",
                  output,
                )(await rt.depsets.retireSet(row.depSet, false));
              if (Object.keys(rt.removal.recordedKeys(row)).length > 0)
                addCounts(retired, [{ type: row.type, locale: row.locale, count: 1 }]);
            }
            return ok();
          });
    if (isErr(walked)) return walked;
    struckTypes = [...new Set([...struckTypes, ...strayTypes])].sort();
    struckLocales = [...new Set([...struckLocales, ...strayLocales])].sort();
    const thisPass = sortedCounts(retired);
    for (const { type, locale, count } of thisPass)
      logWarn(
        logger,
        `delivery/static: ${count} output(s) of ${type}${locale === "" ? "" : ` in locale ${locale}`} are no longer delivered, so they are unpublished and their files are removed`,
        { type, locale, count },
      );
    const total = new Map<string, UndeliveredCount>();
    if (same) addCounts(total, previous.outputs);
    addCounts(total, thisPass);
    const at = thisPass.length === 0 && same ? previous.at : now();
    const recorded = await writeState(
      DELIVERED_CONFIG,
      JSON.stringify({
        types,
        locales: localeList,
        struckTypes,
        struckLocales,
        at,
        outputs: sortedCounts(total),
        sweep: DELIVERED_SWEEP,
      } satisfies DeliveredSet),
    );
    if (isErr(recorded)) return recorded;
    return ok(thisPass);
  };

  const withdraw = async (
    row: StatusRow,
  ): Promise<Result<{ before: StatusRow | null; row: StatusRow } | null, DeliveryError>> => {
    let current: StatusRow | null = row;
    for (let tries = 0; current !== null && current.state !== "deleted"; tries++) {
      if (tries >= UNPUBLISH_TRIES)
        return err(
          transient(
            `delivery/static: ${row.type}/${row.docId}/${row.locale} kept changing while it was being unpublished – try again`,
          ),
        );
      const tombstone = rt.retries.withdrawn(current);
      const swapped: Result<number, KestrelError> = await db.updateMany<StatusRow>(
        STATUS,
        { id: current.id, version: current.version },
        tombstone,
      );
      if (isErr(swapped)) return err(dbFailure(swapped.error));
      if (swapped.value === 1) return ok({ before: current, row: { ...current, ...tombstone } });
      const reread: Result<StatusRow | null, KestrelError> = await db.findOne<StatusRow>(STATUS, { id: current.id });
      if (isErr(reread)) return err(dbFailure(reread.error));
      current = reread.value;
    }
    return ok(current === null ? null : { before: null, row: current });
  };

  const unpublishOutputs = async (type: string, id: string): Promise<Result<number, DeliveryError>> => {
    const rows = await db.findMany<StatusRow>(STATUS, { type, docId: id }, { sort: { locale: "asc" } });
    if (isErr(rows)) return err(dbFailure(rows.error));
    const pending = [...rows.value.items];
    const present = new Set(pending.map((r) => r.locale));
    for (const locale of locales.length > 0 ? locales : [""]) {
      if (present.has(locale)) continue;
      const blocked = await db.createOne<StatusRow>(STATUS, tombstoneOf({ type, docId: id, locale }, now()));
      if (!isErr(blocked)) continue;
      if (blocked.error.code !== "CONFLICT") return err(dbFailure(blocked.error));
      const raced = await readRow(type, id, locale);
      if (isErr(raced)) return raced;
      if (raced.value) pending.push(raced.value);
    }
    const gone: Array<{ before: StatusRow | null; row: StatusRow }> = [];
    let failed: DeliveryError | null = null;
    for (const row of pending) {
      const swapped = await withdraw(row);
      if (isErr(swapped)) failed ??= swapped.error;
      else if (swapped.value !== null) gone.push(swapped.value);
    }
    for (const { before, row } of gone) {
      if (row.path !== null || pendingOf(row) !== null) {
        const settled = await rt.retries.retry(row);
        if (isErr(settled)) return settled;
        if (settled.value !== null && !isStoreFailure(settled.value.error)) failed ??= settled.value.error;
      }
      if (before === null) continue;
      await rt.datafiles.pageChanged(type, id, rt.datafiles.servedAt(before), null);
      if (before.depSet !== null)
        logged("could not remove the dependency set of an unpublished output, the sweep removes it", {
          type,
          docId: id,
          locale: row.locale,
        })(await rt.depsets.retireSet(before.depSet, false));
    }
    const uploads = await rt.lateuploads.settleUploadsOf({ type, docId: id });
    if (isErr(uploads)) failed ??= uploads.error;
    return failed === null ? ok(gone.filter(({ before }) => before !== null).length) : err(failed);
  };

  return {
    isCount,
    isStringList,
    isOutside,
    readDelivered,
    deliveredOutputsWait,
    sameList,
    struckSince,
    countKey,
    addCounts,
    sortedCounts,
    retireUndelivered,
    unpublishOutputs,
  };
}
