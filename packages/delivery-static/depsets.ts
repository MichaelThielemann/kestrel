import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { errorData, logWarn } from "@michaelthielemann/kestrel/logger";
import { normalizeReads, type DependencySpec } from "./dependencies.ts";
import { dependencyRowId, setIdOf, statusIdOf, type OutputRef } from "./keys.ts";
import type { DeliveryError, DependencyRow, DependencySet, SetPlan, SetState, StatusRow } from "./types.ts";
import { DEPENDENCIES, DEPENDENCY_SETS, MARK_CHUNK, ROW_PAGE, STATUS } from "./constants.ts";
import { chunks } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createDepsets(rt: Runtime) {
  const { db, logger, now, dependencies, warnedUnread } = rt.env;
  const { dbFailure, logged } = rt.base;

  const deleteDependencyRows = async (ids: readonly string[]): Promise<Result<void, DeliveryError>> => {
    for (const chunk of chunks(ids, MARK_CHUNK)) {
      const deleted = await db.deleteMany(DEPENDENCIES, { id: { in: chunk } });
      if (isErr(deleted)) return err(dbFailure(deleted.error));
    }
    return ok();
  };

  const deleteSet = async (setId: string, keepRows: boolean): Promise<Result<void, DeliveryError>> => {
    if (!keepRows) {
      const set = await db.findOne<DependencySet>(DEPENDENCY_SETS, { id: setId });
      if (isErr(set)) return err(dbFailure(set.error));
      if (set.value) {
        const rows = await deleteDependencyRows(set.value.keys);
        if (isErr(rows)) return rows;
      }
    }
    const deleted = await db.deleteMany(DEPENDENCY_SETS, { id: setId });
    if (isErr(deleted)) return err(dbFailure(deleted.error));
    return ok();
  };

  const setState = async (setId: string, state: SetState): Promise<Result<void, DeliveryError>> => {
    const updated = await db.updateMany<DependencySet>(DEPENDENCY_SETS, { id: setId }, { state });
    if (isErr(updated)) return err(dbFailure(updated.error));
    return ok();
  };

  const retireSet = async (setId: string, keepRows: boolean): Promise<Result<void, DeliveryError>> => {
    const retired = await setState(setId, "retired");
    if (isErr(retired)) return retired;
    return deleteSet(setId, keepRows);
  };

  const writeSet = async (
    output: OutputRef,
    outputId: string,
    renderId: string,
    specs: DependencySpec[],
    inherited: string[],
    replaces: string | null,
  ): Promise<{ setId: string; created: string[]; count: number } | null> => {
    const rows: DependencyRow[] = specs.map((spec, n) => ({
      id: dependencyRowId(spec, output, renderId, n),
      type: output.type,
      docId: output.docId,
      locale: output.locale,
      output: outputId,
      ...spec,
    }));
    const created = rows.map((row) => row.id);
    const setId = setIdOf(output.type, output.docId, output.locale, renderId);
    const keys = [...inherited, ...created];
    const set = await db.createOne<DependencySet>(DEPENDENCY_SETS, {
      id: setId,
      output: outputId,
      keys,
      createdAt: now(),
      state: "pending",
      replaces,
    });
    if (isErr(set)) {
      logger.error(
        "delivery/static: could not record the dependencies of a render, the output is marked by every change until its next render",
        { ...output, ...errorData(set.error) },
      );
      return null;
    }
    if (rows.length > 0) {
      const written = await db.createMany<DependencyRow>(DEPENDENCIES, rows);
      if (isErr(written)) {
        logger.error(
          "delivery/static: could not record the dependencies of a render, the output is marked by every change until its next render",
          { ...output, ...errorData(written.error) },
        );
        const rowsGone = await deleteDependencyRows(created);
        if (isErr(rowsGone))
          logger.error("delivery/static: could not remove a partly written dependency set, the sweep removes it", {
            ...output,
            ...errorData(rowsGone.error),
          });
        else
          logged(
            "could not remove a partly written dependency set, the sweep removes it",
            output,
          )(await deleteSet(setId, true));
        return null;
      }
    }
    return { setId, created, count: keys.length };
  };

  const recordSet = async (
    output: OutputRef,
    before: StatusRow | null,
    renderId: string,
    plan: SetPlan,
  ): Promise<{ setId: string; created: string[]; count: number; inheritsPrevious: boolean } | null> => {
    const outputId = before?.id ?? statusIdOf(output.type, output.docId, output.locale);
    switch (plan.kind) {
      case "none":
        return null;
      case "empty": {
        const written = await writeSet(output, outputId, renderId, [], [], before?.depSet ?? null);
        return written === null ? null : { ...written, inheritsPrevious: false };
      }
      case "known": {
        if (
          dependencies.rendererReadsDocument &&
          !plan.rendererReads.some((r) => r.kind === "document" && r.type === output.type && r.id === output.docId)
        ) {
          if (!warnedUnread.has(output.type)) {
            warnedUnread.add(output.type);
            logWarn(
              logger,
              `delivery/static: a render of ${output.type} did not read its own document through this instance, so what it read was not observed; such outputs are re-rendered on every change`,
              { type: output.type, docId: output.docId, locale: output.locale },
            );
          }
          return null;
        }
        const specs = normalizeReads(plan.reads, output, dependencies.maxPerRender);
        if (specs === null) return null;
        const written = await writeSet(output, outputId, renderId, specs, [], before?.depSet ?? null);
        return written === null ? null : { ...written, inheritsPrevious: false };
      }
      case "failure": {
        if (before?.depSet === null || before?.depSet === undefined) return null;
        const previous = await db.findOne<DependencySet>(DEPENDENCY_SETS, { id: before.depSet });
        if (isErr(previous) || previous.value === null) return null;
        const specs = normalizeReads(plan.reads, output, dependencies.maxPerRender);
        if (specs === null) return null;
        const written = await writeSet(output, outputId, renderId, specs, previous.value.keys, before.depSet);
        return written === null ? null : { ...written, inheritsPrevious: true };
      }
    }
  };

  const sweepSets = async (filter: Filter): Promise<Result<number, DeliveryError>> => {
    let swept = 0;
    let last: string | undefined;
    for (;;) {
      const sets = await db.findMany<DependencySet>(
        DEPENDENCY_SETS,
        last === undefined ? filter : { ...filter, id: { gt: last } },
        { sort: { id: "asc" }, limit: ROW_PAGE },
      );
      if (isErr(sets)) return err(dbFailure(sets.error));
      for (const set of sets.value.items) {
        const owner = await db.findOne<StatusRow>(STATUS, { id: set.output });
        if (isErr(owner)) return err(dbFailure(owner.error));
        if (owner.value?.depSet === set.id) {
          const adopted = await setState(set.id, "current");
          if (isErr(adopted)) return adopted;
          if (set.replaces !== null && set.replaces !== set.id) {
            const replaced = await setState(set.replaces, "retired");
            if (isErr(replaced)) return replaced;
          }
          continue;
        }
        const shared = owner.value?.depSet
          ? await db.findOne<DependencySet>(DEPENDENCY_SETS, { id: owner.value.depSet })
          : undefined;
        if (shared !== undefined && isErr(shared)) return err(dbFailure(shared.error));
        if (shared !== undefined && shared.value === null) continue;
        const keep = new Set(shared?.value?.keys ?? []);
        const rows = await deleteDependencyRows(set.keys.filter((k) => !keep.has(k)));
        if (isErr(rows)) return rows;
        const removed = await db.deleteMany(DEPENDENCY_SETS, { id: set.id });
        if (isErr(removed)) return err(dbFailure(removed.error));
        swept += 1;
      }
      last = sets.value.items.at(-1)?.id;
      if (sets.value.items.length < ROW_PAGE || last === undefined) return ok(swept);
    }
  };

  return { deleteDependencyRows, deleteSet, setState, retireSet, writeSet, recordSet, sweepSets };
}
