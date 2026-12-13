import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { acceptSeal, createBackup, entryCountMismatch, readManifest, verifyBackup, type BackupMode } from "./backup.ts";
import { messageOf, recordQuietly, REPLICATION_PACKAGE, runtimeVersion, startTarget, stopTarget, type OpsContext } from "./context.ts";
import { OpsError } from "./errors.ts";
import { fixedLines, fixedText, literal } from "./redact.ts";
import { Interrupted } from "./interrupt.ts";
import { fromJsonl, hex, keys, type BlobEntry, type Manifest, type SiteEntry } from "./layout.ts";
import { confirm } from "./questions.ts";
import { checkSecrets, type SecretMismatch } from "./secrets.ts";
import { placedUnstarted, recordPlacement, unfinishedPlacements } from "./placements.ts";
import { buildable, cutWarnings, replicaPoint, type PointTarget } from "./point.ts";
import { buildDatabase, checkPromotable, completeGeneration, majorOf, markerKey, promote, promotionName, readAcknowledgement, refuseRuntimeBefore6, sealOf, stableGenerations, type Acknowledgement, type Generation, type Promoted, type SealReport } from "./replica.ts";
import { updateSettings } from "./environments.ts";
import { appClock, type ServerClock } from "./serverTime.ts";
import { describeLoss } from "./lossText.ts";
import { deleteSessions, hasAccessChanges, integrityCheck, lossReport, scrubAccounts, sha256, vacuumInto, type LossReport, type ScrubbedRows } from "./sqlite.ts";
import { listMap, stableList, transfer, type ObjectInfo, type ObjectStore } from "./store.ts";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { latestDeployRun, readUpdateRun } from "./update/journal.ts";
import type { UpdateRun } from "./update/types.ts";

/** Options of {@link restoreBackup}. */
export interface RestoreOptions {
  backupId: string;
  /** Skip the `pre-restore` backup of the current state. Only an explicit flag sets it, never `--yes`. */
  noSafetyBackup?: boolean;
}

/** What a restore did. */
export interface RestoreResult {
  backupId: string;
  /** Nothing differed from the backup: the app was started again without promoting or copying anything. */
  noop: boolean;
  /** Null when the current replica could not be read, after the `unreadable-current` answer. */
  loss: LossReport | null;
  safetyBackup: string | null;
  sessionsDeleted: number;
  originalsRestored: string[];
  /** Originals the store holds that the backup's rows do not reference, such as uploads made after it; they stay. */
  newerOriginals: string[];
  delivery: { written: string[]; removed: string[] };
  promoted: Promoted | null;
  acknowledgement: Acknowledgement | null;
  /** The secret variables whose value differs from the backup's: `bound` ones the stored data depends on, `other` ones. */
  secrets: SecretMismatch;
}

async function entries<T>(ctx: OpsContext, key: string): Promise<T[]> {
  const data = await ctx.backups.get(key);
  if (data === null) throw new OpsError(`${key} is missing`, 1, key);
  return boundaryCast<T[]>(fromJsonl(data), "json");
}

function noDatabase(manifest: Manifest): OpsError {
  return new OpsError(`backup ${manifest.id} holds no database: it was taken while the replica could not be read; blobs.jsonl and site.jsonl list its originals and delivery keys`, 1, manifest.id);
}

/** Downloads `db.sqlite` of a backup into `file` and refuses one that is missing or does not hash to its manifest. */
export async function downloadDb(ctx: OpsContext, manifest: Manifest, file: string): Promise<void> {
  if (manifest.db === null) throw noDatabase(manifest);
  const data = await ctx.backups.get(ctx.location + keys.db(manifest.id));
  if (data === null || sha256(data) !== manifest.db.sha256) throw new OpsError(`backup ${manifest.id}: db.sqlite is missing or differs from its manifest`, 1, "db.sqlite");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

const isVersionOf = (info: ObjectInfo | null | undefined, entry: BlobEntry | SiteEntry): boolean => info !== null && info !== undefined && info.size === entry.size && (info.etag === entry.etag || info.etag === entry.objectEtag);

async function holdsVersion(ctx: OpsContext, info: ObjectInfo | null | undefined, entry: BlobEntry | SiteEntry): Promise<boolean> {
  if (info === null || info === undefined || info.size !== entry.size) return false;
  if (isVersionOf(info, entry)) return true;
  const live = await ctx.app.get(entry.key);
  if (live === null) return false;
  const recorded = "sha256" in entry ? entry.sha256 : null;
  if (recorded !== null) return sha256(live) === recorded;
  const copy = await ctx.backups.get(ctx.location + entry.object);
  return copy !== null && sha256(live) === sha256(copy);
}

async function waitForVersion(ctx: OpsContext, entry: SiteEntry, before: string | null): Promise<boolean> {
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (let i = 0; i < (ctx.poll.attempts ?? 30); i++) {
    const info = await ctx.app.head(entry.key);
    if (isVersionOf(info, entry) || (info !== null && info.size === entry.size && info.etag !== before)) return true;
    await sleep(ctx.poll.delayMs ?? 1000);
  }
  return false;
}

/** Copies back every original of `blobs` whose live key is missing or holds other bytes; never deletes a key. Resolves to the keys it copied, or would copy in a dry run. */
export async function restoreOriginals(ctx: OpsContext, blobs: readonly BlobEntry[], dryRun: boolean, beforeWrite: () => void = () => undefined): Promise<string[]> {
  const live = await listMap(ctx.app, ctx.env.app.mediaPrefix);
  const restored: string[] = [];
  for (const entry of blobs) {
    const current = live.get(entry.key) ?? (await ctx.app.head(entry.key));
    if (await holdsVersion(ctx, current, entry)) continue;
    restored.push(entry.key);
    if (dryRun) continue;
    beforeWrite();
    await transfer(ctx.backups, ctx.location + entry.object, ctx.app, entry.key, undefined, { replace: true });
  }
  return restored;
}

/** Sets the delivery prefix to `site`: writes every key that differs, waits until each reads back, then removes the keys `site` does not know. */
export async function restoreDelivery(ctx: OpsContext, site: readonly SiteEntry[], dryRun: boolean, beforeWrite: () => void = () => undefined): Promise<{ written: string[]; removed: string[] }> {
  const live = new Map((await stableList(ctx.app, ctx.env.app.deliveryPrefix, ctx.poll)).map((info) => [info.key, info]));
  const wanted = new Map(site.map((s) => [s.key, s]));
  const written: string[] = [];
  for (const entry of site) {
    if (await holdsVersion(ctx, live.get(entry.key), entry)) continue;
    written.push(entry.key);
    if (dryRun) continue;
    beforeWrite();
    await transfer(ctx.backups, ctx.location + entry.object, ctx.app, entry.key, undefined, { replace: true });
  }
  if (!dryRun) for (const key of written) {
    const entry = wanted.get(key);
    if (entry && !(await waitForVersion(ctx, entry, live.get(key)?.etag ?? null))) ctx.out.warn(`${key} does not read back with the restored version yet`);
  }
  const removed = [...live.keys()].filter((key) => !wanted.has(key));
  if (!dryRun) for (const key of removed) {
    beforeWrite();
    await ctx.app.delete(key);
  }
  return { written, removed };
}

const kestrelMajor = (versions: Readonly<Record<string, string>> | null | undefined): number | null => majorOf(versions?.["@michaelthielemann/kestrel"] ?? versions?.[REPLICATION_PACKAGE] ?? null);

/** The Kestrel major that wrote the data of backup `manifest`: the one its versions name, else its recorded `major`, or null. */
export function backupMajor(manifest: Pick<Manifest, "versions" | "major">): number | null {
  return kestrelMajor(manifest.versions) ?? (typeof manifest.major === "number" ? manifest.major : null);
}

async function journalMajor(ctx: OpsContext, run: UpdateRun): Promise<number | null> {
  let current = run;
  for (let hops = 0; hops < 10; hops++) {
    const superseded = current.records.filter((r) => r.step === "superseded" && r.state === "done").at(-1)?.data.by;
    if (current.state !== "rolled-back" || typeof superseded !== "string") break;
    current = await readUpdateRun(ctx, superseded);
  }
  if (current.state === "verified" || current.state === "accepted" || current.state === "cleaned") return kestrelMajor(current.versions?.to);
  if (current.state !== "rolled-back" && current.state !== "aborted" && current.state !== "untouched") return null;
  const cutover = current.cutoverBackup === null ? null : await readManifest(ctx, current.cutoverBackup);
  return kestrelMajor(current.versions?.from) ?? (cutover === null ? null : backupMajor(cutover));
}

/**
 * The Kestrel major environment `ctx.envName` runs, with where it was read: the one the newest deploy run of the
 * update journal leaves running (its target versions while it is verified, accepted or cleaned; while it is rolled
 * back, aborted or untouched, its starting versions, else the data major of its cutover backup; a `superseded` record
 * leads to the run that rolled it back), since that is what the tool put there; without one, the one the target
 * reports. Null with the reason when neither tells it.
 */
export async function runningMajor(ctx: OpsContext): Promise<{ major: number; from: string } | { major: null; unknown: string }> {
  const run = await latestDeployRun(ctx, ctx.envName);
  const recorded = run === null ? null : await journalMajor(ctx, run);
  if (recorded !== null) return { major: recorded, from: fixedText`as update run ${literal(run?.runId ?? "")} left it` };
  const reported = kestrelMajor((await ctx.target.describe()).packages);
  if (reported !== null) return { major: reported, from: fixedText`as the target reports it` };
  return { major: null, unknown: run === null ? fixedText`no update run, and the target names no Kestrel version` : fixedText`update run ${literal(run.runId)} is ${literal(run.state)} and the target names no Kestrel version` };
}

async function checkMajor(ctx: OpsContext, manifest: Manifest): Promise<void> {
  const data = backupMajor(manifest);
  const running = await runningMajor(ctx);
  const id = literal(manifest.id);
  if (running.major === null) {
    ctx.out.warn(fixedText`the restore cannot tell which Kestrel major the environment runs (${running.unknown}), so it cannot check that backup ${id} matches it; restore only a backup of the major that runs`);
    return;
  }
  if (data === null) {
    ctx.out.warn(fixedText`backup ${id} names no Kestrel version, so the restore cannot check that it matches Kestrel ${running.major}, which the environment runs`);
    return;
  }
  if (data === running.major) return;
  const env = literal(ctx.envName);
  const way =
    data < running.major
      ? fixedText`Kestrel ${running.major} does not start on it. To go back to the release before the upgrade, run kestrel update rollback --env ${env}; to read the backup under Kestrel ${running.major}, copy it with kestrel restore --to local <dir> --backup ${id} --with-media and convert the copy with kestrel upgrade migrate`
      : fixedText`Kestrel ${running.major} does not know its storage shape. Restore a backup Kestrel ${running.major} wrote, or move the environment to Kestrel ${data} with kestrel update prepare and kestrel update deploy first`;
  await confirm(ctx.answers, "other-major", fixedText`backup ${id} holds data Kestrel ${data} wrote, but environment ${env} runs Kestrel ${running.major} (${running.from}): ${way}`);
}

/**
 * Restores a backup over the environment: refuses a replication runtime before 6 the target reports, and a backup of another Kestrel major than the environment runs
 * ({@link backupMajor}, {@link runningMajor}) unless the answer `other-major` accepts it, and warns when either major
 * is unknown; verifies the backup, stops the app, reports what the restore discards
 * (with explicit consent for access changes), takes a `pre-restore` backup of the stopped state, copies originals
 * back without deleting any, replaces the delivery prefix, empties the login sessions of the restored database,
 * promotes it as the newest replica generation (or places it for a target that keeps its disk) and starts the app.
 * A failure after the `pre-restore` backup was written is an {@link OpsError} whose `backupId` names that backup.
 */
export async function restoreBackup(ctx: OpsContext, options: RestoreOptions): Promise<RestoreResult> {
  const manifest = await readManifest(ctx, options.backupId);
  if (manifest === null) throw new OpsError(`backup ${options.backupId} does not exist or is incomplete`, 1, options.backupId);
  if (manifest.env !== ctx.envName) throw new OpsError(`backup ${options.backupId} belongs to environment ${manifest.env}, not ${ctx.envName}`, 1, options.backupId);
  if (manifest.db === null) throw noDatabase(manifest);
  if (manifest.site.prefix !== ctx.env.app.deliveryPrefix) throw new OpsError(`backup ${manifest.id} holds the delivery prefix ${manifest.site.prefix}, the environment names ${ctx.env.app.deliveryPrefix}; restoring it would write under the old prefix and empty the current one`, 1, "deliveryPrefix");
  refuseRuntimeBefore6(runtimeVersion(await ctx.target.describe()));
  await checkMajor(ctx, manifest);
  const secrets = await checkSecrets(ctx, manifest);
  const check = await verifyBackup(ctx, manifest.id);
  if (!check.ok) throw new OpsError(`backup ${manifest.id} failed verification: ${check.problems.map((p) => `${p.element}: ${p.message}`).join("; ")}`, 1, check.problems[0]?.element);
  await ctx.journal.record("restore", "started", { backupId: manifest.id });

  await confirm(ctx.answers, "confirm", fixedText`restore ${literal(manifest.id)} (${literal(new Date(manifest.createdAt).toISOString())}) over ${literal(ctx.envName)}: the app stops now`);
  const stop = await stopTarget(ctx);
  return { ...(await whileStopped(ctx, stop, (state) => restoreStopped(ctx, manifest, stop, state, options))), secrets };
}

/** How far a restore got: whether it changed the app's store, started the app, and which `pre-restore` backup it wrote. */
export interface RestoreState {
  changed: boolean;
  started: boolean;
  safetyBackup: string | null;
}

/**
 * Runs `work` on the app `stop` stopped. When it fails, the output says whether the store changed and whether the
 * app started again; an app that was running is started again when nothing changed, and the error names the
 * `pre-restore` backup once one was written.
 */
export async function whileStopped<T>(ctx: OpsContext, stop: { wasRunning: boolean }, work: (state: RestoreState) => Promise<T>): Promise<T> {
  const state: RestoreState = { changed: false, started: false, safetyBackup: null };
  try {
    return await work(state);
  } catch (error) {
    const undo = state.safetyBackup === null ? "" : `, or restore the pre-restore backup ${state.safetyBackup}`;
    if (state.started) ctx.out.error(`the restore ${state.changed ? "changed the store and " : ""}started the app again; check it${undo}`);
    else if (state.changed) ctx.out.error(`the restore stopped after it changed the store; the app stays stopped. Run the restore again${undo}`);
    else {
      ctx.out.error(`the restore stopped before it changed the store${stop.wasRunning ? "; starting the app again" : ""}`);
      if (stop.wasRunning) await startTarget(ctx).catch((cause: unknown) => ctx.out.error(`starting the app again failed: ${messageOf(cause)}`));
    }
    if (state.safetyBackup !== null) throw new OpsError(messageOf(error), error instanceof OpsError ? error.exitCode : 1, error instanceof OpsError ? error.element : undefined, state.safetyBackup);
    throw error;
  }
}

/** The stopped replica's state: its newest generation rebuilt into `file`, or why it cannot be read; `unfinished` names unfinished placements on top of it. */
export type Current = ({ kind: "readable"; seal: SealReport; file: string } | { kind: "unreadable"; reason: string }) & { unfinished: string[] };

/** Reads the stopped replica: skips and names unfinished placements on top, classifies the seal of the newest generation (asking about an unsealed stop) and rebuilds it. */
export async function readCurrent(ctx: OpsContext, stoppedAt: number): Promise<Current> {
  const prefix = ctx.env.app.replicaPrefix;
  let unfinished: string[] = [];
  let seal: SealReport;
  try {
    const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
    unfinished = await unfinishedPlacements(ctx, gens);
    for (const name of unfinished) ctx.out.warn(`generation ${name} is an unfinished placement of an earlier restore (a snapshot without origin.json); this restore reads the generation before it and places a complete one after it`);
    const newest = gens[gens.length - unfinished.length - 1];
    if (!newest) return { kind: "unreadable", reason: `the replica under ${prefix} has no generation${unfinished.length > 0 ? " besides the unfinished placement" : ""}`, unfinished };
    seal = await sealOf(ctx.app, prefix, newest, runtimeVersion(await ctx.target.describe()), ctx.poll, (generation) => placedUnstarted(ctx, generation));
  } catch (cause) {
    if (cause instanceof OpsError) return { kind: "unreadable", reason: cause.message, unfinished };
    throw cause;
  }
  await acceptSeal(ctx, seal, stoppedAt);
  const file = ctx.workspace.path("current.db");
  try {
    await buildDatabase(ctx.app, prefix, seal.listed, file);
  } catch (cause) {
    if (cause instanceof OpsError) return { kind: "unreadable", reason: cause.message, unfinished };
    throw cause;
  }
  return { kind: "readable", seal, file, unfinished };
}

async function restoreStopped(ctx: OpsContext, manifest: Manifest, stop: { stoppedAt: number }, state: RestoreState, options: RestoreOptions): Promise<Omit<RestoreResult, "secrets">> {
  const blobs = await entries<BlobEntry>(ctx, ctx.location + keys.blobs(manifest.id));
  const site = await entries<SiteEntry>(ctx, ctx.location + keys.site(manifest.id));
  const restoredDb = ctx.workspace.path("backup.db");
  await downloadDb(ctx, manifest, restoredDb);
  const current = await readCurrent(ctx, stop.stoppedAt);
  const originals = await restoreOriginals(ctx, blobs, true);
  const delivery = await restoreDelivery(ctx, site, true);
  const unchangedStore = originals.length === 0 && delivery.written.length === 0 && delivery.removed.length === 0;
  const loss = await reportLoss(ctx, current, restoredDb, manifest.source.lastFrameAt ?? manifest.createdAt, "the backup", (report) => !(report.identical && unchangedStore && current.unfinished.length === 0));

  const referenced = new Set(blobs.map((b) => b.key));
  const newerOriginals = [...(await listMap(ctx.app, ctx.env.app.mediaPrefix)).keys()].filter((k) => !referenced.has(k));
  if (newerOriginals.length > 0) ctx.out.info(`${newerOriginals.length} original(s) in the store are not in the backup and stay: ${newerOriginals.slice(0, 10).join(", ")}${newerOriginals.length > 10 ? ", …" : ""}`);
  const base: Omit<RestoreResult, "secrets"> = { backupId: manifest.id, noop: false, loss, safetyBackup: null, sessionsDeleted: 0, originalsRestored: originals, newerOriginals, delivery, promoted: null, acknowledgement: null };
  if (loss?.identical === true && unchangedStore && current.unfinished.length === 0) {
    ctx.out.info("nothing differs from the backup apart from login sessions, which stay; starting the app again");
    const from = current.kind === "readable" && ctx.target.transport === "promote" && (await isUnacknowledgedPromotion(ctx.app, ctx.env.app.replicaPrefix, current.seal.listed)) ? current.seal.listed : null;
    if (current.kind === "readable" && current.seal.state === "placed") await recordPlacement(ctx, current.seal.generation);
    if (from !== null) await waitUntilStartable(ctx, from.at, await appClock(ctx));
    await ctx.journal.record("start", "started", current.kind === "readable" ? { generation: current.seal.generation } : {});
    await startTarget(ctx, () => {
      state.started = true;
    });
    await recordQuietly(ctx, "restore", "done", { backupId: manifest.id, noop: true });
    return { ...base, noop: true };
  }

  const clock = await transportClock(ctx);
  const safetyBackup = await writeSafetyBackup(ctx, current, stop.stoppedAt, state, options.noSafetyBackup === true);
  const beforeWrite = (): void => {
    state.changed = true;
  };
  await restoreOriginals(ctx, blobs, false, beforeWrite);
  await restoreDelivery(ctx, site, false, beforeWrite);
  await ctx.journal.record("blobs", "done", { originals: originals.length, deliveryWritten: delivery.written.length, deliveryRemoved: delivery.removed.length });

  const placed = await placeAndStart(ctx, restoredDb, clock, manifest.id, state);
  await recordQuietly(ctx, "restore", "done", { backupId: manifest.id, safetyBackup, acknowledgement: placed.acknowledgement });
  return { ...base, safetyBackup, ...placed };
}

/**
 * Reports what replacing the current database with `restoredDb` discards or reverts, since `since`, with `point`
 * naming the restored state in the report. Asks for `access-changes` when `needsConsent` holds for the report and the
 * environment is `production` or access changes; over an unreadable current database it says so, asks for
 * `unreadable-current` and, in `production`, for `access-changes`, and resolves to null; when the comparison itself
 * fails, it warns, asks for `access-changes` in every environment and resolves to null.
 */
export async function reportLoss(ctx: OpsContext, current: Current, restoredDb: string, since: number, point: string, needsConsent: (loss: LossReport) => boolean): Promise<LossReport | null> {
  if (current.kind === "unreadable") {
    const lines = [fixedText`the current database cannot be read: ${current.reason}`, fixedText`the restore cannot report what it discards, and its pre-restore backup holds the originals and delivery keys but no database`];
    for (const line of lines) ctx.out.warn(line);
    await ctx.journal.record("loss-report", "failed", { error: current.reason });
    await confirm(ctx.answers, "unreadable-current", fixedLines(lines));
    if (ctx.env.production) await confirm(ctx.answers, "access-changes", fixedLines([...lines, fixedText`access changes cannot be listed; every login session ends; everyone signs in again`]));
    return null;
  }
  let loss: LossReport;
  try {
    loss = lossReport(current.file, restoredDb, since);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    const lines = [fixedText`the loss report cannot be built: ${reason}`, fixedText`access changes cannot be listed; every login session ends; everyone signs in again`];
    for (const line of lines) ctx.out.warn(line);
    await ctx.journal.record("loss-report", "failed", { error: reason });
    await confirm(ctx.answers, "access-changes", fixedLines(lines));
    return null;
  }
  const lines = describeLoss(ctx, loss, point);
  await ctx.journal.record("loss-report", "done", { tables: loss.tables, auditEntriesAfter: loss.auditEntriesAfter, access: loss.access });
  if (needsConsent(loss) && (ctx.env.production || hasAccessChanges(loss))) await confirm(ctx.answers, "access-changes", fixedLines([...lines, fixedText`every login session ends; everyone signs in again`]));
  return loss;
}

/**
 * Checks, before anything is written, that the target can take the restored database: for a promotion, that the
 * target is stopped, the clocks agree and a generation name is free, resolving to the app's clock; null for a target
 * that installs a database file; exit 2 for a target that does neither.
 */
export async function transportClock(ctx: OpsContext): Promise<ServerClock | null> {
  const clock = ctx.target.transport === "promote" ? await appClock(ctx) : null;
  if (clock !== null) {
    checkPromotable(await ctx.target.status(), clock.skewMs);
    promotionName(await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll), clock.now());
  } else if (!ctx.target.installDatabase) throw new OpsError("the target can take neither a promoted generation nor a database file", 2, "target");
  return clock;
}

/** Writes and verifies the `pre-restore` backup of the stopped state into `state`, or warns and resolves to null when `skip` is set. */
export async function writeSafetyBackup(ctx: OpsContext, current: Current, stoppedAt: number, state: RestoreState, skip: boolean): Promise<string | null> {
  if (skip) {
    ctx.out.warn("no pre-restore backup: --no-safety-backup");
    return null;
  }
  const mode: BackupMode = current.kind === "unreadable" ? { kind: "unreadable", reason: current.reason, stoppedAt } : { kind: "stopped", seal: current.seal, stoppedAt };
  let safetyBackup: string;
  try {
    safetyBackup = (await createBackup(ctx, { kind: "pre-restore", mode, pinFor: ctx.runId })).id;
  } catch (cause) {
    if (!(cause instanceof Interrupted)) ctx.out.error("the pre-restore backup failed; --no-safety-backup restores without one");
    throw cause;
  }
  state.safetyBackup = safetyBackup;
  ctx.out.info(`pre-restore backup ${safetyBackup} written and verified`);
  return safetyBackup;
}

/** What {@link placeAndStart} did. */
export interface Placed {
  sessionsDeleted: number;
  promoted: Promoted | null;
  acknowledgement: Acknowledgement | null;
}

/**
 * Empties the login sessions of `restoredDb`, checks its integrity, promotes it with `origin.json` of kind `restore`
 * naming `source` (with `clock`) or installs it on the target (without), starts the app and, after a promotion, waits
 * for its acknowledgement.
 */
export async function placeAndStart(ctx: OpsContext, restoredDb: string, clock: ServerClock | null, source: string, state: RestoreState): Promise<Placed> {
  const beforeWrite = (): void => {
    state.changed = true;
  };
  const sessionsDeleted = deleteSessions(restoredDb);
  const prepared = ctx.workspace.path("restore.db");
  vacuumInto(restoredDb, prepared);
  const verdict = integrityCheck(prepared);
  if (verdict !== "ok") throw new OpsError(`the database to restore fails integrity_check: ${verdict}`, 1, "db.sqlite");
  let promoted: Promoted | null = null;
  let ack: Acknowledgement | null = null;
  if (clock !== null) {
    promoted = await promote({ store: ctx.app, prefix: ctx.env.app.replicaPrefix, target: ctx.target, database: prepared, origin: { kind: "restore", source }, serverNow: clock.now, skewMs: clock.skewMs, clock: ctx.clock, poll: ctx.poll, beforePlace: async (generation) => {
        await recordPlacement(ctx, generation);
        beforeWrite();
      } });
    await ctx.journal.record("promote", "done", { generation: promoted.generation, sha256: promoted.sha256 });
    await waitUntilStartable(ctx, promoted.at, clock);
  } else {
    if (!ctx.target.installDatabase) throw new OpsError("the target can take neither a promoted generation nor a database file", 2, "target");
    beforeWrite();
    await ctx.target.installDatabase(prepared);
    await ctx.journal.record("install-database", "done", {});
  }
  await ctx.journal.record("start", "started", promoted === null ? {} : { generation: promoted.generation });
  await startTarget(ctx, () => {
    state.started = true;
  });
  if (promoted !== null) {
    try {
      ack = await awaitAcknowledgement(ctx, promoted);
    } catch (cause) {
      if (cause instanceof Interrupted) throw cause;
      ack = "unconfirmed";
      ctx.out.warn(`the restore is done and the app started again, but checking whether it acknowledged ${promoted.generation} failed: ${messageOf(cause)}`);
    }
  }
  return { sessionsDeleted, promoted, acknowledgement: ack };
}

async function isUnacknowledgedPromotion(store: ObjectStore, prefix: string, generation: Generation): Promise<boolean> {
  if (generation.files["origin.json"] === undefined && (await store.get(markerKey(prefix, generation.name, "origin"))) === null) return false;
  return generation.files["applied.json"] === undefined && (await store.get(markerKey(prefix, generation.name, "applied"))) === null;
}

async function waitUntilStartable(ctx: OpsContext, at: number, clock: ServerClock): Promise<void> {
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const startable = at + 1000;
  const behind = (): number => startable - Math.min(clock.now(), ctx.clock());
  while (behind() > 0) await sleep(Math.min(1000, behind()));
}

async function awaitAcknowledgement(ctx: OpsContext, promoted: Promoted): Promise<Acknowledgement> {
  const prefix = ctx.env.app.replicaPrefix;
  const seconds = updateSettings(ctx.env).syncWindowSeconds;
  const deadline = ctx.clock() + seconds * 1000;
  const sleep = ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  for (;;) {
    if ((await readAcknowledgement(ctx.app, prefix, promoted)) === "applied") {
      ctx.out.info(`the app reports the restore of ${promoted.generation}`);
      return "applied";
    }
    if (ctx.clock() >= deadline) break;
    await sleep(Math.min(ctx.poll.delayMs ?? 1000, Math.max(0, deadline - ctx.clock())));
  }
  ctx.out.warn(`the app did not acknowledge ${promoted.generation} within ${seconds} s (update.syncWindowSeconds) after it became ready: a runtime writes ${markerKey(prefix, promoted.generation, "applied")} at the end of its first successful replication.sync after a boot run that reported the restore, and reports the restore again at every start until it is written. Look for that key later; when it does not appear, check the app's log for a failed boot run or replication.sync`);
  return "unconfirmed";
}

/** Options of {@link restoreToLocal}. */
export interface LocalRestoreOptions {
  dir: string;
  /** A backup id, or null for the newest replica generation. */
  backupId: string | null;
  withMedia: boolean;
  keepSessions: boolean;
  /** Empties the accounts, second factors and audit entries before the copy is written; needs the sessions removed too. */
  scrubAccounts?: boolean;
  /** With `backupId` null: the state of the replica at a time, or a whole generation, in place of the newest generation. */
  point?: PointTarget;
}

function caseTwins(blobs: readonly BlobEntry[]): Array<[string, string]> {
  const byFolded = new Map<string, string>();
  const twins: Array<[string, string]> = [];
  for (const { key } of blobs) {
    const earlier = byFolded.get(key.toLowerCase());
    if (earlier === undefined) byFolded.set(key.toLowerCase(), key);
    else twins.push([earlier, key]);
  }
  return twins;
}

function nearestExisting(dir: string): string {
  let at = dir;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

function ignoresCase(dir: string): boolean {
  const probe = join(nearestExisting(dir), `.kestrel-ops-case-${hex(4)}-a`);
  writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
  try {
    return existsSync(`${probe.slice(0, -1)}A`);
  } finally {
    rmSync(probe, { force: true });
  }
}

/** Writes a backup's database (or the newest replica generation, an unfinished placement on top named and skipped, or the replica's state at {@link LocalRestoreOptions.point}) to `<dir>/kestrel.db`, sessions removed unless kept, optionally with the originals under `<dir>/blobs/` after the `confirm` answer; refused before anything is written when originals whose keys differ only in case meet a directory that does not tell them apart; no directory is created before the answer, and a run that fails removes the files and directories it created. */
export async function restoreToLocal(ctx: OpsContext, options: LocalRestoreOptions): Promise<{ file: string; sessionsDeleted: number; scrubbed: ScrubbedRows | null; originals: number }> {
  const dir = resolve(options.dir);
  const file = join(dir, "kestrel.db");
  if (options.withMedia && options.backupId === null) throw new OpsError("--with-media needs --backup <id>", 2, "--with-media");
  if (existsSync(file)) throw new OpsError(`${file} exists; choose an empty directory`, 1, file);
  const source = ctx.workspace.path("local-source.db");
  let blobs: BlobEntry[] = [];
  if (options.backupId === null && options.point !== undefined) {
    const chosen = await replicaPoint(ctx, options.point);
    for (const line of cutWarnings(chosen)) ctx.out.warn(line);
    const built = await buildDatabase(ctx.app, ctx.env.app.replicaPrefix, buildable(chosen), source, chosen.at ?? undefined);
    ctx.out.info(fixedText`generation ${literal(built.generation)} rebuilt up to ${literal(new Date(built.at).toISOString())} (${built.segments} segment(s))`);
  } else if (options.backupId === null) {
    const gens = await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll);
    const unfinished = await unfinishedPlacements(ctx, gens);
    for (const name of unfinished) ctx.out.warn(`generation ${name} is an unfinished placement of a restore that failed (a snapshot without origin.json); the copy holds the generation before it`);
    const newest = gens[gens.length - unfinished.length - 1];
    if (!newest) throw new OpsError(`the replica under ${ctx.env.app.replicaPrefix} has no generation${unfinished.length > 0 ? " besides the unfinished placement" : ""}`, 1, ctx.env.app.replicaPrefix);
    await buildDatabase(ctx.app, ctx.env.app.replicaPrefix, await completeGeneration(ctx.app, ctx.env.app.replicaPrefix, newest, ctx.poll), source);
  } else {
    const manifest = await readManifest(ctx, options.backupId);
    if (manifest === null) throw new OpsError(`backup ${options.backupId} does not exist or is incomplete`, 1, options.backupId);
    await downloadDb(ctx, manifest, source);
    blobs = await entries<BlobEntry>(ctx, ctx.location + keys.blobs(manifest.id));
    if (options.withMedia && blobs.length !== manifest.blobs.count) throw new OpsError(`blobs.jsonl of backup ${manifest.id} ${entryCountMismatch(blobs.length, manifest.blobs.count)}, so the originals it lists are incomplete; the backup fails verification`, 1, "blobs.jsonl");
  }
  const sessionsDeleted = options.keepSessions ? 0 : deleteSessions(source);
  const scrubbed = options.scrubAccounts === true ? scrubAccounts(source) : null;
  if (options.withMedia) {
    const twins = caseTwins(blobs);
    const first = twins[0];
    if (first !== undefined && ignoresCase(dir)) throw new OpsError(`${dir} does not tell apart names that differ only in case, and the backup holds originals whose keys do: ${twins.map((pair) => pair.join(" and ")).join("; ")}; restore them into a directory on a case-sensitive file system`, 1, first[0]);
    const bytes = blobs.reduce((n, b) => n + b.size, 0);
    await confirm(ctx.answers, "confirm", fixedText`download ${blobs.length} original(s), ${literal((bytes / 1024 / 1024).toFixed(1))} MiB, into ${dir}/blobs`);
  }
  const createdDirs: string[] = [];
  const makeDir = (path: string): void => {
    const first = mkdirSync(path, { recursive: true, mode: 0o700 });
    if (first !== undefined) createdDirs.push(first);
  };
  makeDir(dir);
  const written: string[] = [];
  try {
    closeSync(openSync(file, "wx", 0o600));
    written.push(file);
    vacuumInto(source, file);
    if (options.withMedia) {
      for (const entry of blobs) {
        const data = await ctx.backups.get(ctx.location + entry.object);
        if (data === null) throw new OpsError(`backup object ${entry.object} is missing`, 1, entry.key);
        const out = join(dir, "blobs", entry.key);
        if (!resolve(out).startsWith(join(dir, "blobs") + "/")) throw new OpsError(`refusing to write ${entry.key} outside ${dir}/blobs`, 1, entry.key);
        makeDir(dirname(out));
        writeFileSync(out, data, { mode: 0o600, flag: "wx" });
        written.push(out);
      }
    }
  } catch (cause) {
    for (const path of written) rmSync(path, { force: true });
    for (const created of createdDirs.reverse()) rmSync(created, { recursive: true, force: true });
    throw cause;
  }
  return { file, sessionsDeleted, scrubbed, originals: written.length - 1 };
}
