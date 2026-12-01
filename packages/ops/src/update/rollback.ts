import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { acceptSeal, createBackup, readManifest, readSeal } from "../backup.ts";
import { messageOf, recordQuietly, startTarget, stopTarget } from "../context.ts";
import { OpsError } from "../errors.ts";
import { fromJsonl, hex, keys, parseJsonOrNull, type BlobEntry, type DerivedEntry, type Manifest, type SealState, type SiteEntry } from "../layout.ts";
import { buildDatabase, completeGeneration, listGenerations, markerKey, promote, readAcknowledgement, stableGenerations, type Promoted } from "../replica.ts";
import { downloadDb, restoreDelivery, restoreOriginals } from "../restore.ts";
import { appClock, checkClockForPromotion, type ServerClock } from "../serverTime.ts";
import { deleteSessions, hasAccessChanges, lossReport, sha256, type LossReport } from "../sqlite.ts";
import { stableList, type ObjectInfo } from "../store.ts";
import { releaseUpdatePin } from "./cleanup.ts";
import { holdsUpdatePin } from "./savedCode.ts";
import { continueJournal, listUpdateRuns, readUpdateRun, reportOf, ROLLBACK_GUARD_STEP } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { reportedVersions, runtimeOf } from "./plan.ts";
import { stoppedAfterRollback } from "./status.ts";
import type { ConfigurationRestore, RecordedConfiguration } from "./target.ts";
import { OPEN_STATES, UPDATE_EXIT, type DerivedReport, type RollbackReason, type RollbackResult, type RollbackStep, type UpdateContext, type UpdateExitCode, type UpdateOutcome, type UpdateRecord, type UpdateRun, type UpdateRunState } from "./types.ts";
import { fixedLines, fixedText, literal } from "../redact.ts";

/** The table a rollback adds to the database it promotes for a release before 6, holding one marker row per rollback. */
export const PROVENANCE_TABLE = "kestrel_ops_provenance";

const DELIVERY_PASSES = 5;

type RollbackJournalStep = RollbackStep | "rollback" | "unpin";

const record = (ctx: UpdateContext, step: RollbackJournalStep, state: UpdateRecord["state"], data: Record<string, unknown> = {}): Promise<void> => ctx.journal.record(step, state, data);

const recordFailure = (ctx: UpdateContext, step: RollbackJournalStep, data: Record<string, unknown>): Promise<void> => recordQuietly(ctx, step, "failed", data);

const sleepOf = (ctx: UpdateContext): ((ms: number) => Promise<void>) => ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

async function jsonl<T>(ctx: UpdateContext, key: string): Promise<T[]> {
  const data = await ctx.backups.get(ctx.location + key);
  if (data === null) throw new OpsError(`${key} is missing`, 1, key);
  return boundaryCast<T[]>(fromJsonl(data), "json");
}

function isRecordedConfiguration(value: unknown): value is RecordedConfiguration {
  return typeof value === "object" && value !== null && Reflect.get(value, "schema") === "kestrel-ops/configuration@1" && typeof Reflect.get(value, "env") === "object" && typeof Reflect.get(value, "salt") === "string";
}

async function recordedConfiguration(ctx: UpdateContext, runId: string): Promise<RecordedConfiguration | null> {
  const data = await ctx.backups.get(ctx.location + updateKeys.configuration(ctx.envName, runId));
  const value: unknown = data === null ? null : parseJsonOrNull(data);
  if (data !== null && !isRecordedConfiguration(value)) throw new OpsError(fixedText`the recorded configuration of run ${literal(runId)} cannot be read`, 1, "configuration.json");
  return isRecordedConfiguration(value) ? value : null;
}

function writeMarker(file: string, nonce: string, runId: string, at: number): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS "${PROVENANCE_TABLE}" ("nonce" TEXT PRIMARY KEY, "run" TEXT NOT NULL, "at" REAL NOT NULL)`);
    db.prepare(`INSERT INTO "${PROVENANCE_TABLE}" ("nonce", "run", "at") VALUES (?, ?, ?)`).run(nonce, runId, at);
  } finally {
    db.close();
  }
}

function holdsMarker(file: string, nonce: string): boolean {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(PROVENANCE_TABLE) === undefined) return false;
    return db.prepare(`SELECT 1 FROM "${PROVENANCE_TABLE}" WHERE "nonce" = ?`).get(nonce) !== undefined;
  } finally {
    db.close();
  }
}

async function waitUntilStartable(ctx: UpdateContext, at: number, clock: ServerClock): Promise<void> {
  const sleep = sleepOf(ctx);
  const behind = (): number => at + 1000 - Math.min(clock.now(), ctx.clock());
  while (behind() > 0) await sleep(Math.min(1000, behind()));
}

async function holdsEntry(ctx: UpdateContext, info: ObjectInfo, entry: SiteEntry): Promise<boolean> {
  if (info.size !== entry.size) return false;
  if (info.etag === entry.etag || info.etag === entry.objectEtag) return true;
  const live = await ctx.app.get(info.key);
  const copy = await ctx.backups.get(ctx.location + entry.object);
  return live !== null && copy !== null && sha256(live) === sha256(copy);
}

async function replaceDelivery(ctx: UpdateContext, site: readonly SiteEntry[], clock: ServerClock): Promise<RollbackResult["delivery"]> {
  const written = new Set<string>();
  const removed = new Set<string>();
  const wanted = new Map(site.map((entry) => [entry.key, entry]));
  for (let pass = 1; ; pass++) {
    const startedAt = clock.now();
    const done = await restoreDelivery(ctx, site, false);
    done.written.forEach((key) => written.add(key));
    done.removed.forEach((key) => removed.add(key));
    const live = await stableList(ctx.app, ctx.env.app.deliveryPrefix, ctx.poll);
    const stray: string[] = [];
    for (const info of live) {
      const entry = wanted.get(info.key);
      if (entry === undefined || (info.lastModified >= startedAt - 1000 && !(await holdsEntry(ctx, info, entry))) || info.size !== entry.size) stray.push(info.key);
    }
    const listed = new Set(live.map((info) => info.key));
    stray.push(...site.filter((entry) => !listed.has(entry.key)).map((entry) => entry.key));
    if (stray.length === 0) return { written: [...written].sort(), removed: [...removed].sort(), relisted: pass };
    if (pass >= DELIVERY_PASSES) throw new OpsError(`the delivery prefix ${ctx.env.app.deliveryPrefix} still changed after ${pass} replacements (${stray.slice(0, 5).join(", ")}): a render keeps writing; check that no instance of the app runs`, 1, ctx.env.app.deliveryPrefix);
    ctx.out.warn(`${stray.length} key(s) under ${ctx.env.app.deliveryPrefix} changed while it was replaced, such as ${stray[0] ?? ""}; replacing it again`);
    await sleepOf(ctx)(ctx.poll.delayMs ?? 1000);
  }
}

const DERIVED_SAMPLE = 20;

async function compareDerived(ctx: UpdateContext, backupId: string): Promise<RollbackResult["derived"]> {
  const recorded = new Map((await jsonl<DerivedEntry>(ctx, keys.derived(backupId))).map((entry) => [entry.key, entry]));
  const added = new Set<string>();
  const changed = new Set<string>();
  const seen = new Set<string>();
  for (const prefix of ctx.env.app.derivedPrefixes) {
    for (const info of await stableList(ctx.app, prefix, ctx.poll)) {
      seen.add(info.key);
      const entry = recorded.get(info.key);
      if (entry === undefined) added.add(info.key);
      else if (entry.etag !== info.etag || entry.size !== info.size) changed.add(info.key);
    }
  }
  const missing = [...recorded.keys()].filter((key) => !seen.has(key));
  return { added: [...added].sort(), changed: [...changed].sort(), missing: missing.sort() };
}

function derivedRecord(derived: RollbackResult["derived"]): DerivedReport {
  return { added: derived.added.length, changed: derived.changed.length, missing: derived.missing.length, keys: { added: derived.added.slice(0, DERIVED_SAMPLE), changed: derived.changed.slice(0, DERIVED_SAMPLE), missing: derived.missing.slice(0, DERIVED_SAMPLE) } };
}

const stoppedVersions = (run: UpdateRun): Readonly<Record<string, string>> | null => {
  const start = run.records.filter((r) => r.step === "start" && r.state === "started").at(-1);
  return start?.phase === "deploy" ? (run.versions?.to ?? null) : (run.versions?.from ?? null);
};

async function stopAndSeal(ctx: UpdateContext, run: UpdateRun): Promise<SealState> {
  const running = stoppedVersions(run);
  const before = await ctx.target.status();
  if (before.state !== "stopped" || before.instances > 0) {
    const stop = await stopTarget(ctx);
    const seal = await ctx.steps.waitForSeal(ctx, stop.stoppedAt, running).catch((cause: unknown) => {
      ctx.out.warn(`the stopped replica could not be read: ${messageOf(cause)}`);
      return null;
    });
    await record(ctx, "seal", "done", seal === null ? { state: "unreadable" } : { state: seal.state, generation: seal.generation });
    return seal?.state ?? "unreadable";
  }
  await record(ctx, "stop", "skipped", { reason: "the app is stopped" });
  const seal = await readSeal(ctx, runtimeOf(running) ?? runtimeOf(await reportedVersions(ctx))).catch(() => null);
  const state = seal?.state ?? "unreadable";
  await record(ctx, "seal", state === "sealed" ? "skipped" : "done", seal === null ? { state } : { state, generation: seal.generation });
  return state;
}

async function restoreDroplet(ctx: UpdateContext, run: UpdateRun, recorded: RecordedConfiguration | null): Promise<boolean> {
  const wanted = run.previousDroplet ?? recorded?.droplet ?? null;
  if (wanted === null) {
    await record(ctx, "restore-droplet", "failed", { reason: "the run recorded no previous droplet" });
    ctx.out.error("the run recorded no previous droplet; the app stays stopped on the cutover state");
    return false;
  }
  if ((await ctx.target.currentDroplet()) === wanted) {
    await record(ctx, "restore-droplet", "skipped", { droplet: wanted });
    return true;
  }
  if ((await ctx.target.listDroplets()).some((d) => d.guid === wanted)) {
    await ctx.target.setDroplet(wanted);
    await record(ctx, "restore-droplet", "done", { droplet: wanted });
    return true;
  }
  const key = updateKeys.droplet(ctx.envName, run.runId, wanted);
  const bits = await ctx.backups.get(ctx.location + key);
  if (bits === null || ctx.target.restoreDroplet === undefined) {
    const reason = `droplet ${wanted} is gone and ${bits === null ? "no bits of it were saved" : "the target cannot upload droplet bits"}`;
    await record(ctx, "restore-droplet", "failed", { droplet: wanted, reason });
    ctx.out.error(`${reason}; the app stays stopped on the cutover state: deploy the previous release again and start it`);
    return false;
  }
  const file = ctx.workspace.path(`droplet-${wanted}`);
  writeFileSync(file, bits, { mode: 0o600 });
  const uploaded = await ctx.target.restoreDroplet(file);
  await ctx.target.setDroplet(uploaded);
  await record(ctx, "restore-droplet", "done", { droplet: uploaded, savedAs: key, replaces: wanted });
  return true;
}

async function firstSnapshotMarker(ctx: UpdateContext, promoted: string, nonce: string): Promise<{ generation: string; holds: boolean } | null> {
  const own = (await listGenerations(ctx.app, ctx.env.app.replicaPrefix)).find((g) => g.name > promoted && g.snapshot !== null);
  const data = own?.snapshot ? await ctx.app.get(own.snapshot.key) : null;
  if (own === undefined || data === null) return null;
  const file = ctx.workspace.path(`first-snapshot-${own.name}.db`);
  writeFileSync(file, data, { mode: 0o600 });
  return { generation: own.name, holds: holdsMarker(file, nonce) };
}

async function verifyPrevious(ctx: UpdateContext, promoted: Pick<Promoted, "generation" | "nonce">, marker: string): Promise<Record<string, unknown>> {
  const ready = await ctx.target.probeReady();
  if (ready.outcome !== "ready") throw new OpsError(`the previous release started but its readiness answers ${ready.outcome}${ready.status === null ? "" : ` (${ready.status})`}`, 1, "target");
  const sleep = sleepOf(ctx);
  const deadline = ctx.clock() + ctx.update.syncWindowSeconds * 1000;
  for (;;) {
    if ((await readAcknowledgement(ctx.app, ctx.env.app.replicaPrefix, promoted)) === "applied") return { ready: ready.status, provenance: "applied", generation: promoted.generation };
    const own = await firstSnapshotMarker(ctx, promoted.generation, marker);
    if (own?.holds === true) return { ready: ready.status, provenance: "marker", generation: promoted.generation, ownGeneration: own.generation };
    if (own !== null) throw new OpsError(fixedText`the first snapshot the previous release wrote after ${literal(promoted.generation)} does not hold the marker row of this rollback, and no applied.json acknowledges the generation: it did not start from the promoted cutover state`, 1, ctx.env.app.replicaPrefix);
    if (ctx.clock() >= deadline) break;
    await sleep(ctx.poll.delayMs ?? 1000);
  }
  throw new OpsError(fixedText`the previous release neither acknowledged generation ${literal(promoted.generation)} in applied.json nor wrote a first snapshot after it within ${ctx.update.syncWindowSeconds} s`, 1, ctx.env.app.replicaPrefix);
}

async function rollBackStopped(ctx: UpdateContext, run: UpdateRun, manifest: Manifest, progress: { started: boolean }): Promise<RollbackResult> {
  const seal = await stopAndSeal(ctx, run);

  const dbFile = ctx.workspace.path(`rollback-${hex(4)}.db`);
  await downloadDb(ctx, manifest, dbFile);
  const sessionsDeleted = deleteSessions(dbFile);
  const marker = hex(16);
  writeMarker(dbFile, marker, run.runId, ctx.clock());
  const clock = await appClock(ctx);
  const promoted = await promote({ store: ctx.app, prefix: ctx.env.app.replicaPrefix, target: ctx.target, database: dbFile, origin: { kind: "restore", source: manifest.id }, serverNow: clock.now, skewMs: clock.skewMs, clock: ctx.clock, poll: ctx.poll });
  await record(ctx, "re-promote", "done", { generation: promoted.generation, nonce: promoted.nonce, sha256: promoted.sha256, sessionsDeleted, marker });

  const blobs = await jsonl<BlobEntry>(ctx, keys.blobs(manifest.id));
  const originalsRestored = await restoreOriginals(ctx, blobs, false);
  await record(ctx, "restore-originals", "done", { restored: originalsRestored });

  const delivery = await replaceDelivery(ctx, await jsonl<SiteEntry>(ctx, keys.site(manifest.id)), clock);
  const derived = await compareDerived(ctx, manifest.id);
  await record(ctx, "restore-delivery", "done", { written: delivery.written.length, removed: delivery.removed.length, relisted: delivery.relisted, derived: derivedRecord(derived) });
  const differing = [...derived.added, ...derived.changed, ...derived.missing];
  if (differing.length > 0) ctx.out.warn(fixedText`derived keys differ from the cutover backup ${literal(manifest.id)}: ${derived.added.length} added, ${derived.changed.length} changed, ${derived.missing.length} missing, such as ${differing.slice(0, 5).join(", ")}; the release renders them again`);

  const recorded = await recordedConfiguration(ctx, run.runId);
  let configuration: ConfigurationRestore = { set: [], removed: [], unchanged: [], unrestorable: [] };
  if (recorded === null) {
    ctx.out.warn(fixedText`run ${literal(run.runId)} recorded no configuration; the app keeps its current one`);
    await record(ctx, "restore-configuration", "skipped", { reason: "no recorded configuration" });
  } else {
    configuration = await ctx.target.restoreConfiguration(recorded);
    await record(ctx, "restore-configuration", "done", { ...configuration });
    for (const name of configuration.unrestorable) ctx.out.warn(`${name} holds another value than when the update began; its old value is not known and was not restored`);
  }

  const result: RollbackResult = { ended: "stopped", generation: promoted.generation, seal, delivery, originalsRestored, configuration: { set: configuration.set, removed: configuration.removed, unrestorable: configuration.unrestorable }, derived };
  if (!(await restoreDroplet(ctx, run, recorded))) {
    await record(ctx, "start", "skipped", { reason: "no previous droplet to start" });
    await record(ctx, "rollback", "done", { ended: "stopped", generation: promoted.generation });
    return result;
  }

  await waitUntilStartable(ctx, promoted.at, clock);
  await record(ctx, "start", "started", { generation: promoted.generation });
  progress.started = true;
  await startTarget(ctx);
  try {
    await record(ctx, "rollback-verify", "done", await verifyPrevious(ctx, promoted, marker));
  } catch (error) {
    await recordFailure(ctx, "rollback-verify", { message: messageOf(error) });
    throw error;
  }
  if (await releaseUpdatePin(ctx, manifest.id, run.runId)) await record(ctx, "unpin", "done", { backupId: manifest.id });
  await record(ctx, "rollback", "done", { ended: "previous-release", generation: promoted.generation });
  return { ...result, ended: "previous-release" };
}

/**
 * Brings back the cutover state of deploy run `run`, in the order of `ROLLBACK_STEPS`, opened by a `rollback`
 * started record and closed by `rollback` done. Its first step is `checkClockForPromotion`, so on a machine whose clock
 * a promotion would refuse it changes nothing but the journal, which reads `rolling-back` for `update resume`. Then it
 * stops the app if it runs and waits for the seal after STOPPED;
 * promotes the cutover backup's database again (before any old droplet can start); copies back originals whose
 * key holds other bytes; sets the delivery prefix to the backup's and lists it again until no key is newer than the
 * start of the replacement; checks the derived prefixes against the backup's ETag listing; restores the recorded
 * configuration verbatim, without a question; makes the previous droplet current (uploading its saved bits when it
 * was deleted); starts it and verifies it: readiness, and provenance through `applied.json` for a sealing runtime or
 * through the marker row in the first snapshot of an older one. Without a previous droplet or its bits the rollback
 * ends with the app stopped on the cutover state (`ended: "stopped"`); once the previous release runs verified, the
 * run's update pin on the cutover backup is released. A run that stopped the app but has no cutover
 * backup yet promoted nothing: its rollback makes the previous droplet current, starts it on the unchanged replica and
 * checks its readiness. It refuses instead while the app's current droplet is the one the run staged, or while the
 * newest generation carries an `origin.json` of kind `upgrade` that no `applied.json` acknowledges.
 */
export async function rollback(ctx: UpdateContext, run: UpdateRun, reason: RollbackReason): Promise<RollbackResult> {
  if (run.cutoverBackup === null) {
    if (run.promoted !== null) throw new OpsError(fixedText`run ${literal(run.runId)} records a promotion but no cutover backup to roll back to`, 1, "rollback");
    return restartPrevious(ctx, run, reason);
  }
  const manifest = await readManifest(ctx, run.cutoverBackup);
  if (manifest === null) throw new OpsError(fixedText`the cutover backup ${literal(run.cutoverBackup)} of run ${literal(run.runId)} does not exist or is incomplete`, 1, run.cutoverBackup);
  await record(ctx, "rollback", "started", { phase: "rollback", reason: reason.kind, ...(reason.kind === "automatic" ? { failure: reason.failure } : {}), cutoverBackup: manifest.id });
  const progress = { started: false };
  try {
    await checkClockForPromotion(ctx);
    return await rollBackStopped(ctx, run, manifest, progress);
  } catch (error) {
    await recordFailure(ctx, "rollback", { message: messageOf(error) });
    ctx.out.error(fixedText`the rollback of run ${literal(run.runId)} did not finish: ${messageOf(error)}; ${progress.started ? literal("update resume verifies the started previous release again") : literal("update resume runs it again from its first step")}`);
    throw error;
  }
}

/** The previous release the last rollback attempt of a run started on the generation it promoted again. */
export interface StartedPrevious {
  /** The generation the attempt promoted from the cutover backup, with the nonce of its `origin.json`. */
  generation: string;
  nonce: string;
  /** The marker row the attempt wrote into the promoted database. */
  marker: string;
  /** The droplet the attempt made current, or null when it recorded none. */
  droplet: string | null;
  /** When the attempt recorded the start, by the journal's clock. */
  startedAt: number;
}

/**
 * The previous release the last rollback attempt of `run` started after it promoted the cutover state again: the
 * records after its newest `rollback` started record hold a `re-promote` done record and a `start` started record after
 * it. Null when that attempt did not get that far, or restarted the previous release without a promotion.
 */
export function startedPrevious(run: Pick<UpdateRun, "records">): StartedPrevious | null {
  const begun = run.records.map((r) => r.step === "rollback" && r.state === "started").lastIndexOf(true);
  if (begun < 0) return null;
  const attempt = run.records.slice(begun + 1);
  const promotedAt = attempt.findIndex((r) => r.step === "re-promote" && r.state === "done");
  const promoted = attempt[promotedAt];
  if (promoted === undefined) return null;
  const later = attempt.slice(promotedAt + 1);
  const start = later.find((r) => r.step === "start" && r.state === "started");
  const { generation, nonce, marker } = promoted.data;
  if (start === undefined || typeof generation !== "string" || typeof nonce !== "string" || typeof marker !== "string") return null;
  const droplet = later.filter((r) => r.step === "restore-droplet" && (r.state === "done" || r.state === "skipped")).at(-1)?.data.droplet;
  return { generation, nonce, marker, droplet: typeof droplet === "string" ? droplet : null, startedAt: start.at };
}

/**
 * How far the last rollback attempt of deploy run `run` got with the start of the previous release: `started` when the
 * platform took the start, shown by a `start` record in state `done` or `failed`, which the readiness wait following a
 * start writes; `starting` when the attempt holds only a `start` record in state `started`, so the start may have
 * failed; `none` when the attempt holds no `start` record in one of those states, or the run has no rollback attempt.
 */
export function previousReleaseStart(run: Pick<UpdateRun, "records">): "none" | "starting" | "started" {
  const begun = run.records.map((r) => r.step === "rollback" && r.state === "started").lastIndexOf(true);
  if (begun < 0) return "none";
  const starts = run.records.slice(begun + 1).filter((r) => r.step === "start");
  if (starts.some((r) => r.state === "done" || r.state === "failed")) return "started";
  return starts.some((r) => r.state === "started") ? "starting" : "none";
}

/**
 * Finishes the rollback of deploy run `run` whose last attempt already started the previous release (`started`) on
 * the generation it promoted, without promoting again: once the app runs that attempt's droplet, it waits for the
 * readiness check and verifies the release as the rollback does, then releases the run's update pin on the cutover
 * backup and records `rollback` done. Resolves to null, before it changes anything, when the app does not run that
 * droplet; throws when the verification fails.
 */
export async function finishStartedRollback(ctx: UpdateContext, run: UpdateRun, started: StartedPrevious): Promise<Pick<RollbackResult, "ended" | "generation"> | null> {
  const status = await ctx.target.status();
  if (status.state !== "started" || status.instances === 0 || started.droplet === null || (await ctx.target.currentDroplet()) !== started.droplet) return null;
  try {
    if (!(await ctx.target.waitReady(ctx.readyTimeoutMs))) throw new OpsError(`the previous release did not become ready within ${Math.round(ctx.readyTimeoutMs / 1000)} s`, 1, "target");
    await record(ctx, "rollback-verify", "done", { phase: "rollback", ...(await verifyPrevious(ctx, started, started.marker)) });
  } catch (error) {
    await recordFailure(ctx, "rollback-verify", { phase: "rollback", message: messageOf(error) });
    throw error;
  }
  if (run.cutoverBackup !== null && (await releaseUpdatePin(ctx, run.cutoverBackup, run.runId))) await record(ctx, "unpin", "done", { backupId: run.cutoverBackup });
  await record(ctx, "rollback", "done", { ended: "previous-release", generation: started.generation });
  return { ended: "previous-release", generation: started.generation };
}

async function promotedInPlace(ctx: UpdateContext, run: UpdateRun): Promise<string | null> {
  if (run.stagedDroplet !== null && (await ctx.target.currentDroplet()) === run.stagedDroplet) return fixedText`the app's current droplet is ${literal(run.stagedDroplet)}, the one run ${literal(run.runId)} staged`;
  const newest = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1);
  if (newest === undefined) return null;
  const read = async (marker: "origin" | "applied"): Promise<unknown> => {
    const data = await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, newest.name, marker));
    return data === null ? null : parseJsonOrNull(data);
  };
  const origin = await read("origin");
  const kind: unknown = typeof origin === "object" && origin !== null ? Reflect.get(origin, "kind") : null;
  if (kind === "upgrade" && (await read("applied")) === null) return `the newest generation ${newest.name} was placed by an update and no release acknowledged it`;
  return null;
}

async function restartPrevious(ctx: UpdateContext, run: UpdateRun, reason: RollbackReason): Promise<RollbackResult> {
  await record(ctx, "rollback", "started", { phase: "rollback", reason: reason.kind, ...(reason.kind === "automatic" ? { failure: reason.failure } : {}), cutoverBackup: null });
  try {
    const promoted = await promotedInPlace(ctx, run);
    if (promoted !== null) throw new OpsError(fixedText`run ${literal(run.runId)} shows no cutover backup, but ${promoted}; the previous release does not start on it. Once the journal lists the cutover backup, update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} rolls back to it`, 1, "rollback");
    const seal = await stopAndSeal(ctx, run);
    const generation = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1)?.name ?? "";
    const recorded = await recordedConfiguration(ctx, run.runId);
    const result: RollbackResult = { ended: "stopped", generation, seal, delivery: { written: [], removed: [], relisted: 0 }, originalsRestored: [], configuration: { set: [], removed: [], unrestorable: [] }, derived: { added: [], changed: [], missing: [] } };
    if (!(await restoreDroplet(ctx, run, recorded))) {
      await record(ctx, "start", "skipped", { reason: "no previous droplet to start" });
      await record(ctx, "rollback", "done", { ended: "stopped", generation });
      return result;
    }
    await record(ctx, "start", "started", { generation, reason: "nothing was promoted" });
    await startTarget(ctx);
    const ready = await ctx.target.probeReady();
    if (ready.outcome !== "ready") throw new OpsError(`the previous release started but its readiness answers ${ready.outcome}${ready.status === null ? "" : ` (${ready.status})`}`, 1, "target");
    await record(ctx, "rollback-verify", "done", { ready: ready.status, provenance: "unchanged", generation });
    await record(ctx, "rollback", "done", { ended: "previous-release", generation });
    return { ...result, ended: "previous-release" };
  } catch (error) {
    await recordFailure(ctx, "rollback", { message: messageOf(error) });
    ctx.out.error(fixedText`the rollback of run ${literal(run.runId)} did not finish: ${messageOf(error)}; update resume runs it again from its first step`);
    throw error;
  }
}

async function outcome(ctx: UpdateContext, runId: string, exitCode: UpdateExitCode, message: string, fallback: UpdateRunState): Promise<UpdateOutcome> {
  const run = await readUpdateRun(ctx, runId).catch(() => null);
  return { exitCode, runId, state: run?.state ?? fallback, message, report: run === null ? { runId, steps: [], downtimeMs: null } : reportOf(run) };
}

const ROLLBACK_FROM: ReadonlySet<UpdateRunState> = new Set(["down", "verifying", "halted", "verified", "accepted", "rolling-back"]);

async function liveLoss(ctx: UpdateContext, manifest: Manifest): Promise<LossReport | null> {
  try {
    const newest = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1);
    if (newest === undefined) return null;
    const current = ctx.workspace.path("current.db");
    await buildDatabase(ctx.app, ctx.env.app.replicaPrefix, await completeGeneration(ctx.app, ctx.env.app.replicaPrefix, newest, ctx.poll), current);
    const cutover = ctx.workspace.path("cutover.db");
    await downloadDb(ctx, manifest, cutover);
    return lossReport(current, cutover, manifest.source.lastFrameAt ?? manifest.createdAt);
  } catch (cause) {
    ctx.out.warn(`the current database could not be read for the loss report: ${messageOf(cause)}`);
    return null;
  }
}

async function writesSinceStart(ctx: UpdateContext, promoted: string, since: number): Promise<LossReport | null> {
  try {
    const prefix = ctx.env.app.replicaPrefix;
    const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
    const placed = gens.find((g) => g.name === promoted);
    const newest = gens.at(-1);
    if (placed === undefined || newest === undefined) throw new Error(`the promoted generation ${promoted} is not in the replica any more`);
    const current = ctx.workspace.path("current.db");
    await buildDatabase(ctx.app, prefix, await completeGeneration(ctx.app, prefix, newest, ctx.poll), current);
    const start = ctx.workspace.path("promoted.db");
    await buildDatabase(ctx.app, prefix, await completeGeneration(ctx.app, prefix, placed, ctx.poll), start);
    return lossReport(current, start, since);
  } catch (cause) {
    ctx.out.warn(`what the new release wrote since its start could not be read: ${messageOf(cause)}`);
    return null;
  }
}

function lossLines(loss: LossReport | null, since: number): string[] {
  if (loss === null) return [fixedText`what the rollback discards cannot be listed: the current database could not be read`];
  const lines = [fixedText`changes since ${literal(new Date(since).toISOString())} that the rollback discards or reverts:`];
  for (const [table, d] of Object.entries(loss.tables)) lines.push(fixedText`  ${table}: ${d.added} newer row(s) dropped, ${d.changed} changed row(s) reverted, ${d.removed} deleted row(s) back`);
  if (loss.auditEntriesAfter > 0) lines.push(fixedText`  audit entries after the cutover: ${loss.auditEntriesAfter}`);
  const a = loss.access;
  lines.push(a.checked ? fixedText`access changes: ${hasAccessChanges(loss) ? literal("") : literal("none")}` : fixedText`access changes not checked: no authn_users table`);
  for (const [label, users] of [["created", a.created], ["deleted", a.deleted], ["deactivated", a.deactivated], ["roles changed", a.rolesChanged], ["second factor reset", a.mfaReset]] as const) if (users.length > 0) lines.push(fixedText`  ${literal(label)}: ${users.join(", ")}`);
  return lines;
}

async function typedName(ctx: UpdateContext, text: string): Promise<string | null> {
  const given = ctx.answers.answers["rollback-accepted"];
  if (given !== undefined) return given.trim();
  if (ctx.answers.prompt === undefined) return null;
  return (await ctx.answers.prompt(fixedText`${text}\nType the environment's name to roll back (rollback-accepted): `)).trim();
}

const startedRelease = (run: UpdateRun): boolean => run.records.some((r) => r.step === "accept" && r.state === "done") || (run.promoted !== null && run.records.some((r) => r.phase === "deploy" && r.step === "start")) || startedPrevious(run) !== null;

async function lossAfterStop(ctx: UpdateContext, run: UpdateRun, manifest: Manifest): Promise<string[] | null> {
  const sessions = fixedText`every login session ends; everyone signs in again`;
  const previous = startedPrevious(run);
  if (previous !== null) {
    const loss = await writesSinceStart(ctx, previous.generation, previous.startedAt);
    if (loss?.identical === true) return null;
    return [fixedText`the previous release has run since ${literal(new Date(previous.startedAt).toISOString())} on generation ${literal(previous.generation)}, which the rollback of run ${literal(run.runId)} promoted; rolling back again discards what it wrote since then`, ...lossLines(loss, previous.startedAt), sessions];
  }
  const acceptRecord = run.records.filter((r) => r.step === "accept" && r.state === "done").at(-1);
  if (acceptRecord !== undefined) return [fixedText`run ${literal(run.runId)} was accepted ${literal(new Date(acceptRecord.at).toISOString())}; rolling back discards everything written since the cutover backup ${literal(manifest.id)}`, ...lossLines(await liveLoss(ctx, manifest), manifest.source.lastFrameAt ?? manifest.createdAt), sessions];
  const start = run.records.find((r) => r.phase === "deploy" && r.step === "start");
  if (start === undefined || run.promoted === null) return null;
  const since = typeof start.data.startedAt === "number" ? start.data.startedAt : start.at;
  const loss = await writesSinceStart(ctx, run.promoted.generation, since);
  if (loss?.identical === true) return null;
  return [fixedText`the new release of run ${literal(run.runId)} has run since ${literal(new Date(since).toISOString())} and is not accepted; rolling back discards what it wrote since then`, ...lossLines(loss, since), sessions];
}

/**
 * True when the new release of deploy run `run`, which started, wrote more than login sessions since its start, or
 * when that cannot be read; the replica as it is now is compared with the promoted generation.
 */
export async function wroteSinceStart(ctx: UpdateContext, run: UpdateRun): Promise<boolean> {
  const start = run.records.find((r) => r.phase === "deploy" && r.step === "start");
  if (start === undefined || run.promoted === null) return false;
  const since = typeof start.data.startedAt === "number" ? start.data.startedAt : start.at;
  return (await writesSinceStart(ctx, run.promoted.generation, since))?.identical !== true;
}

/** How {@link guardRollback} treats a loss: `ask` needs the environment's name as the answer to `rollback-accepted`, `backup` only reports it. */
export type LossMode = "ask" | "backup";

/**
 * Prepares the rollback of deploy run `run` once its new release started, the run was accepted, or its last rollback
 * attempt started the previous release ({@link startedPrevious}): refuses, with the app untouched, when the clock of
 * this machine would make the promotion refuse (`checkClockForPromotion`); stops the app and waits for the seal first, so nothing
 * is written between the report and the stop, then compares the sealed replica with the generation the release it
 * stops started on (the one that attempt promoted, else the one the deploy promoted; the cutover backup after
 * `accept`). When it differs in more than login sessions,
 * it prints what the rollback discards and, in mode `ask`, needs the environment's name as the answer to
 * `rollback-accepted`; without it the app is started again and the result names why. It always ends with a verified
 * `pre-restore` backup of the stopped app. Before the stop it records `ROLLBACK_GUARD_STEP` as started, so a process
 * that ends before the rollback records its own start leaves the run `rolling-back`, which `update rollback` continues;
 * it records the step `done` with the `pre-restore` backup, `skipped` when it ends without a rollback and the app runs
 * (again), and `failed` when it ends without a rollback and the app stays stopped. A run whose new release never
 * started needs none of this.
 */
export async function guardRollback(ctx: UpdateContext, run: UpdateRun, manifest: Manifest, mode: LossMode): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!startedRelease(run)) return { ok: true };
  let stopped = false;
  let opened = false;
  const close = async (state: "skipped" | "failed", data: Record<string, unknown>): Promise<void> => {
    if (opened) await ctx.journal.record(ROLLBACK_GUARD_STEP, state, { phase: "rollback", ...data }).catch((cause: unknown) => ctx.out.warn(`the journal entry ${ROLLBACK_GUARD_STEP}-${state} could not be written: ${messageOf(cause)}`));
  };
  const end = async (why: string): Promise<{ ok: false; message: string }> => {
    if (stopped) {
      if (await startTarget(ctx).then(() => true, () => false)) {
        await close("skipped", { reason: why });
        return { ok: false, message: fixedText`${why}; the app was started again` };
      }
      await close("failed", { reason: why, appStopped: true });
      return { ok: false, message: fixedText`${why}; the app stays stopped and starting it again failed` };
    }
    const running = !opened || (await ctx.target.status().then((status) => status.state === "started", () => false));
    await close(running ? "skipped" : "failed", { reason: why, ...(running ? {} : { appStopped: true }) });
    return { ok: false, message: why };
  };
  try {
    await checkClockForPromotion(ctx);
    await ctx.journal.record(ROLLBACK_GUARD_STEP, "started", { phase: "rollback", mode });
    opened = true;
    const stop = await stopTarget(ctx);
    stopped = stop.wasRunning;
    const seal = await ctx.steps.waitForSeal(ctx, stop.stoppedAt, stoppedVersions(run));
    await acceptSeal(ctx, seal, stop.stoppedAt);
    const lines = await lossAfterStop(ctx, run, manifest);
    if (lines !== null) {
      for (const line of lines) ctx.out.info(line);
      if (mode === "ask") {
        const name = await typedName(ctx, fixedLines(lines));
        if (name !== ctx.envName) {
          const env = literal(ctx.envName);
          const why = name === null ? fixedText`stopped: "rollback-accepted" needs the environment's name ${env} as its answer ("rollback-accepted": "${env}" in --answers; --yes does not answer it)` : fixedText`stopped: "rollback-accepted" was answered with "${name}", not the environment's name`;
          return await end(why);
        }
      }
    }
    const safety = await createBackup(ctx, { kind: "pre-restore", mode: { kind: "stopped", seal, stoppedAt: stop.stoppedAt }, pinFor: ctx.run.id });
    ctx.out.info(fixedText`pre-restore backup ${literal(safety.id)} written and verified`);
    await ctx.journal.record(ROLLBACK_GUARD_STEP, "done", { phase: "rollback", backupId: safety.id });
    return { ok: true };
  } catch (error) {
    return end(fixedText`the rollback stopped before it changed the store: ${messageOf(error)}`);
  }
}

async function laterDeploys(ctx: UpdateContext, run: UpdateRun): Promise<UpdateRun[]> {
  const listed = await listUpdateRuns(ctx, ctx.envName);
  const at = listed.findIndex((entry) => entry.runId === run.runId);
  const later: UpdateRun[] = [];
  for (const entry of listed.slice(at + 1)) {
    if (entry.command !== "update deploy") continue;
    const other = await readUpdateRun(ctx, entry.runId);
    if (other.state !== "untouched" && other.state !== "rolled-back" && other.state !== "aborted") later.push(other);
  }
  return later;
}

async function supersededRefusal(ctx: UpdateContext, run: UpdateRun, later: readonly UpdateRun[]): Promise<string | null> {
  const open = later.find((other) => OPEN_STATES.has(other.state));
  if (open !== undefined) return fixedText`update run ${literal(open.runId)}, a later deploy, is ${literal(open.state)}; finish it first`;
  const newest = later.at(-1);
  if (newest === undefined || (await holdsUpdatePin(ctx, run))) return null;
  return fixedText`update run ${newest.runId}, a later deploy, superseded run ${literal(run.runId)}, which holds no pin on its cutover backup any more; roll back ${newest.runId} instead`;
}

/**
 * `update rollback`: rolls deploy run `run` back on request, through {@link guardRollback} in mode `ask`: once the
 * new release started it stops the app first, asks for the environment's name when the stopped state holds more than
 * the promoted generation and login sessions (always after `accept`), and takes a verified `pre-restore` backup. A run that later deploys of the environment
 * superseded is rolled back only while it holds the update pin on its cutover backup (the way back across a major),
 * and never while one of them is open; each superseding run is then recorded as `superseded`, so it reads
 * `rolled-back`. Exit 0 once the previous release runs verified, 1 when the rollback could not finish or was refused.
 */
export async function rollbackCommand(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome> {
  if (!ROLLBACK_FROM.has(run.state) || run.cutoverBackup === null) return outcome(ctx, run.runId, UPDATE_EXIT.refused, fixedText`run ${literal(run.runId)} is ${literal(run.state)}${run.cutoverBackup === null ? literal(" without a cutover backup") : literal("")}; there is nothing to roll back${run.state === "deploying" || run.state === "down" ? literal(" (update abort ends a run before its cutover backup)") : literal("")}`, run.state);
  const manifest = await readManifest(ctx, run.cutoverBackup);
  if (manifest === null) return outcome(ctx, run.runId, UPDATE_EXIT.refused, fixedText`the cutover backup ${literal(run.cutoverBackup)} of run ${literal(run.runId)} does not exist or is incomplete`, run.state);
  const later = await laterDeploys(ctx, run);
  const superseded = await supersededRefusal(ctx, run, later);
  if (superseded !== null) return outcome(ctx, run.runId, UPDATE_EXIT.refused, fixedText`refusing to roll back run ${literal(run.runId)}: ${superseded}`, run.state);
  const guarded = await guardRollback(ctx, run, manifest, "ask");
  if (!guarded.ok) return outcome(ctx, run.runId, UPDATE_EXIT.refused, guarded.message, run.state);
  for (const other of later) await continueJournal(ctx, other).record("superseded", "done", { phase: "rollback", by: run.runId, cutoverBackup: manifest.id });
  try {
    const result = await ctx.steps.rollback(ctx, run, { kind: "requested" });
    if (result.ended === "stopped") return outcome(ctx, run.runId, UPDATE_EXIT.refused, stoppedAfterRollback(ctx, fixedText`run ${literal(run.runId)} was rolled back to the cutover backup ${literal(manifest.id)}`, run.versions?.from ?? null), "rolled-back");
    return outcome(ctx, run.runId, UPDATE_EXIT.done, fixedText`rolled back to the cutover backup ${literal(manifest.id)}; the previous release runs on generation ${literal(result.generation)}`, "rolled-back");
  } catch (error) {
    return outcome(ctx, run.runId, UPDATE_EXIT.refused, fixedText`the rollback did not finish: ${messageOf(error)}; run update resume`, "rolling-back");
  }
}
