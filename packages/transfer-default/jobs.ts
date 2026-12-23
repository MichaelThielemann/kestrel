import { createHash } from "node:crypto";
import type { Trigger } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import type { ImportGaps } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { FoundRef, ImportCheck, TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { TransferConfig } from "./config.ts";
import { checkPipelineOf, CONTENT_KINDS, scheduledEvent, type RouteKind, type TransferRoute } from "./derive.ts";
import { documentOf, dropSettledNotes, eventData, isStored, LANDED, withLines } from "./entryRun.ts";
import { failureLine } from "./failureLine.ts";
import { omittedFields, storedHiddenBlocks } from "./hidden-blocks.ts";
import { holdSharedOffline, INCOMPLETE, refusedGaps } from "./incomplete.ts";
import { completeChecks, outsideRefs, planImport, planOverwrite, summarize, targetKey, type Decision, type OverwritePlan } from "./plan.ts";
import { compactRows, requestOf, storedKeys, type LoadedEntry } from "./rows.ts";
import { ENTRIES, JOBS, UNSCHEDULED, type EntryCheck, type EntryFailure, type EntryRow, type EntryState, type JobRow, type Outcome, type Pass, type Phase } from "./store.ts";
import { failedEntries } from "./failed-event.ts";

/** What the scheduler needs besides its config. */
export interface SchedulerDeps {
  db: Persistence;
  blobs: Blobstore;
  events: Events;
  content?: Content;
  media?: MediaFiles;
  logger?: Logger;
  now: () => number;
}

const ACTIVE: EntryState[] = ["pending", "scheduled", "running", "retrying"];
const CREATES: RouteKind[] = ["create", "upload", "user"];
const DAY_MS = 86_400_000;
const CHUNK = 400;

function chunks<T>(values: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < values.length; at += size) out.push(values.slice(at, at + size));
  return out;
}

/** The id an import gives the entry under `key`: the same for every run of one job, a lower-case UUID like any generated id. */
export function derivedId(nonce: string, key: string): string {
  const hex = createHash("sha256").update(`${nonce}\u0000${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function primaryArea(row: Pick<EntryRow, "area">): "content" | "media" | "users" {
  if (row.area === "content") return "content";
  if (row.area === "users" || row.area === "flag") return "users";
  return "media";
}

/** Runs the check pass, the import and the relink pass of the jobs, entry by entry, through the derived pipelines. */
export function createScheduler(config: TransferConfig, deps: SchedulerDeps, info: { remapped: () => ReadonlySet<string> }) {
  const { db, blobs, events, now } = deps;
  const routes = new Map(config.routes.map((route) => [route.pipeline, route]));
  const routeOf = (kind: RouteKind, collection?: string | null): TransferRoute | undefined => config.routes.find((route) => route.kind === kind && route.collection === (collection ?? undefined));
  const relinkRoute = (row: Pick<EntryRow, "collection">): string | null => (routeOf("update", row.collection) ?? routeOf("set", row.collection))?.pipeline ?? null;
  const stuckMs = config.stuckAfterSeconds * 1000;
  let stopped = false;
  const pending = new Set<Promise<unknown>>();
  let running: Promise<void> | null = null;
  let again = false;
  const reported = new Map<string, TransferReportLine[]>();

  const settle = async (row: EntryRow, patch: Partial<EntryRow>): Promise<KestrelError | null> => {
    const updated = await db.updateOne<EntryRow>(ENTRIES, row.id, { ...patch, updatedAt: now() });
    return isErr(updated) ? updated.error : null;
  };

  const entriesOf = async (row: EntryRow): Promise<Result<EntryRow[], KestrelError>> => {
    const area = primaryArea(row);
    const filter = { jobId: row.jobId, area, ...(area === "content" ? { collection: row.collection } : {}), sourceId: row.sourceId };
    const found = await db.findMany<EntryRow>(ENTRIES, filter, { sort: { n: "asc" } });
    return isErr(found) ? found : ok(found.value.items);
  };

  const idOf = (job: JobRow, primary: EntryRow | null, sourceId: string, key: string, pass: Pass): string => {
    const existing = pass === "check" ? undefined : primary?.check?.existingId;
    if (existing !== undefined) return existing;
    return job.mode === "migration" ? sourceId : derivedId(job.nonce ?? job.id, key);
  };

  const targetOf = (job: JobRow, row: EntryRow, primary: EntryRow | null, pass: Pass): string | null => {
    if (row.sourceId === null) return null;
    const key = targetKey({ area: primaryArea(row), collection: row.collection, sourceId: row.sourceId }) ?? row.sourceId;
    return idOf(job, primary, row.sourceId, key, pass);
  };

  const remapOf = async (job: JobRow, refs: readonly FoundRef[]): Promise<Result<Record<string, string>, KestrelError>> => {
    const ids: Record<string, string> = {};
    const byTarget = new Map<string, Set<string>>();
    for (const ref of refs) byTarget.set(ref.target, (byTarget.get(ref.target) ?? new Set()).add(ref.id));
    for (const [target, sourceIds] of byTarget) {
      const area = target === "media" ? "media" : "content";
      const found = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, area, ...(area === "content" ? { collection: target } : {}), sourceId: { in: [...sourceIds] } }, { sort: { n: "asc" } });
      if (isErr(found)) return found;
      const seen = new Set<string>();
      for (const row of found.value.items) {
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
      await events.emit(scheduledEvent(pipeline), { jobId: job.id, entry: row.n, pass, nonce: job.nonce, generation, coalesceKey: `transfer:${job.id}:${row.n}:${pass}:${generation}` });
    } catch (error) {
      deps.logger?.error("transfer/default: raising an entry failed; transfer.advance raises it again after stuckAfterSeconds", { jobId: job.id, entry: row.n, error: error instanceof Error ? error.message : String(error) });
    }
  };

  const raise = async (job: JobRow, row: EntryRow, route: string, pass: Pass): Promise<KestrelError | null> => {
    const generation = row.generation + 1;
    const claimed = await db.updateMany<EntryRow>(ENTRIES, { id: row.id, state: row.state, generation: row.generation }, { state: "scheduled", pass, ...(pass === "check" ? { route } : {}), generation, updatedAt: now() });
    if (isErr(claimed)) return claimed.error;
    if (claimed.value === 1) await emit(job, row, route, pass, generation);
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
      const earlier = await db.count(ENTRIES, { jobId: job.id, area: "content", collection: row.collection, sourceId: row.sourceId, n: { lt: row.n } });
      if (isErr(earlier)) return earlier;
      route = routeOf(earlier.value === 0 ? "create" : "update", row.collection);
    }
    if (route === undefined) return ok("no-route");
    if (job.mode === "import" && !info.remapped().has(row.collection)) return ok("references-not-rewritten");
    return ok(route);
  };

  const raiseChecks = async (job: JobRow): Promise<Result<number, KestrelError>> => {
    const batch = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, state: "staged" }, { sort: { n: "asc" }, limit: config.raiseBatch });
    if (isErr(batch)) return batch;
    for (const row of batch.value.items) {
      if (stopped) break;
      const route = await checkRoute(job, row);
      if (isErr(route)) return route;
      const failed = typeof route.value === "string" ? await settle(row, { state: "settled", pass: "check", check: { status: "invalid", reason: route.value } }) : await raise(job, row, route.value.pipeline, "check");
      if (failed !== null) return err(failed);
    }
    return ok(batch.value.items.length);
  };

  const busy = async (job: JobRow, phase: Phase): Promise<Result<boolean, KestrelError>> => {
    const claimed = await db.updateMany<JobRow>(JOBS, { id: job.id, phase, busyAt: { lt: now() - stuckMs } }, { busyAt: now() });
    return isErr(claimed) ? claimed : ok(claimed.value === 1);
  };

  const finishCheck = async (job: JobRow): Promise<KestrelError | null> => {
    const claimed = await busy(job, "checking");
    if (isErr(claimed)) return claimed.error;
    if (!claimed.value) return null;
    const rows = await compactRows(db, job, false);
    if (isErr(rows)) return rows.error;
    const stored = await storedKeys(deps, outsideRefs(rows.value));
    if (isErr(stored)) return stored.error;
    const canRelink = (collection: string): boolean => routeOf("update", collection) !== undefined || routeOf("set", collection) !== undefined;
    const changed = completeChecks(rows.value, stored.value, canRelink);
    const marked = omittedFields(job.manifest, job.omitHiddenBlockFields ?? null);
    const hidden = await storedHiddenBlocks(deps.content, rows.value, (row) => changed.get(row.n) ?? row.check, marked);
    if (isErr(hidden)) return hidden.error;
    const hiddenBlocks: Record<string, number> | null = marked.size === 0 ? null : Object.fromEntries([...marked.keys()].map((collection) => [collection, 0]));
    for (const row of rows.value) {
      const counts = hidden.value.get(row.n);
      const check = changed.get(row.n) ?? row.check;
      if (counts === undefined || check === null || hiddenBlocks === null || row.collection === null) continue;
      changed.set(row.n, { ...check, hiddenBlocks: counts });
      hiddenBlocks[row.collection] = (hiddenBlocks[row.collection] ?? 0) + 1;
    }
    for (const [n, check] of holdSharedOffline(rows.value.map((row) => ({ ...row, check: changed.get(row.n) ?? row.check })))) changed.set(n, check);
    for (const row of rows.value) {
      const check = changed.get(row.n);
      if (check === undefined) continue;
      const updated = await db.updateOne<EntryRow>(ENTRIES, row.id, { check, updatedAt: now() });
      if (isErr(updated)) return updated.error;
    }
    const overwrite = planOverwrite(rows.value.map((row) => ({ ...row, check: changed.get(row.n) ?? row.check })), config.routes);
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
        const updated = await db.updateMany<EntryRow>(ENTRIES, { id: { in: part } }, { overwrite: plan, updatedAt: now() });
        if (isErr(updated)) return updated.error;
      }
    }
    const summary = summarize(rows.value.map((row) => ({ area: row.area, collection: row.collection, value: (changed.get(row.n) ?? row.check)?.status ?? "invalid" })));
    const done = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: "checking" }, { phase: "checked", summary, hiddenBlocks, overwrite: overwrite.summary, broken: overwrite.broken, incomplete: overwrite.incomplete, busyAt: 0, updatedAt: now() });
    return isErr(done) ? done.error : null;
  };

  const apply = async (job: JobRow, rows: ReadonlyArray<{ id: string; n: number }>, decisions: ReadonlyMap<number, Decision>, parents: ReadonlyMap<number, number>): Promise<KestrelError | null> => {
    const groups = new Map<string, { patch: Partial<EntryRow>; ids: string[] }>();
    for (const row of rows) {
      const decision = decisions.get(row.n);
      if (decision === undefined) continue;
      const parent = parents.get(row.n) ?? null;
      const patch: Partial<EntryRow> = decision.run
        ? { state: "pending", pass: "import", route: decision.route, wave: decision.wave, defer: decision.defer ?? null, relink: (decision.defer ?? []).length > 0, parent, outcome: null, reason: null, attempts: 0 }
        : { state: "settled", pass: "import", outcome: decision.outcome, reason: decision.reason ?? null, parent };
      const key = JSON.stringify(patch);
      const group = groups.get(key) ?? { patch, ids: [] };
      group.ids.push(row.id);
      groups.set(key, group);
    }
    for (const { patch, ids } of groups.values()) {
      for (const part of chunks(ids)) {
        const updated = await db.updateMany<EntryRow>(ENTRIES, { id: { in: part } }, { ...patch, updatedAt: now() });
        if (isErr(updated)) return updated.error;
      }
    }
    return null;
  };

  const plan = async (job: JobRow): Promise<KestrelError | null> => {
    const claimed = await busy(job, "importing");
    if (isErr(claimed)) return claimed.error;
    if (!claimed.value) return null;
    const removed = await db.deleteMany(ENTRIES, { jobId: job.id, area: { in: ["details", "flag"] } });
    if (isErr(removed)) return removed.error;
    const rows = await compactRows(db, job, true);
    if (isErr(rows)) return rows.error;
    const { decisions, added } = planImport(rows.value, config.routes, { conflictMode: job.conflictMode ?? "skip", includeBroken: job.includeBroken, removeHiddenBlocks: job.removeHiddenBlocks });
    const parents = new Map<number, number>();
    const firsts = new Map<string, number>();
    for (const row of rows.value) {
      const key = row.area === "framing" ? `media:${row.sourceId ?? ""}` : row.area === "content" ? `${row.collection ?? ""}:${row.sourceId ?? ""}` : null;
      if (key === null) continue;
      const first = firsts.get(key);
      if (first === undefined && row.area === "content") firsts.set(key, row.n);
      else if (first !== undefined) parents.set(row.n, first);
    }
    for (const row of rows.value) if (row.area === "media") firsts.set(`media:${row.sourceId ?? ""}`, row.n);
    for (const row of rows.value) if (row.area === "framing") parents.set(row.n, firsts.get(`media:${row.sourceId ?? ""}`) ?? -1);
    const next = rows.value.reduce((max, row) => Math.max(max, row.n), -1) + 1;
    const extra = added.map((row, index): Omit<EntryRow, "id"> => ({ jobId: job.id, n: next + index, area: row.area, collection: null, locale: row.locale, sourceId: row.sourceId, file: null, data: row.data, state: "staged", ...UNSCHEDULED, passes: [], updatedAt: now() }));
    for (const part of chunks(extra)) {
      const created = await db.createMany(ENTRIES, part);
      if (isErr(created)) return created.error;
    }
    const all = new Map(decisions);
    added.forEach((row, index) => {
      all.set(next + index, row.decision);
      parents.set(next + index, row.parent);
    });
    const ids = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, area: { in: ["details", "flag"] } });
    if (isErr(ids)) return ids.error;
    const failed = await apply(job, [...rows.value, ...ids.value.items], all, parents);
    if (failed !== null) return failed;
    const waves = [...new Set([...all.values()].flatMap((decision) => (decision.run ? [decision.wave] : [])))].sort((a, b) => a - b);
    const done = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: "importing" }, { planned: true, wave: waves[0] ?? null, waves, busyAt: 0, updatedAt: now() });
    return isErr(done) ? done.error : null;
  };

  const finish = async (job: JobRow, from: Phase): Promise<KestrelError | null> => {
    const rows = await compactRows(db, job, false);
    if (isErr(rows)) return rows.error;
    const summary = summarize(rows.value.map((row) => ({ area: row.area, collection: row.collection, value: row.outcome ?? "skipped" })));
    const at = now();
    const done = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: from }, { phase: "finished", summary, finishedAt: at, expiresAt: at + config.jobRetentionDays * DAY_MS, updatedAt: at });
    if (isErr(done)) return done.error;
    if (done.value === 1) {
      try {
        await events.emit("transfer.finished", { jobId: job.id, userId: job.userId, kind: "import", counts: summary, failed: failedEntries(summary) });
      } catch (error) {
        deps.logger?.error("transfer/default: transfer.finished could not be raised", { jobId: job.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return null;
  };

  const release = async (job: JobRow): Promise<KestrelError | null> => {
    const stale = now() - stuckMs;
    const stuck = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, state: { in: ["running", "scheduled", "retrying"] }, updatedAt: { lt: stale } }, { limit: config.raiseBatch });
    if (isErr(stuck)) return stuck.error;
    for (const row of stuck.value.items) {
      const spent = row.state !== "scheduled" && row.attempts >= config.maxAttempts;
      const patch: Partial<EntryRow> =
        row.state === "retrying" || spent
          ? { state: "settled", outcome: row.pass === "check" ? null : "failed", ...(row.pass === "check" ? { check: { status: "invalid", reason: "no-outcome", ...(row.failure === null ? {} : { failure: row.failure }) } } : {}), failure: row.failure ?? { code: "TRANSIENT", message: "the run reported no outcome" } }
          : { state: row.pass === "check" ? "staged" : "pending", generation: row.generation + 1, runId: null };
      const updated = await db.updateMany<EntryRow>(ENTRIES, { id: row.id, state: row.state, updatedAt: row.updatedAt }, { ...patch, updatedAt: now() });
      if (isErr(updated)) return updated.error;
    }
    return null;
  };

  const parentMissing = async (job: JobRow, row: EntryRow): Promise<Result<string | null, KestrelError>> => {
    if (row.parent === null) return ok(null);
    const parent = await db.findOne<EntryRow>(ENTRIES, { jobId: job.id, n: row.parent });
    if (isErr(parent)) return parent;
    if (parent.value !== null && isStored(parent.value)) return ok(null);
    return ok(parent.value?.reason === "own-account" ? "own-account" : "parent-not-imported");
  };

  const raisePass = async (job: JobRow, pass: Pass, wave: number | null): Promise<Result<number, KestrelError>> => {
    const batch = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, state: "pending", pass, ...(wave === null ? {} : { wave }) }, { sort: { n: "asc" }, limit: config.raiseBatch });
    if (isErr(batch)) return batch;
    for (const row of batch.value.items) {
      if (stopped) break;
      const missing = await parentMissing(job, row);
      if (isErr(missing)) return missing;
      const route = pass === "relink" ? relinkRoute(row) : row.route;
      const failed = missing.value !== null ? await settle(row, { state: "settled", outcome: "skipped", reason: missing.value }) : route === null ? await settle(row, { state: "settled", outcome: "skipped", reason: "no-route" }) : await raise(job, row, route, pass);
      if (failed !== null) return err(failed);
    }
    return ok(batch.value.items.length);
  };

  const active = async (job: JobRow, filter: Record<string, unknown>): Promise<Result<number, KestrelError>> => db.count(ENTRIES, { jobId: job.id, state: { in: ACTIVE }, ...filter });

  const startRelink = async (job: JobRow): Promise<Result<number, KestrelError>> => {
    const moved = await db.updateMany<EntryRow>(ENTRIES, { jobId: job.id, relink: true, outcome: "deferred" }, { state: "pending", pass: "relink", attempts: 0, updatedAt: now() });
    if (isErr(moved)) return moved;
    const pending = await db.count(ENTRIES, { jobId: job.id, state: "pending", pass: "relink" });
    return pending;
  };

  const holdUnlinked = async (job: JobRow): Promise<KestrelError | null> => {
    const rows = await compactRows(db, job, false);
    if (isErr(rows)) return rows.error;
    const landed = new Set(rows.value.filter((row) => row.outcome !== null && LANDED.includes(row.outcome)).map(targetKey));
    for (const row of rows.value) {
      if (row.outcome !== "deferred") continue;
      const entry = await db.findOne<EntryRow>(ENTRIES, { id: row.id });
      if (isErr(entry)) return entry.error;
      const fields = new Set(entry.value?.defer ?? []);
      if (!(row.check?.refs ?? []).some((ref) => fields.has(ref.field) && !landed.has(`${ref.target}:${ref.id}`))) continue;
      const held = await db.updateMany<EntryRow>(ENTRIES, { id: row.id, outcome: "deferred" }, { relink: false, reason: "relink-not-run", updatedAt: now() });
      if (isErr(held)) return held.error;
    }
    return null;
  };

  const endImport = async (job: JobRow): Promise<KestrelError | null> => {
    const held = await holdUnlinked(job);
    if (held !== null) return held;
    const relink = await startRelink(job);
    if (isErr(relink)) return relink.error;
    if (relink.value === 0) return finish(job, "importing");
    const moved = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: "importing" }, { phase: "relinking", wave: null, updatedAt: now() });
    return isErr(moved) ? moved.error : null;
  };

  const advanceJob = async (job: JobRow): Promise<KestrelError | null> => {
    const released = await release(job);
    if (released !== null) return released;
    if (job.phase === "checking") {
      const raised = await raiseChecks(job);
      if (isErr(raised)) return raised.error;
      if (raised.value > 0) return null;
      const left = await active(job, {});
      if (isErr(left)) return left.error;
      return left.value === 0 ? finishCheck(job) : null;
    }
    if (job.phase === "importing") {
      if (!job.planned) return plan(job);
      if (job.conflictMode === "stop") {
        const failed = await db.count(ENTRIES, { jobId: job.id, outcome: "failed" });
        if (isErr(failed)) return failed.error;
        if (failed.value > 0) {
          const stoppedRows = await db.updateMany<EntryRow>(ENTRIES, { jobId: job.id, state: "pending" }, { state: "settled", outcome: "skipped", reason: "stopped", updatedAt: now() });
          if (isErr(stoppedRows)) return stoppedRows.error;
          const left = await active(job, {});
          if (isErr(left)) return left.error;
          return left.value === 0 ? endImport(job) : null;
        }
      }
      if (job.wave !== null) {
        const raised = await raisePass(job, "import", job.wave);
        if (isErr(raised)) return raised.error;
        if (raised.value > 0) return null;
        const left = await active(job, { pass: "import", wave: job.wave });
        if (isErr(left)) return left.error;
        if (left.value > 0) return null;
      }
      const next = await db.findMany<EntryRow>(ENTRIES, { jobId: job.id, state: "pending", pass: "import" }, { sort: { wave: "asc" }, limit: 1 });
      if (isErr(next)) return next.error;
      const wave = next.value.items[0]?.wave ?? null;
      if (wave !== null) {
        const moved = await db.updateMany<JobRow>(JOBS, { id: job.id, phase: "importing" }, { wave, updatedAt: now() });
        return isErr(moved) ? moved.error : null;
      }
      const left = await active(job, {});
      if (isErr(left)) return left.error;
      return left.value > 0 ? null : endImport(job);
    }
    if (job.phase === "relinking") {
      const raised = await raisePass(job, "relink", null);
      if (isErr(raised)) return raised.error;
      if (raised.value > 0) return null;
      const left = await active(job, {});
      if (isErr(left)) return left.error;
      return left.value === 0 ? finish(job, "relinking") : null;
    }
    return null;
  };

  const advanceAll = async (): Promise<Result<{ jobs: number }, KestrelError>> => {
    const jobs = await db.findMany<JobRow>(JOBS, { phase: { in: ["checking", "importing", "relinking"] } }, { sort: { updatedAt: "asc" }, limit: 20 });
    if (isErr(jobs)) return jobs;
    for (const job of jobs.value.items) {
      if (stopped) break;
      const failed = await advanceJob(job);
      if (failed !== null) return err(failed);
    }
    return ok({ jobs: jobs.value.items.length });
  };

  const advance = async (): Promise<Result<{ jobs: number }, KestrelError>> => {
    if (running !== null) {
      again = true;
      await running;
      return ok({ jobs: 0 });
    }
    let result: Result<{ jobs: number }, KestrelError> = ok({ jobs: 0 });
    running = (async () => {
      do {
        again = false;
        result = await advanceAll();
      } while (again && !stopped && !isErr(result));
    })();
    try {
      await running;
    } finally {
      running = null;
    }
    return result;
  };

  const nudge = (): void => {
    if (stopped) return;
    setImmediate(() => {
      if (stopped) return;
      const failed = failureLine(deps.logger, "transfer/default: advancing the jobs failed; the next transfer.advance tries again");
      const advancing = advance().then((result) => {
        if (isErr(result)) failed(result.error);
      }, failed);
      pending.add(advancing);
      void advancing.finally(() => pending.delete(advancing));
    });
  };

  const recordEnd = async (event: RunEndEvent, lines: TransferReportLine[]): Promise<KestrelError | null> => {
    const found = await db.findOne<EntryRow>(ENTRIES, { runId: event.runId, state: "running" });
    if (isErr(found)) return found.error;
    const row = found.value;
    if (row === null) return null;
    const route = row.route === null ? undefined : routes.get(row.route);
    const fields = event.details?.fields;
    const reason = event.details?.reason;
    const existingId = event.details?.existingId;
    const fail: EntryFailure = { code: event.code ?? String(event.status), ...(typeof reason === "string" ? { reason } : {}), ...(event.step === undefined ? {} : { step: event.step }), ...(event.message === undefined ? {} : { message: event.message }), ...(fields === undefined ? {} : { fields }) };
    const retryable = event.retryable === true || (route?.kind === "framing" && event.status === 404);
    const written: Outcome = route !== undefined && (CREATES.includes(route.kind) || (route.kind === "set" && row.check?.status === "new")) ? "created" : "updated";
    const passes: Pass[] = [...row.passes, row.pass ?? "import"];
    const refused = refusedGaps(event.details);
    let patch: Partial<EntryRow>;
    if (event.status < 400) {
      patch = row.pass === "check" ? { state: "settled", check: row.check ?? { status: "new" }, failure: null } : { state: "settled", outcome: row.pass === "import" && row.relink ? "deferred" : written, failure: null, passes, ...withLines(row.notes, lines) };
    } else if (row.pass === "import" && route !== undefined && CREATES.includes(route.kind) && row.claims > 1 && event.status === 409 && event.details?.reason === "exists") {
      const job = await db.findOne<JobRow>(JOBS, { id: row.jobId });
      if (isErr(job)) return job.error;
      patch = { state: "settled", outcome: row.relink ? "deferred" : "created", reason: job.value?.mode === "migration" ? "exists-possibly-written-by-this-job" : "written-before-lost-outcome", failure: null, passes, ...withLines(row.notes, lines) };
    } else if (row.pass === "import" && refused !== null) {
      patch = { state: "settled", outcome: "skipped", reason: INCOMPLETE, check: { ...(row.check ?? { status: "new" }), incomplete: refused }, failure: null, passes };
    } else if (retryable && row.attempts < config.maxAttempts) {
      patch = { state: "retrying", failure: fail };
    } else if (row.pass === "check") {
      patch = { state: "settled", check: { status: "invalid", reason: "check-failed", failure: fail, ...(typeof existingId === "string" ? { existingId } : {}) }, failure: fail };
    } else {
      patch = { state: "settled", outcome: "failed", failure: fail, passes };
    }
    const updated = await db.updateMany<EntryRow>(ENTRIES, { id: row.id, runId: event.runId, state: "running" }, { ...patch, updatedAt: now() });
    if (isErr(updated)) return updated.error;
    if (deps.content === undefined || row.area !== "content" || (row.parent === null && row.notes === null) || row.pass === "check" || event.status >= 400) return null;
    const entries = await entriesOf(row);
    const settled = isErr(entries) ? entries : await dropSettledNotes(db, deps.content, entries.value);
    return isErr(settled) ? settled.error : null;
  };

  return {
    advance,
    nudge,

    stop(): void {
      stopped = true;
    },

    /** Resolves once no recording of a run's end and no advance is under way any more. */
    async idle(): Promise<void> {
      while (pending.size > 0 || running !== null) await Promise.allSettled([...pending, ...(running === null ? [] : [running])]);
    },

    /** Records the end of a run of an entry: only the run that holds the entry's claim counts. */
    runEnded(event: RunEndEvent): void {
      const lines = reported.get(event.runId) ?? [];
      reported.delete(event.runId);
      if (stopped || event.trigger.kind !== "event" || !event.trigger.name.startsWith("transfer.") || !event.trigger.name.endsWith(".scheduled")) return;
      const failed = failureLine(deps.logger, "transfer/default: recording the end of an entry's run failed; transfer.advance retries the entry after stuckAfterSeconds", event);
      const recording = recordEnd(event, lines).then((refused) => (refused === null ? undefined : failed(refused)), failed).then(nudge);
      pending.add(recording);
      void recording.finally(() => pending.delete(recording));
    },

    /** Writes the verdict of the check steps on the entry the run `runId` holds. */
    async recordCheck(runId: string, found: { check?: ImportCheck | undefined; refs?: FoundRef[] | undefined; gaps?: ImportGaps | undefined }): Promise<Result<void, KestrelError>> {
      const verdict: EntryCheck = { ...(found.check ?? { status: "new" }), refs: found.refs ?? [], ...(found.gaps === undefined ? {} : { incomplete: found.gaps }) };
      const updated = await db.updateMany<EntryRow>(ENTRIES, { runId, state: "running", pass: "check" }, { check: verdict, updatedAt: now() });
      if (isErr(updated)) return updated;
      return updated.value === 1 ? ok(undefined) : err(failure("CONFLICT", "transfer/default: the run holds no entry of a check pass"));
    },

    /** Loads the entry an event of this module names, claims it for the run and returns what the run's context gets; `null` ends the run at once. */
    async load(routeName: string, trigger: Trigger, data: Record<string, unknown>, runId: string): Promise<Result<LoadedEntry | { skipped: string }, KestrelError>> {
      const route = routes.get(routeName);
      const forged = (why: string) => err(failure("FORBIDDEN", `transfer.loadEntry: ${why}`));
      if (route === undefined) return forged(`no route ${routeName}`);
      if (trigger.kind !== "event") return forged(`runs on its own events only, not on ${trigger.kind}`);
      const isCheck = trigger.name === scheduledEvent(checkPipelineOf(route.pipeline));
      if (!isCheck && trigger.name !== scheduledEvent(route.pipeline)) return forged(`the event ${trigger.name} is not this route's`);
      const event = eventData(data);
      if (event === null || (event.pass === "check") !== isCheck) return forged("the event carries no entry of a job");
      const job = await db.findOne<JobRow>(JOBS, { id: event.jobId });
      if (isErr(job)) return job;
      if (job.value === null || job.value.nonce !== event.nonce) return forged("no such job");
      if (job.value.phase === "cancelled") return ok({ skipped: "cancelled" });
      const found = await db.findOne<EntryRow>(ENTRIES, { jobId: event.jobId, n: event.entry });
      if (isErr(found)) return found;
      const row = found.value;
      const expectedRoute = row === null ? null : event.pass === "relink" ? relinkRoute(row) : row.route;
      if (row === null || row.pass !== event.pass || expectedRoute !== route.pipeline) return forged("the entry is not scheduled for this pass");
      if (row.state === "settled") return ok({ skipped: "settled" });
      const expected: Record<Pass, Phase> = { check: "checking", import: "importing", relink: "relinking" };
      if (job.value.phase !== expected[event.pass]) return forged(`the job is not in its ${event.pass} pass`);
      if (row.state === "retrying" && row.attempts >= config.maxAttempts) {
        const spent = await settle(row, { state: "settled", ...(event.pass === "check" ? { check: { status: "invalid", reason: "attempts" } } : { outcome: "failed" }) });
        return spent === null ? ok({ skipped: "attempts" }) : err(spent);
      }
      const entries = await entriesOf(row);
      if (isErr(entries)) return entries;
      const target = targetOf(job.value, row, entries.value[0] ?? null, event.pass);
      const claimed = await db.updateMany<EntryRow>(ENTRIES, { id: row.id, state: { in: ["scheduled", "retrying"] }, generation: event.generation, attempts: row.attempts }, { state: "running", runId, claimedAt: now(), attempts: row.attempts + 1, claims: row.claims + (event.pass === "import" ? 1 : 0), targetId: target, updatedAt: now() });
      if (isErr(claimed)) return claimed;
      if (claimed.value !== 1) return ok({ skipped: "claimed by another run" });
      if ((route.kind === "updateUser" || route.kind === "activateUser" || route.kind === "deactivateUser") && target === job.value.userId) {
        const own = await settle(row, { state: "settled", outcome: "skipped", reason: "own-account" });
        return own === null ? ok({ skipped: "own-account" }) : err(own);
      }
      const snapshot = job.value.omitHiddenBlockFields ?? null;
      const dropped = row.area === "content" && row.collection !== null && snapshot !== null && Object.hasOwn(snapshot, row.collection) ? snapshot[row.collection] : undefined;
      const request = await requestOf(blobs, route, dropped === undefined ? row : { ...row, data: omitHiddenBlocksIn(row.data, dropped) }, target);
      if (isErr(request)) return request;
      let ids: Record<string, string> = {};
      if (event.pass !== "check" && CONTENT_KINDS.includes(route.kind)) {
        const mapped = await remapOf(job.value, row.check?.refs ?? []);
        if (isErr(mapped)) return mapped;
        ids = mapped.value;
      }
      const defer = event.pass === "import" && row.defer !== null && row.defer.length > 0 ? { defer: row.defer } : {};
      const report = (line: TransferReportLine) => {
        reported.set(runId, [...(reported.get(runId) ?? []), line]);
      };
      return ok({ actor: { userId: job.value.userId }, transferJob: { mode: job.value.mode ?? "import", report }, ...request.value, remap: { ids, ...defer }, ...(row.area === "content" ? { importedDocument: documentOf(row, entries.value) } : {}) });
    },
  };
}

/** The scheduler {@link createScheduler} builds. */
export type Scheduler = ReturnType<typeof createScheduler>;
