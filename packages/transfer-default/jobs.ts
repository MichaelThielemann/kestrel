import { createHash } from "node:crypto";
import type { Trigger } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { errorData, type Logger } from "@michaelthielemann/kestrel/logger";
import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createPacer, runPaced } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { ContentLocales } from "@michaelthielemann/kestrel-contracts/content-locales";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { failureLine } from "@michaelthielemann/kestrel-contracts/helpers/jobs.advancing";
import { createEntryRuns } from "@michaelthielemann/kestrel-contracts/helpers/jobs.entries";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { FoundRef, TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { cancelledImports, closeCancelled, isClaimed, resumeClaim, stopEntries, UNLINKED_YET } from "./claims.ts";
import type { TransferConfig } from "./config.ts";
import {
  checkPipelineOf,
  CONTENT_KINDS,
  scheduledEvent,
  type RouteKind,
  type TransferRoute,
  isCompletenessStep,
} from "./derive.ts";
import {
  documentOf,
  dropSettledNotes,
  eventData,
  givenUp,
  isStored,
  isSuperseded,
  LANDED,
  putBack,
  textsKept,
  withLines,
  withoutLostRun,
} from "./entryRun.ts";
import { omittedFields, storedHiddenBlocks } from "./hidden-blocks.ts";
import { createAdvancing } from "./advancing.ts";
import { whileHeld } from "./hold.ts";
import { holdSharedOffline, INCOMPLETE, refusedGaps } from "./incomplete.ts";
import {
  completeChecksParts,
  outsideRefs,
  planImportParts,
  planOverwriteParts,
  summarize,
  targetKey,
  type Decision,
  type OverwritePlan,
} from "./plan.ts";
import { declaredEntry } from "./declaredData.ts";
import { createRecorder } from "./record.ts";
import { judgedRows } from "./rejudge.ts";
import { chunks, compactRows, incomingData, requestOf, storedIdOf, storedKeys, type LoadedEntry } from "./rows.ts";
import { sinceCheck, staleEnd } from "./sinceCheck.ts";
import { advanceInSteps, moveJob, RESTS, stepOf, WAITS, type Step } from "./steps.ts";
import {
  ENTRIES,
  JOBS,
  UNSCHEDULED,
  type EntryFailure,
  type EntryRow,
  type EntryState,
  type JobRow,
  type Outcome,
  type Pass,
  type Phase,
} from "./store.ts";
import { failedEntries } from "./failed-event.ts";

/** What the scheduler needs besides its config. */
export interface SchedulerDeps {
  db: Persistence;
  blobs: Blobstore;
  events: Events;
  content?: Content;
  contentLocales?: ContentLocales;
  completeness?: Completeness;
  media?: MediaFiles;
  logger?: Logger;
  now: () => number;
}

const ACTIVE: EntryState[] = ["pending", "scheduled", "running", "retrying"];
const CREATES: RouteKind[] = ["create", "upload", "user"];
const DAY_MS = 86_400_000;

/** The id an import gives the entry under `key`: the same for every run of one job, a lower-case UUID like any generated id. */
export function derivedId(nonce: string, key: string): string {
  const hex = createHash("sha256").update(`${nonce}\u0000${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function byNumber(rows: EntryRow[]): EntryRow[] {
  return rows.sort((a, b) => a.n - b.n);
}

function primaryArea(row: Pick<EntryRow, "area">): "content" | "media" | "users" {
  if (row.area === "content") return "content";
  if (row.area === "users" || row.area === "flag") return "users";
  return "media";
}

/** Runs the check pass, the import and the relink pass of the jobs, entry by entry, through the derived pipelines. */
export function createScheduler(
  config: TransferConfig,
  deps: SchedulerDeps,
  info: { remapped: () => ReadonlySet<string> },
) {
  const { db, blobs, events, now } = deps;
  const routes = new Map(config.routes.map((route) => [route.pipeline, route]));
  const routeOf = (kind: RouteKind, collection?: string | null): TransferRoute | undefined =>
    config.routes.find((route) => route.kind === kind && route.collection === (collection ?? undefined));
  const relinkRoute = (row: Pick<EntryRow, "collection">): string | null =>
    (routeOf("update", row.collection) ?? routeOf("set", row.collection))?.pipeline ?? null;
  const stuckMs = config.stuckAfterSeconds * 1000;
  const advancing = createAdvancing(deps.logger, "jobs", () => advanceAll());
  const { nudge } = advancing;
  const hold = { now, stuckMs, staysHeld: advancing.staysHeld };
  const runs = createEntryRuns<EntryRow>(db, ENTRIES, () => ({ updatedAt: now() }));
  const reported = new Map<string, TransferReportLine[]>();

  const settle = async (row: EntryRow, patch: Partial<EntryRow>): Promise<KestrelError | null> => {
    const updated = await db.updateOne<EntryRow>(ENTRIES, row.id, { ...patch, updatedAt: now() });
    return isErr(updated) ? updated.error : null;
  };

  const entriesOf = async (row: EntryRow): Promise<Result<EntryRow[], KestrelError>> => {
    const area = primaryArea(row);
    const found = await db.findMany<EntryRow>(ENTRIES, {
      jobId: row.jobId,
      area,
      collection: area === "content" ? row.collection : null,
      sourceId: row.sourceId,
    });
    return isErr(found) ? found : ok(byNumber(found.value.items));
  };

  const idOf = (job: JobRow, primary: EntryRow | null, sourceId: string, key: string, pass: Pass): string => {
    const existing = pass === "check" ? undefined : primary?.check?.existingId;
    if (existing !== undefined) return existing;
    return job.mode === "migration" ? sourceId : derivedId(job.nonce ?? job.id, key);
  };

  const targetOf = (job: JobRow, row: EntryRow, primary: EntryRow | null, pass: Pass): string | null => {
    if (row.sourceId === null) return null;
    const key =
      targetKey({ area: primaryArea(row), collection: row.collection, sourceId: row.sourceId }) ?? row.sourceId;
    return idOf(job, primary, row.sourceId, key, pass);
  };

  const pace = createPacer();

  const remapOf = async (
    job: JobRow,
    refs: readonly FoundRef[],
  ): Promise<Result<Record<string, string>, KestrelError>> => {
    const ids: Record<string, string> = {};
    const byTarget = new Map<string, Set<string>>();
    for (const ref of refs) byTarget.set(ref.target, (byTarget.get(ref.target) ?? new Set()).add(ref.id));
    for (const [target, sourceIds] of byTarget) {
      const area = target === "media" ? "media" : "content";
      const found = await db.findMany<EntryRow>(ENTRIES, {
        jobId: job.id,
        area,
        collection: area === "content" ? target : null,
        sourceId: { in: [...sourceIds] },
      });
      if (isErr(found)) return found;
      const seen = new Set<string>();
      for (const row of byNumber(found.value.items)) {
        if (row.sourceId === null || seen.has(row.sourceId)) continue;
        seen.add(row.sourceId);
        const key = `${target}:${row.sourceId}`;
        const id = idOf(job, row, row.sourceId, key, "import");
        if (id !== row.sourceId) ids[key] = id;
      }
    }
    return ok(ids);
  };

  const emit = async (job: JobRow, row: EntryRow, route: string, pass: Pass, generation: number): Promise<void> => {
    const pipeline = pass === "check" ? checkPipelineOf(route) : route;
    try {
      await events.emit(scheduledEvent(pipeline), {
        jobId: job.id,
        entry: row.n,
        pass,
        nonce: job.nonce,
        generation,
        coalesceKey: `transfer:${job.id}:${row.n}:${pass}:${generation}`,
      });
    } catch (error) {
      deps.logger?.error(
        "transfer/default: raising an entry failed; transfer.advance raises it again after stuckAfterSeconds",
        { jobId: job.id, entry: row.n, ...errorData(error) },
      );
    }
  };

  const raise = async (job: JobRow, row: EntryRow, route: string, pass: Pass): Promise<KestrelError | null> => {
    const raised = await runs.raise(row, { pass, ...(pass === "check" ? { route } : {}) });
    if (isErr(raised)) return raised.error;
    if (raised.value !== null) await emit(job, row, route, pass, raised.value);
    return null;
  };

  const checkRoute = async (job: JobRow, row: EntryRow): Promise<Result<TransferRoute | string, KestrelError>> => {
    if (row.area === "media") return ok(routeOf("upload") ?? "no-route");
    if (row.area === "framing") return ok(routeOf("framing") ?? "no-route");
    if (row.area === "users") return ok(routeOf("user") ?? "no-route");
    if (row.area !== "content" || row.collection === null) return ok("no-route");
    const single = routeOf("set", row.collection);
    let route = single;
    if (route === undefined) {
      const document = await entriesOf(row);
      if (isErr(document)) return document;
      route = routeOf(document.value.some((other) => other.n < row.n) ? "update" : "create", row.collection);
    }
    if (route === undefined) return ok("no-route");
    if (job.mode === "import" && !info.remapped().has(row.collection)) return ok("references-not-rewritten");
    return ok(route);
  };

  const raiseChecks = async (job: JobRow, limit: number): Promise<Result<Step, KestrelError>> => {
    const batch = await db.findMany<EntryRow>(
      ENTRIES,
      { jobId: job.id, state: "staged" },
      { sort: { pass: "asc", wave: "asc", n: "asc" }, limit },
    );
    if (isErr(batch)) return batch;
    let raised = false;
    for (const row of batch.value.items) {
      await pace();
      if (advancing.stopped()) break;
      const route = await checkRoute(job, row);
      if (isErr(route)) return route;
      raised ||= typeof route.value !== "string";
      const failed =
        typeof route.value === "string"
          ? await settle(row, { state: "settled", pass: "check", check: { status: "invalid", reason: route.value } })
          : await raise(job, row, route.value.pipeline, "check");
      if (failed !== null) return err(failed);
    }
    return ok({ goesOn: !raised, took: batch.value.items.length });
  };

  const isHeld = (job: JobRow): boolean => job.busyAt >= now() - stuckMs;

  const judge = async (job: JobRow, held: Persistence): Promise<Result<Partial<JobRow>, KestrelError>> => {
    const rows = await judgedRows(held, deps, job, now, pace);
    if (isErr(rows)) return rows;
    const stored = await storedKeys(deps, outsideRefs(rows.value), pace);
    if (isErr(stored)) return stored;
    const canRelink = (collection: string): boolean =>
      routeOf("update", collection) !== undefined || routeOf("set", collection) !== undefined;
    const changed = await runPaced(completeChecksParts(rows.value, stored.value, canRelink), pace);
    const marked = omittedFields(job.manifest, job.omitHiddenBlockFields ?? null);
    const hidden = await storedHiddenBlocks(
      deps.content,
      rows.value,
      (row) => changed.get(row.n) ?? row.check,
      marked,
      pace,
    );
    if (isErr(hidden)) return hidden;
    const hiddenBlocks: Record<string, number> | null =
      marked.size === 0 ? null : Object.fromEntries([...marked.keys()].map((collection) => [collection, 0]));
    await pace();
    for (const row of rows.value) {
      const counts = hidden.value.get(row.n);
      const check = changed.get(row.n) ?? row.check;
      if (counts === undefined || check === null || hiddenBlocks === null || row.collection === null) continue;
      changed.set(row.n, { ...check, hiddenBlocks: counts });
      hiddenBlocks[row.collection] = (hiddenBlocks[row.collection] ?? 0) + 1;
    }
    for (const [n, check] of holdSharedOffline(
      rows.value.map((row) => ({ ...row, check: changed.get(row.n) ?? row.check })),
    ))
      changed.set(n, check);
    for (const row of rows.value) {
      const check = changed.get(row.n);
      if (check === undefined) continue;
      await pace();
      const updated = await held.updateOne<EntryRow>(ENTRIES, row.id, { check, updatedAt: now() });
      if (isErr(updated)) return updated;
    }
    const overwrite = await runPaced(
      planOverwriteParts(
        rows.value.map((row) => ({ ...row, check: changed.get(row.n) ?? row.check })),
        config.routes,
      ),
      pace,
    );
    const byPlan = new Map<string, { plan: OverwritePlan | null; ids: string[] }>();
    for (const row of rows.value) {
      const plan = overwrite.entries.get(row.n) ?? null;
      const key = JSON.stringify(plan);
      const group = byPlan.get(key) ?? { plan, ids: [] };
      group.ids.push(row.id);
      byPlan.set(key, group);
    }
    for (const { plan, ids } of byPlan.values()) {
      for (const part of chunks(ids)) {
        await pace();
        const updated = await held.updateMany<EntryRow>(
          ENTRIES,
          { id: { in: part } },
          { overwrite: plan, updatedAt: now() },
        );
        if (isErr(updated)) return updated;
      }
    }
    const summary = summarize(
      rows.value.map((row) => ({
        area: row.area,
        collection: row.collection,
        value: (changed.get(row.n) ?? row.check)?.status ?? "invalid",
      })),
    );
    return ok({
      phase: "checked",
      summary,
      hiddenBlocks,
      overwrite: overwrite.summary,
      broken: overwrite.broken,
      incomplete: overwrite.incomplete,
      undeclared: overwrite.undeclared,
    });
  };

  const apply = async (
    held: Persistence,
    rows: ReadonlyArray<{ id: string; n: number }>,
    decisions: ReadonlyMap<number, Decision>,
    parents: ReadonlyMap<number, number>,
  ): Promise<KestrelError | null> => {
    const groups = new Map<string, { patch: Partial<EntryRow>; ids: string[] }>();
    for (const row of rows) {
      const decision = decisions.get(row.n);
      if (decision === undefined) continue;
      const parent = parents.get(row.n) ?? null;
      const patch: Partial<EntryRow> = decision.run
        ? {
            state: "pending",
            pass: "import",
            route: decision.route,
            wave: decision.wave,
            defer: decision.defer ?? null,
            relink: (decision.defer ?? []).length > 0,
            parent,
            outcome: null,
            reason: null,
            attempts: 0,
          }
        : { state: "settled", pass: "import", outcome: decision.outcome, reason: decision.reason ?? null, parent };
      const key = JSON.stringify(patch);
      const group = groups.get(key) ?? { patch, ids: [] };
      group.ids.push(row.id);
      groups.set(key, group);
    }
    for (const { patch, ids } of groups.values()) {
      for (const part of chunks(ids)) {
        await pace();
        const updated = await held.updateMany<EntryRow>(ENTRIES, { id: { in: part } }, { ...patch, updatedAt: now() });
        if (isErr(updated)) return updated.error;
      }
    }
    return null;
  };

  const planned = async (job: JobRow, held: Persistence): Promise<Result<Partial<JobRow>, KestrelError>> => {
    const removed = await held.deleteMany(ENTRIES, { jobId: job.id, area: { in: ["details", "flag"] } });
    if (isErr(removed)) return removed;
    const rows = await compactRows(db, job, true, pace);
    if (isErr(rows)) return rows;
    const { decisions, added } = await runPaced(
      planImportParts(rows.value, config.routes, {
        conflictMode: job.conflictMode ?? "skip",
        includeBroken: job.includeBroken,
        removeHiddenBlocks: job.removeHiddenBlocks,
        removeUndeclared: job.removeUndeclared === true,
      }),
      pace,
    );
    const parents = new Map<number, number>();
    const firsts = new Map<string, number>();
    for (const row of rows.value) {
      const key =
        row.area === "framing"
          ? `media:${row.sourceId ?? ""}`
          : row.area === "content"
            ? `${row.collection ?? ""}:${row.sourceId ?? ""}`
            : null;
      if (key === null) continue;
      const first = firsts.get(key);
      if (first === undefined && row.area === "content") firsts.set(key, row.n);
      else if (first !== undefined) parents.set(row.n, first);
    }
    for (const row of rows.value) if (row.area === "media") firsts.set(`media:${row.sourceId ?? ""}`, row.n);
    for (const row of rows.value)
      if (row.area === "framing") parents.set(row.n, firsts.get(`media:${row.sourceId ?? ""}`) ?? -1);
    const next = rows.value.reduce((max, row) => Math.max(max, row.n), -1) + 1;
    const extra = added.map((row, index): Omit<EntryRow, "id"> => ({
      jobId: job.id,
      n: next + index,
      area: row.area,
      collection: null,
      locale: row.locale,
      sourceId: row.sourceId,
      file: null,
      data: row.data,
      state: "staged",
      ...UNSCHEDULED,
      passes: [],
      updatedAt: now(),
    }));
    for (const part of chunks(extra)) {
      await pace();
      const created = await held.createMany(ENTRIES, part);
      if (isErr(created)) return created;
    }
    const all = new Map(decisions);
    added.forEach((row, index) => {
      all.set(next + index, row.decision);
      parents.set(next + index, row.parent);
    });
    const ids = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, area: { in: ["details", "flag"] } });
    if (isErr(ids)) return ids;
    const failed = await apply(held, [...rows.value, ...ids.value.items], all, parents);
    if (failed !== null) return err(failed);
    const waves = [...new Set([...all.values()].flatMap((decision) => (decision.run ? [decision.wave] : [])))].sort(
      (a, b) => a - b,
    );
    return ok({ planned: true, wave: waves[0] ?? null, waves });
  };

  const finishCheck = async (job: JobRow): Promise<KestrelError | null> => {
    const done = await whileHeld(db, job, hold, (held) => judge(job, held));
    return isErr(done) ? done.error : null;
  };

  const plan = async (job: JobRow): Promise<KestrelError | null> => {
    const done = await whileHeld(db, job, hold, (held) => planned(job, held));
    return isErr(done) ? done.error : null;
  };

  const finish = async (job: JobRow): Promise<KestrelError | null> => {
    const rows = await compactRows(db, job, false, pace);
    if (isErr(rows)) return rows.error;
    const summary = summarize(
      rows.value.map((row) => ({ area: row.area, collection: row.collection, value: row.outcome ?? "skipped" })),
    );
    const at = now();
    const done = await moveJob(db, job, {
      phase: "finished",
      summary,
      finishedAt: at,
      expiresAt: at + config.jobRetentionDays * DAY_MS,
      updatedAt: at,
    });
    if (isErr(done)) return done.error;
    if (done.value) {
      try {
        await events.emit("transfer.finished", {
          jobId: job.id,
          userId: job.userId,
          kind: "import",
          counts: summary,
          failed: failedEntries(summary),
        });
      } catch (error) {
        deps.logger?.error("transfer/default: transfer.finished could not be raised", {
          jobId: job.id,
          ...errorData(error),
        });
      }
    }
    return null;
  };

  const release = async (job: JobRow): Promise<KestrelError | null> => {
    const released = await runs.release({
      filter: { jobId: job.id, updatedAt: { lt: now() - stuckMs } },
      maxAttempts: config.maxAttempts,
      limit: config.raiseBatch,
      whenRetrying: "givenUp",
      putBack,
      givenUp,
    });
    return isErr(released) ? released.error : null;
  };

  const parentMissing = async (job: JobRow, row: EntryRow): Promise<Result<string | null, KestrelError>> => {
    if (row.parent === null) return ok(null);
    const parent = await db.findOne<EntryRow>(ENTRIES, { jobId: job.id, n: row.parent });
    if (isErr(parent)) return parent;
    if (parent.value !== null && isStored(parent.value)) return ok(null);
    return ok(parent.value?.reason === "own-account" ? "own-account" : "parent-not-imported");
  };

  const raisePass = async (
    job: JobRow,
    pass: Pass,
    wave: number | null,
    limit: number,
  ): Promise<Result<Step, KestrelError>> => {
    const batch = await db.findMany<EntryRow>(
      ENTRIES,
      { jobId: job.id, state: "pending", pass, ...(wave === null ? {} : { wave }) },
      { sort: wave === null ? { wave: "asc", n: "asc" } : { n: "asc" }, limit },
    );
    if (isErr(batch)) return batch;
    let raised = false;
    for (const row of batch.value.items) {
      await pace();
      if (advancing.stopped()) break;
      const missing = await parentMissing(job, row);
      if (isErr(missing)) return missing;
      const route = pass === "relink" ? relinkRoute(row) : row.route;
      raised ||= missing.value === null && route !== null;
      const failed =
        missing.value !== null
          ? await settle(row, { state: "settled", outcome: "skipped", reason: missing.value })
          : route === null
            ? await settle(row, { state: "settled", outcome: "skipped", reason: "no-route" })
            : await raise(job, row, route, pass);
      if (failed !== null) return err(failed);
    }
    return ok({ goesOn: !raised, took: batch.value.items.length });
  };

  const active = async (job: JobRow, filter: Record<string, unknown>): Promise<Result<number, KestrelError>> =>
    db.count(ENTRIES, { jobId: job.id, state: { in: ACTIVE }, ...filter });

  const startRelink = async (job: JobRow): Promise<Result<number, KestrelError>> => {
    for (const waiting of UNLINKED_YET) {
      const moved = await db.updateMany<EntryRow>(
        ENTRIES,
        { jobId: job.id, relink: true, outcome: "deferred", ...waiting },
        { state: "pending", pass: "relink", attempts: 0, updatedAt: now() },
      );
      if (isErr(moved)) return moved;
    }
    return db.count(ENTRIES, { jobId: job.id, state: "pending", pass: "relink" });
  };

  const holdUnlinked = async (job: JobRow): Promise<KestrelError | null> => {
    const rows = await compactRows(db, job, false, pace);
    if (isErr(rows)) return rows.error;
    const landed = new Set(
      rows.value.filter((row) => row.outcome !== null && LANDED.includes(row.outcome)).map(targetKey),
    );
    for (const row of rows.value) {
      if (row.outcome !== "deferred") continue;
      const entry = await db.findOne<EntryRow>(ENTRIES, { id: row.id });
      if (isErr(entry)) return entry.error;
      const fields = new Set(entry.value?.defer ?? []);
      if (!(row.check?.refs ?? []).some((ref) => fields.has(ref.field) && !landed.has(`${ref.target}:${ref.id}`)))
        continue;
      const held = await db.updateMany<EntryRow>(
        ENTRIES,
        { id: row.id, state: "settled", outcome: "deferred" },
        { relink: false, reason: "target-not-imported", updatedAt: now() },
      );
      if (isErr(held)) return held.error;
    }
    return null;
  };

  const endImport = async (job: JobRow): Promise<KestrelError | null> => {
    const held = await holdUnlinked(job);
    if (held !== null) return held;
    const relink = await startRelink(job);
    if (isErr(relink)) return relink.error;
    if (relink.value === 0) return finish(job);
    const moved = await moveJob(db, job, { phase: "relinking", wave: null, updatedAt: now() });
    return isErr(moved) ? moved.error : null;
  };

  const advanceJob = async (job: JobRow, limit: number): Promise<Result<Step, KestrelError>> => {
    if (isClaimed(job)) return isHeld(job) ? ok(WAITS) : stepOf(resumeClaim(db, job, hold));
    const released = await release(job);
    if (released !== null) return err(released);
    if (job.phase === "checking") {
      const raised = await raiseChecks(job, limit);
      if (isErr(raised) || raised.value.took > 0) return raised;
      const left = await active(job, {});
      if (isErr(left)) return left;
      return left.value > 0 || isHeld(job) ? ok(WAITS) : stepOf(finishCheck(job));
    }
    if (job.phase === "importing") {
      if (!job.planned) return isHeld(job) ? ok(WAITS) : stepOf(plan(job));
      if (job.conflictMode === "stop") {
        const failed = await db.count(ENTRIES, { jobId: job.id, outcome: "failed" });
        if (isErr(failed)) return failed;
        if (failed.value > 0) {
          const unsettled = await stopEntries(db, job.id, now);
          if (unsettled !== null) return err(unsettled);
          const left = await active(job, { pass: "import" });
          if (isErr(left)) return left;
          return left.value > 0 ? ok(WAITS) : stepOf(endImport(job));
        }
      }
      if (job.wave !== null) {
        const raised = await raisePass(job, "import", job.wave, limit);
        if (isErr(raised) || raised.value.took > 0) return raised;
        const left = await active(job, { pass: "import", wave: job.wave });
        if (isErr(left)) return left;
        if (left.value > 0) return ok(WAITS);
      }
      const next = await db.findMany<EntryRow>(
        ENTRIES,
        { jobId: job.id, state: "pending", pass: "import" },
        { sort: { wave: "asc" }, limit: 1 },
      );
      if (isErr(next)) return next;
      const wave = next.value.items[0]?.wave ?? null;
      if (wave !== null) {
        const moved = await moveJob(db, job, { wave, updatedAt: now() }, { wave: job.wave });
        return isErr(moved) ? moved : ok({ goesOn: true, took: 0 });
      }
      const left = await active(job, { pass: "import" });
      if (isErr(left)) return left;
      return left.value > 0 ? ok(WAITS) : stepOf(endImport(job));
    }
    if (job.phase === "relinking") {
      const raised = await raisePass(job, "relink", null, limit);
      if (isErr(raised) || raised.value.took > 0) return raised;
      const left = await active(job, {});
      if (isErr(left)) return left;
      return left.value > 0 ? ok(WAITS) : stepOf(finish(job));
    }
    return ok(WAITS);
  };

  const advanceAll = async (): Promise<Result<{ jobs: number; cut: boolean }, KestrelError>> => {
    const advanced = await advanceInSteps(db, config.raiseBatch, advancing.stopped, (job, limit) =>
      advancing.step(job, () => advanceJob(job, limit)),
    );
    const cancelled = await cancelledImports(db);
    if (isErr(cancelled)) return cancelled;
    for (const job of cancelled.value) {
      if (advancing.stopped()) break;
      await advancing.step(job, async () => {
        const failed = await closeCancelled(db, job, hold);
        return failed === null ? ok(RESTS) : err(failed);
      });
    }
    return advanced;
  };

  const recordEnd = async (event: RunEndEvent, lines: TransferReportLine[]): Promise<KestrelError | null> => {
    const found = await runs.heldBy(event.runId);
    if (isErr(found)) return found.error;
    const row = found.value;
    if (row === null) return null;
    const route = row.route === null ? undefined : routes.get(row.route);
    const fields = event.details?.fields;
    const reason = event.details?.reason;
    const fail: EntryFailure = {
      code: event.code ?? String(event.status),
      ...(typeof reason === "string" ? { reason } : {}),
      ...(event.step === undefined ? {} : { step: event.step }),
      ...(event.message === undefined ? {} : { message: event.message }),
      ...(fields === undefined ? {} : { fields }),
    };
    const retryable = event.retryable === true || (route?.kind === "framing" && event.status === 404);
    const written: Outcome =
      route !== undefined && (CREATES.includes(route.kind) || (route.kind === "set" && row.check?.status === "new"))
        ? "created"
        : "updated";
    const passes: Pass[] = [...row.passes, row.pass ?? "import"];
    const refused = isCompletenessStep(event.step) ? refusedGaps(event.details) : null;
    const stale = await staleEnd(db, row, event, config.maxAttempts);
    if (isErr(stale)) return stale.error;
    let patch: Partial<EntryRow>;
    if (stale.value !== null) {
      patch = stale.value;
    } else if (event.status < 400) {
      patch =
        row.pass === "check"
          ? { state: "settled", check: row.check ?? { status: "new" }, failure: null }
          : {
              state: "settled",
              outcome: row.pass === "import" && row.relink ? "deferred" : written,
              ...withoutLostRun(row),
              failure: null,
              passes,
              ...withLines(row, lines),
              ...textsKept(row, lines),
            };
    } else if (
      row.pass === "import" &&
      route !== undefined &&
      CREATES.includes(route.kind) &&
      row.claims > 1 &&
      event.status === 409 &&
      event.details?.reason === "exists"
    ) {
      const job = await db.findOne<JobRow>(JOBS, { id: row.jobId });
      if (isErr(job)) return job.error;
      patch = {
        state: "settled",
        outcome: row.relink ? "deferred" : "created",
        reason: job.value?.mode === "migration" ? "exists-possibly-written-by-this-job" : "written-before-lost-outcome",
        failure: null,
        passes,
        ...withLines(row, lines),
      };
    } else if (row.pass === "import" && refused !== null) {
      patch = {
        state: "settled",
        outcome: "skipped",
        reason: INCOMPLETE,
        check: { ...(row.check ?? { status: "new" }), incomplete: refused },
        failure: null,
        passes,
      };
    } else if (retryable && row.attempts < config.maxAttempts) {
      patch = { state: "retrying", failure: fail };
    } else if (row.pass === "check") {
      const stored = await storedIdOf(deps, row, event.status);
      if (isErr(stored)) return stored.error;
      patch = {
        state: "settled",
        check: {
          status: "invalid",
          reason: "check-failed",
          failure: fail,
          ...(stored.value === undefined ? {} : { existingId: stored.value }),
        },
        failure: fail,
      };
    } else {
      patch = { state: "settled", outcome: "failed", ...withoutLostRun(row), failure: fail, passes };
    }
    const updated = await runs.end(row, event.runId, patch);
    if (isErr(updated)) return updated.error;
    if (
      deps.content === undefined ||
      row.area !== "content" ||
      (row.parent === null && row.notes === null) ||
      row.pass === "check" ||
      event.status >= 400
    )
      return null;
    const entries = await entriesOf(row);
    const settled = isErr(entries) ? entries : await dropSettledNotes(db, deps.content, entries.value);
    return isErr(settled) ? settled.error : null;
  };

  return {
    advance: advancing.advance,
    nudge,
    stop: advancing.stop,
    /** Resolves once no recording of a run's end and no advance is under way any more. */
    idle: advancing.idle,

    /** Records the end of a run of an entry: only the run that holds the entry's claim counts. */
    runEnded(event: RunEndEvent): void {
      const lines = reported.get(event.runId) ?? [];
      reported.delete(event.runId);
      if (
        advancing.stopped() ||
        event.trigger.kind !== "event" ||
        !event.trigger.name.startsWith("transfer.") ||
        !event.trigger.name.endsWith(".scheduled")
      )
        return;
      const failed = failureLine(
        deps.logger,
        "transfer/default: recording the end of an entry's run failed; transfer.advance retries the entry after stuckAfterSeconds",
        event,
      );
      const recording = recordEnd(event, lines)
        .then((refused) => (refused === null ? undefined : failed(refused)), failed)
        .then(() => nudge());
      advancing.track(recording);
    },

    ...createRecorder(deps),

    /** Loads the entry an event of this module names, claims it for the run and returns what the run's context gets; `null` ends the run at once. */
    async load(
      routeName: string,
      trigger: Trigger,
      data: Record<string, unknown>,
      runId: string,
    ): Promise<Result<LoadedEntry | { skipped: string }, KestrelError>> {
      const route = routes.get(routeName);
      const forged = (why: string) => err(failure("FORBIDDEN", `transfer.loadEntry: ${why}`));
      if (route === undefined) return forged(`no route ${routeName}`);
      if (trigger.kind !== "event") return forged(`runs on its own events only, not on ${trigger.kind}`);
      const isCheck = trigger.name === scheduledEvent(checkPipelineOf(route.pipeline));
      if (!isCheck && trigger.name !== scheduledEvent(route.pipeline))
        return forged(`the event ${trigger.name} is not this route's`);
      const event = eventData(data);
      if (event === null || (event.pass === "check") !== isCheck) return forged("the event carries no entry of a job");
      const job = await db.findOne<JobRow>(JOBS, { id: event.jobId });
      if (isErr(job)) return job;
      if (job.value === null) return ok({ skipped: "gone" });
      if (job.value.kind !== "import" || job.value.nonce !== event.nonce)
        return forged("the event is not one of this job's");
      if (job.value.phase === "cancelled") return ok({ skipped: "cancelled" });
      const found = await db.findOne<EntryRow>(ENTRIES, { jobId: event.jobId, n: event.entry });
      if (isErr(found)) return found;
      const row = found.value;
      if (row === null) return forged("the job has no such entry");
      if (row.state === "settled") return ok({ skipped: "settled" });
      if (isSuperseded(row, event)) return ok({ skipped: "superseded" });
      const expectedRoute = event.pass === "relink" ? relinkRoute(row) : row.route;
      if (row.pass !== event.pass || expectedRoute !== route.pipeline)
        return forged("the entry is not scheduled for this pass");
      const expected: Record<Pass, Phase> = { check: "checking", import: "importing", relink: "relinking" };
      if (job.value.phase !== expected[event.pass]) return forged(`the job is not in its ${event.pass} pass`);
      if (row.state === "retrying" && row.attempts >= config.maxAttempts) {
        const spent = await settle(row, givenUp(row));
        return spent === null ? ok({ skipped: "attempts" }) : err(spent);
      }
      const entries = await entriesOf(row);
      if (isErr(entries)) return entries;
      const target = targetOf(job.value, row, entries.value[0] ?? null, event.pass);
      const given = incomingData(job.value, row);
      const declared = await declaredEntry(deps, row, route.kind, given, target);
      if (isErr(declared)) return declared;
      const { held } = declared.value;
      const incoming =
        event.pass === "check" || job.value.removeUndeclared === true
          ? declared.value.data
          : Object.fromEntries(Object.entries(given).filter(([field]) => !Object.hasOwn(held, field)));
      const ids =
        event.pass !== "check" && CONTENT_KINDS.includes(route.kind)
          ? await remapOf(job.value, row.check?.refs ?? [])
          : ok({});
      if (isErr(ids)) return ids;
      const since = await sinceCheck(deps, row, route.kind, declared.value, { ...incoming, ...held }, ids.value);
      if (isErr(since)) return since;
      const claimed = await runs.claim(row, event, runId, {
        claimedAt: now(),
        claims: row.claims + (event.pass === "import" ? 1 : 0),
        targetId: target,
        ...since.value.held,
      });
      if (isErr(claimed)) return claimed;
      if (!claimed.value) return ok({ skipped: "claimed by another run" });
      const ownAccount =
        (route.kind === "updateUser" || route.kind === "activateUser" || route.kind === "deactivateUser") &&
        target === job.value.userId;
      const ends: Partial<EntryRow> | undefined = ownAccount
        ? { state: "settled", outcome: "skipped", reason: "own-account" }
        : since.value.ends;
      if (ends !== undefined) {
        const ended = await settle(row, ends);
        return ended === null ? ok({ skipped: ends.reason ?? "unchanged" }) : err(ended);
      }
      const request = await requestOf(blobs, route, { ...row, data: incoming }, target);
      if (isErr(request)) return request;
      request.value.query = { ...request.value.query, ...since.value.query };
      if (row.area === "content") request.value.body = { ...given, ...request.value.body };
      const defer = event.pass === "import" && row.defer !== null && row.defer.length > 0 ? { defer: row.defer } : {};
      const report = (line: TransferReportLine) => {
        reported.set(runId, [...(reported.get(runId) ?? []), line]);
      };
      return ok({
        actor: { userId: job.value.userId },
        transferJob: { mode: job.value.mode ?? "import", report },
        ...(job.value.removeUndeclared === true && job.value.conflictMode === "overwrite"
          ? { removeUndeclared: true }
          : {}),
        ...(job.value.includeBroken ? { acceptsBroken: true } : {}),
        ...request.value,
        remap: { ids: ids.value, ...defer },
        ...(row.area === "content" ? { importedDocument: documentOf(row, entries.value) } : {}),
      });
    },
  };
}

/** The scheduler {@link createScheduler} builds. */
export type Scheduler = ReturnType<typeof createScheduler>;
