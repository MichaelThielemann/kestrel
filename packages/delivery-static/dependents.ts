import { randomUUID } from "node:crypto";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { Filter } from "@michaelthielemann/kestrel-contracts/query";
import { MEDIA_TYPE } from "./datamedia.ts";
import { canonicalJson } from "./dependencies.ts";
import { dependencyPrefix, scan, statusIdOf, typePrefix, type OutputRef } from "./keys.ts";
import { dataState, mediaChange } from "./mediachanges.ts";
import type { Delivery, DeliveryError, DependencyRow, DependencySet, StatusRow } from "./types.ts";
import {
  ALL_OUTPUTS,
  DEPENDENCIES,
  DEPENDENCY_SETS,
  MARKABLE,
  MARK_CHUNK,
  MOVED_CHANGE,
  REMARKABLE,
  STATUS,
  WITHHELD_CHANGE,
} from "./constants.ts";
import { chunks, idExcludes } from "./helpers.ts";
import { WITHOUT_RENDER } from "./leftfiles.ts";
import type { Runtime } from "./runtime.ts";

interface LinkGroup {
  locale: string;
  rules: Record<string, unknown>;
  path: string | null;
  outputs: string[];
}

export function createDependents(rt: Runtime) {
  const { content, site, db, logger, now, model, locales, deliveredTypes, deliveredLocales } = rt.env;
  const { typeConfig, dbFailure, pagedRows, eachEntries } = rt.base;

  const linkGroups = (rows: readonly DependencyRow[]): LinkGroup[] => {
    const groups = new Map<string, LinkGroup>();
    for (const row of rows) {
      if (row.kind !== "path") continue;
      const key = `${row.depLocale ?? ""}\u0000${canonicalJson(row.rules)}\u0000${row.path ?? ""}`;
      const group = groups.get(key) ?? {
        locale: row.depLocale ?? "",
        rules: row.rules ?? {},
        path: row.path,
        outputs: [],
      };
      group.outputs.push(row.output);
      groups.set(key, group);
    }
    return [...groups.values()];
  };

  const linkedPath = async (type: string, id: string, group: LinkGroup): Promise<{ path: string | null } | null> => {
    const stub = { id: "", createdAt: 0, updatedAt: 0, ref: { type: "internal", collection: type, id } };
    const resolved = await site.resolveLinks(type, stub, {
      ...(group.locale === "" ? {} : { locale: group.locale }),
      rules: group.rules,
    });
    if (isErr(resolved)) return null;
    const link = resolved.value._links?.[id];
    return { path: link !== undefined && "path" in link && typeof link.path === "string" ? link.path : null };
  };

  const markReaders: Delivery["markDependents"] = async (type, ids) => {
    const changed = [...new Set(ids)];
    const recorded = await rt.changes.recordChange(type, changed);
    if (isErr(recorded)) return recorded;
    const outputs = new Set<string>();
    const waiting = new Map<string, ReadonlySet<string>>();
    const isModelType = model.types[type] !== undefined;
    for (const id of changed) {
      const rows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("document", type, id));
      if (isErr(rows)) return err(dbFailure(rows.error));
      const readers = new Set(rows.value.filter(({ kind }) => kind === "document").map(({ output }) => output));
      const held = new Set<string>();
      for (const group of isModelType ? linkGroups(rows.value) : []) {
        const current = await linkedPath(type, id, group);
        if (current !== null && current.path === group.path) continue;
        const kept =
          current === null || current.path === null
            ? ok(false)
            : await rt.servedat.isAwaited({ type, docId: id, locale: group.locale }, group.path, current.path);
        if (isErr(kept)) return kept;
        for (const o of group.outputs) (kept.value ? held : readers).add(o);
      }
      for (const o of readers) if (!held.has(o)) outputs.add(o);
      if (held.size > 0) waiting.set(id, held);
    }
    const waitsFor = (id: string, output: string): boolean => waiting.get(id)?.has(output) === true;
    const typeRows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("type", type, null));
    if (isErr(typeRows)) return err(dbFailure(typeRows.error));
    for (const row of typeRows.value) outputs.add(row.output);
    const queryRows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("query", type, null));
    if (isErr(queryRows)) return err(dbFailure(queryRows.error));
    const queryGroups = new Map<
      string,
      { locale: string | null; filter: Record<string, unknown>; outputs: string[] }
    >();
    for (const row of queryRows.value) {
      const key = `${row.depLocale ?? ""}\u0000${canonicalJson(row.filter)}`;
      const group = queryGroups.get(key) ?? { locale: row.depLocale, filter: row.filter ?? {}, outputs: [] };
      group.outputs.push(row.output);
      queryGroups.set(key, group);
    }
    for (const group of queryGroups.values()) {
      for (const id of changed) {
        const open = group.outputs.filter((o) => !outputs.has(o) && !waitsFor(id, o));
        if (open.length === 0 || idExcludes(group.filter, id)) continue;
        let member = true;
        try {
          const page = await content.list(
            type,
            { ...group.filter, id },
            { ...(group.locale === null ? {} : { locale: group.locale }), limit: 2 },
          );
          if (!isErr(page)) member = page.value.items.length > 0;
        } catch {
          member = true;
        }
        if (member) for (const o of open) outputs.add(o);
      }
    }
    const unknown = await pagedRows(
      { depSet: null, state: { in: MARKABLE }, type: { in: deliveredTypes }, locale: { in: deliveredLocales } },
      (rows) => {
        for (const row of rows) outputs.add(row.id);
        return ok();
      },
    );
    if (isErr(unknown)) return unknown;
    const marked = await rt.marking.markRows([...outputs], MARKABLE);
    if (isErr(marked)) return marked;
    return ok({ marked: marked.value });
  };

  const markLinking = async (
    { type, docId, locale }: OutputRef,
    answersAt?: string,
  ): Promise<Result<void, DeliveryError>> => {
    const rows = await scan<DependencyRow>(db, DEPENDENCIES, dependencyPrefix("document", type, docId));
    if (isErr(rows)) return err(dbFailure(rows.error));
    const outputs = new Set<string>();
    for (const group of linkGroups(rows.value).filter((candidate) => candidate.locale === locale)) {
      const current = await linkedPath(type, docId, group);
      if (current !== null && (current.path === group.path || (answersAt !== undefined && current.path !== answersAt)))
        continue;
      for (const o of group.outputs) outputs.add(o);
    }
    const marked = await rt.marking.markRows(
      [...outputs],
      MARKABLE,
      answersAt === undefined ? undefined : WITHOUT_RENDER,
    );
    return isErr(marked) ? marked : ok();
  };

  const markBehind = async (collection: string, states: ReadonlySet<string>): Promise<Result<void, DeliveryError>> => {
    const rows = await scan<DependencyRow>(db, DEPENDENCIES, typePrefix(dataState(collection)));
    if (isErr(rows)) return err(dbFailure(rows.error));
    const other = rows.value.filter(({ depId }) => depId !== null && !states.has(depId));
    const behind = new Set<string>();
    for (const chunk of chunks([...new Set(other.map(({ output }) => output))], MARK_CHUNK)) {
      const outputs = await db.findMany<StatusRow>(
        STATUS,
        { id: { in: chunk }, state: { in: MARKABLE }, staleToken: null },
        { limit: chunk.length },
      );
      if (isErr(outputs)) return err(dbFailure(outputs.error));
      const current = outputs.value.items.flatMap(({ depSet }) => depSet ?? []);
      const sets = await db.findMany<DependencySet>(DEPENDENCY_SETS, { id: { in: current } }, { limit: chunk.length });
      if (isErr(sets)) return err(dbFailure(sets.error));
      const read = new Set(sets.value.items.flatMap(({ keys }) => keys));
      for (const { id, output } of other) if (read.has(id)) behind.add(output);
    }
    if (behind.size === 0) return ok();
    const recorded = await rt.changes.recordChange(mediaChange(collection), []);
    if (isErr(recorded)) return recorded;
    const marked = await rt.marking.markRows([...behind], MARKABLE);
    return isErr(marked) ? marked : ok();
  };

  const markDependents: Delivery["markDependents"] = async (type, ids) => {
    const requested = await rt.scheduler.requestData(rt.datafiles.showing(type));
    const shown = type === MEDIA_TYPE ? await rt.mediachanges.mediaChanged(ids) : ok({ marked: 0 });
    const marked = await markReaders(type, ids);
    if (isErr(requested)) return requested;
    if (isErr(marked)) return marked;
    return isErr(shown) ? shown : ok({ marked: marked.value.marked + shown.value.marked });
  };

  const markMoved: Delivery["markMoved"] = async (moves) => {
    const byType = new Map<string, Set<string>>();
    for (const move of moves) byType.set(move.type, (byType.get(move.type) ?? new Set<string>()).add(move.id));
    const own: string[] = [];
    for (const [type, ids] of byType) {
      if (!deliveredTypes.includes(type)) continue;
      const recorded = await rt.changes.recordChange(`${MOVED_CHANGE}${type}`, [...ids]);
      if (isErr(recorded)) return recorded;
      for (const chunk of chunks([...ids], MARK_CHUNK)) {
        const listed = await pagedRows({ type, docId: { in: chunk } }, (rows) => {
          for (const row of rows) if (deliveredLocales.includes(row.locale)) own.push(row.id);
          return ok();
        });
        if (isErr(listed)) return listed;
      }
    }
    const marked = await rt.marking.markRows(own, REMARKABLE);
    if (isErr(marked)) return marked;
    let total = marked.value;
    for (const [type, ids] of byType) {
      const dependents = await markDependents(type, [...ids]);
      if (isErr(dependents)) return dependents;
      total += dependents.value.marked;
    }
    return ok({ marked: total });
  };

  const markAll: Delivery["markAll"] = async (type) => {
    typeConfig(type);
    const token = randomUUID();
    const at = now();
    const mark = {
      staleAt: at,
      staleToken: token,
      staleRetryAt: at,
      staleAttempts: 0,
      staleError: null,
      staleReason: null,
    };
    const existing = await db.updateMany<StatusRow>(
      STATUS,
      { type, state: { in: ALL_OUTPUTS }, locale: { in: deliveredLocales } },
      mark,
    );
    if (isErr(existing)) return err(dbFailure(existing.error));
    const targets = locales.length > 0 ? locales : [""];
    const walked = await eachEntries(type, {}, async (entries) => {
      const docIds = entries.map((d) => d.id);
      if (docIds.length > 0) {
        const have = new Set<string>();
        const listed = await pagedRows({ type, docId: { in: docIds }, locale: { in: targets } }, (rows) => {
          for (const r of rows) have.add(`${r.docId}\u0000${r.locale}`);
          return ok();
        });
        if (isErr(listed)) return listed;
        for (const docId of docIds) {
          for (const locale of targets) {
            if (have.has(`${docId}\u0000${locale}`)) continue;
            const created = await db.createOne<StatusRow>(STATUS, {
              id: statusIdOf(type, docId, locale),
              type,
              docId,
              locale,
              state: "draft",
              path: null,
              writtenKeys: {},
              error: null,
              errorReason: null,
              withheld: null,
              publishedAt: null,
              updatedAt: at,
              version: 0,
              sourceRowVersion: 0,
              depSet: null,
              depCount: null,
              ...mark,
              claimedBy: null,
              claimedAt: null,
              pendingRemoval: null,
            });
            if (isErr(created) && created.error.code !== "CONFLICT") return err(dbFailure(created.error));
          }
        }
      }
      return ok();
    });
    if (isErr(walked)) return walked;
    const dispatched = await rt.marking.dispatchToken(token);
    if (isErr(dispatched)) return dispatched;
    return ok({ marked: dispatched.value });
  };

  const delivered = { type: { in: deliveredTypes }, locale: { in: deliveredLocales } };

  const markListed = async (filter: Filter, keep: (row: StatusRow) => boolean, outputs: Set<string>) =>
    pagedRows({ ...delivered, ...filter }, (rows) => {
      for (const row of rows) if (keep(row)) outputs.add(row.id);
      return ok();
    });

  const marked = async (outputs: ReadonlySet<string>): Promise<Result<{ marked: number }, DeliveryError>> => {
    const count = await rt.marking.markRows([...outputs], REMARKABLE);
    if (isErr(count)) return count;
    return ok({ marked: count.value });
  };

  const markPaths: Delivery["markPaths"] = async (paths) => {
    const outputs = new Set<string>();
    for (const chunk of chunks([...new Set(paths)], MARK_CHUNK)) {
      const listed = await markListed(
        { path: { in: chunk }, state: { in: REMARKABLE } },
        (row) => row.withheld?.reason !== "redirected",
        outputs,
      );
      if (isErr(listed)) return listed;
    }
    return marked(outputs);
  };

  const markWithheld: Delivery["markWithheld"] = async (reason) => {
    const recorded = await rt.changes.recordChange(WITHHELD_CHANGE, [reason]);
    if (isErr(recorded)) return recorded;
    const outputs = new Set<string>();
    const listed = await markListed({ state: "withheld" }, (row) => row.withheld?.reason === reason, outputs);
    if (isErr(listed)) return listed;
    const done = await marked(outputs);
    if (!isErr(done))
      logger.info("delivery/static: marked the withheld outputs for a re-render", {
        reason,
        marked: done.value.marked,
      });
    return done;
  };

  const servedPaths: Delivery["servedPaths"] = async () => {
    const paths = new Set<string>();
    const listed = await pagedRows({ ...delivered, state: { in: REMARKABLE }, path: { ne: null } }, (rows) => {
      for (const row of rows) if (row.path !== null) paths.add(row.path);
      return ok();
    });
    if (isErr(listed)) return listed;
    return ok({ paths: [...paths] });
  };

  return {
    markReaders,
    markLinking,
    markBehind,
    markDependents,
    markMoved,
    markAll,
    markPaths,
    markWithheld,
    servedPaths,
  };
}
