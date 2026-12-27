import { closeSync, existsSync, openSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createDirectorySync } from "@michaelthielemann/kestrel-contracts/helpers/directory";
import { amountOf, AreaMap, describeGroups } from "./areas.ts";
import { acceptUnreadableReplica, beforeStop, checkTransport, confirmUnreadable, noTransport } from "./beforeStop.ts";
import {
  acceptSeal,
  createBackup,
  entryCountMismatch,
  verifiedText,
  verifyBackup,
  type BackupMode,
  type BackupResult,
} from "./backup.ts";
import { holdsVersion, isVersionOf } from "./copies.ts";
import { OTHER_BACKUP_HINT, readManifest } from "./manifest.ts";
import {
  failureOf,
  recordQuietly,
  reportUnchecked,
  runtimeVersion,
  startAfterFailure,
  startTarget,
  type OpsContext,
} from "./context.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "./errors.ts";
import { fixedLines, fixedText, literal } from "./redact.ts";
import { rebuildOnce } from "./rebuilt.ts";
import { Interrupted } from "./interrupt.ts";
import { fromJsonl, hex, keys, type BlobEntry, type Manifest, type SiteEntry } from "./layout.ts";
import { confirm } from "./questions.ts";
import { checkMajor } from "./major.ts";
import { checkSecrets, type SecretMismatch } from "./secrets.ts";
import { placedUnstarted, recordPlacement, unfinishedPlacements } from "./placements.ts";
import { buildable, cutWarnings, replicaPoint, type PointTarget } from "./point.ts";
import {
  buildDatabase,
  buildPoint,
  checkBackupSite,
  checkPromotable,
  completeGeneration,
  markerKey,
  namedByTimeAlone,
  noGeneration,
  promote,
  promotionName,
  readAcknowledgement,
  refuseRuntimeBefore6,
  sealOf,
  sealOfStop,
  stableGenerations,
  type Acknowledgement,
  type Generation,
  type Promoted,
  type SealReport,
} from "./replica.ts";
import { updateSettings } from "./environments.ts";
import { appClock, waitUntilStartable, type ServerClock } from "./serverTime.ts";
import { describeLoss } from "./lossText.ts";
import { prepareStop, stopTarget, type BeforeStop, type Stopped } from "./stop.ts";
import {
  deleteSessions,
  hasAccessChanges,
  integrityProblem,
  lossReport,
  scrubAccounts,
  sha256,
  vacuumInto,
  type LossReport,
  type ScrubbedRows,
} from "./sqlite.ts";
import { listMap, transfer, type ObjectStore } from "./store.ts";
import {
  deliveryFiles,
  heldVersions,
  lackingRecord,
  restoreStored,
  sortBackedUp,
  storedEntries,
  warnFailed,
  warnKept,
  warnLacking,
  type BackedUpFiles,
  type StoredRestore,
} from "./stored.ts";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";

/** Options of {@link restoreBackup}. */
export interface RestoreOptions {
  backupId: string;
  /** Skip the `pre-restore` backup of the current state. Only an explicit flag sets it, never `--yes`. */
  noSafetyBackup?: boolean;
}

/** What a restore did. */
export interface RestoreResult {
  backupId: string;
  /** Nothing differed from the backup: the app was started again without promoting or copying anything. False as well when nothing was promoted or copied, but `stored` names files that differ and stay, could not be compared or are left out. */
  noop: boolean;
  /** Null when the current replica could not be read, after the `unreadable-current` answer. */
  loss: LossReport | null;
  safetyBackup: string | null;
  sessionsDeleted: number;
  originalsRestored: string[];
  /** Originals the store holds that the backup's rows do not reference, such as uploads made after it; they stay. */
  newerOriginals: string[];
  delivery: { written: string[]; removed: string[] };
  /** Files outside the originals and the public site: those put back, those that differ from the backup and stay, since no backup holds their present version, those that could be neither compared nor put back, and those left out since the environment keeps something else there. None is deleted. */
  stored: StoredRestore;
  promoted: Promoted | null;
  acknowledgement: Acknowledgement | null;
  /** The secret variables whose value differs from the backup's: `bound` ones the stored data depends on, `other` ones. */
  secrets: SecretMismatch;
}

async function entries<T>(ctx: OpsContext, key: string): Promise<T[]> {
  const data = await ctx.backups.get(key);
  if (data === null)
    throw new OpsError(`${key} is missing, so the backup is incomplete`, 1, key, { hint: OTHER_BACKUP_HINT });
  return boundaryCast<T[]>(fromJsonl(data), "json");
}

function missingBackup(id: string): OpsError {
  return new OpsError(
    `backup ${id} does not exist or is incomplete: the backup location holds no manifest.json for it`,
    1,
    id,
    { hint: OTHER_BACKUP_HINT },
  );
}

function noDatabase(manifest: Manifest): OpsError {
  return new OpsError(
    `backup ${manifest.id} holds no database: it was taken while the replica could not be read; blobs.jsonl and site.jsonl list its originals and delivery keys`,
    1,
    manifest.id,
    { hint: OTHER_BACKUP_HINT },
  );
}

/** Downloads `db.sqlite` of a backup into `file` and refuses one that is missing or does not hash to its manifest. */
export async function downloadDb(ctx: OpsContext, manifest: Manifest, file: string): Promise<void> {
  if (manifest.db === null) throw noDatabase(manifest);
  const data = await ctx.backups.get(ctx.location + keys.db(manifest.id));
  if (data === null || sha256(data) !== manifest.db.sha256)
    throw new OpsError(
      `backup ${manifest.id}: db.sqlite is ${data === null ? "missing" : "damaged: it differs from its manifest"}`,
      1,
      "db.sqlite",
      { hint: OTHER_BACKUP_HINT },
    );
  createDirectorySync(dirname(file));
  writeFileSync(file, data);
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
export async function restoreOriginals(
  ctx: OpsContext,
  blobs: readonly BlobEntry[],
  dryRun: boolean,
  beforeWrite: () => void = () => undefined,
): Promise<string[]> {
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

/** Sets the public site to `site`: writes every key that differs, waits until each reads back, then removes the keys `site` does not know, as far as they are `removable`. */
export async function restoreDelivery(
  ctx: OpsContext,
  { site, removable }: Pick<BackedUpFiles, "site" | "removable">,
  dryRun: boolean,
  beforeWrite: () => void = () => undefined,
): Promise<{ written: string[]; removed: string[] }> {
  const live = new Map((await deliveryFiles(ctx)).map((info) => [info.key, info]));
  const wanted = new Map(site.map((s) => [s.key, s]));
  const written: string[] = [];
  for (const entry of site) {
    if (await holdsVersion(ctx, live.get(entry.key), entry)) continue;
    written.push(entry.key);
    if (dryRun) continue;
    beforeWrite();
    await transfer(ctx.backups, ctx.location + entry.object, ctx.app, entry.key, undefined, { replace: true });
  }
  if (!dryRun)
    for (const key of written) {
      const entry = wanted.get(key);
      if (entry && !(await waitForVersion(ctx, entry, live.get(key)?.etag ?? null)))
        ctx.out.warn(
          `${key} does not read back with the restored version yet, so visitors may still see the replaced one`,
          { hint: fixedText`look at the page again later; when it stays as it was, publish the document again` },
        );
    }
  const removed = [...live.keys()].filter((key) => !wanted.has(key) && removable(key));
  if (!dryRun)
    for (const key of removed) {
      beforeWrite();
      await ctx.app.delete(key);
    }
  return { written, removed };
}

/**
 * Restores a backup over the environment: refuses a replication runtime before 6 the target reports, and a backup of another Kestrel major than the environment runs
 * ({@link backupMajor}, {@link runningMajor}) unless the answer `other-major` accepts it, and warns when either major
 * is unknown; stops, unless the answer
 * `secrets-changed` accepts it, when a key the stored data depends on differs from the backup's ({@link checkSecrets});
 * verifies the backup and downloads its database, asks `unreadable-current` when the replica of the running app
 * cannot be rebuilt ({@link acceptUnreadableReplica}), stops the app, reports what the restore discards
 * (with explicit consent for access changes), takes a `pre-restore` backup of the stopped state, copies originals
 * back without deleting any, replaces the public site, puts back the stored files without deleting any, empties the login sessions of the restored database,
 * promotes it as the newest replica generation (or places it for a target that keeps its disk) and starts the app.
 * A failure after the `pre-restore` backup was written is an {@link OpsError} whose `backupId` names that backup.
 */
export async function restoreBackup(ctx: OpsContext, options: RestoreOptions): Promise<RestoreResult> {
  const prepared = await beforeStop(ctx, "the restore", () => prepareBackup(ctx, options.backupId));
  const restartHint = prepared.unreadableAccepted ? SAME_RESTORE_HINT : undefined;
  const stop = await stopTarget(ctx, { before: prepared.before, restartHint });
  return {
    ...(await whileStopped(ctx, { ...stop, restartHint }, (state) =>
      restoreStopped(ctx, prepared, stop, state, options),
    )),
    secrets: prepared.secrets,
  };
}

interface PreparedBackup {
  manifest: Manifest;
  secrets: RestoreResult["secrets"];
  restoredDb: string;
  blobs: BlobEntry[];
  files: BackedUpFiles;
  unreadableAccepted: boolean;
  before: BeforeStop;
}

async function prepareBackup(ctx: OpsContext, backupId: string): Promise<PreparedBackup> {
  const manifest = await readManifest(ctx, backupId);
  if (manifest === null) throw missingBackup(backupId);
  if (manifest.env !== ctx.envName)
    throw new OpsError(`backup ${backupId} belongs to environment ${manifest.env}, not ${ctx.envName}`, 1, backupId, {
      hint: OTHER_BACKUP_HINT,
    });
  await checkBackupSite(ctx, manifest);
  if (manifest.db === null) throw noDatabase(manifest);
  if (manifest.site.prefix !== ctx.env.app.deliveryPrefix)
    throw new OpsError(
      `backup ${manifest.id} holds the delivery prefix ${manifest.site.prefix}, the public site is now under ${ctx.env.app.deliveryPrefix}; restoring it would write under the old prefix and empty the current one`,
      1,
      "deliveryPrefix",
      {
        hint: fixedText`choose a backup taken since the prefix changed, or set the prefix back in the configuration of the app, and in app.deliveryPrefix when the environment sets it`,
      },
    );
  refuseRuntimeBefore6(runtimeVersion(await ctx.target.describe()));
  await checkMajor(ctx, manifest);
  const secrets = await checkSecrets(ctx, manifest);
  const check = await verifyBackup(ctx, manifest.id);
  if (!check.ok)
    throw new OpsError(
      `backup ${manifest.id} failed verification: ${check.problems.map((p) => `${p.element}: ${p.message}`).join("; ")}`,
      1,
      check.problems[0]?.element,
      { hint: OTHER_BACKUP_HINT },
    );
  warnLacking(ctx, manifest, "the restore");
  await checkTransport(ctx);
  const restoredDb = ctx.workspace.path("backup.db");
  await downloadDb(ctx, manifest, restoredDb);
  const blobs = await entries<BlobEntry>(ctx, ctx.location + keys.blobs(manifest.id));
  const files = sortBackedUp(
    ctx,
    manifest,
    await entries<SiteEntry>(ctx, ctx.location + keys.site(manifest.id)),
    await storedEntries(ctx, manifest),
  );
  const unreadableAccepted = await acceptUnreadableReplica(ctx);
  await ctx.journal.record("restore", "started", { backupId: manifest.id, ...lackingRecord(manifest) });
  await confirm(
    ctx.answers,
    "confirm",
    fixedText`restore ${literal(manifest.id)} (${literal(new Date(manifest.createdAt).toISOString())}) over ${literal(ctx.envName)}: the app stops now`,
  );
  return { manifest, secrets, restoredDb, blobs, files, unreadableAccepted, before: await prepareStop(ctx) };
}

/** The way out of a restore that failed after it was accepted over a replica nobody can read, so the app may not start from it. */
export const SAME_RESTORE_HINT = fixedText`run the same restore again: it brings back the chosen state without the replica that cannot be read`;

/** How far a restore got: whether it changed the app's store, started the app, and which `pre-restore` backup it wrote. */
export interface RestoreState {
  changed: boolean;
  started: boolean;
  safetyBackup: string | null;
}

/**
 * Runs `work` on the app `stop` stopped. When it fails, the output says whether the store changed and whether the
 * app started again; an app that was running is started again when nothing changed, with `restartHint` as the way out
 * when that fails, and the error names the `pre-restore` backup once one was written.
 */
export async function whileStopped<T>(
  ctx: OpsContext,
  stop: { wasRunning: boolean; restartHint: string | undefined },
  work: (state: RestoreState) => Promise<T>,
): Promise<T> {
  const state: RestoreState = { changed: false, started: false, safetyBackup: null };
  try {
    return await work(state);
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    const undo =
      state.safetyBackup === null
        ? literal("")
        : literal(`, or restore the pre-restore backup ${state.safetyBackup}, which discards what was saved since`);
    if (state.started)
      ctx.out.error(
        `the restore ${state.changed ? "changed the store and " : ""}started the app again before it failed`,
        { hint: fixedText`check the site${undo}` },
      );
    else if (state.changed)
      ctx.out.error(
        "the restore stopped after it changed the store: a part of the restored state is in place, and the app stays stopped",
        { hint: fixedText`run the restore again${undo}` },
      );
    else {
      ctx.out.error(
        `the restore stopped before it changed the store${stop.wasRunning ? "; starting the app again" : ""}`,
      );
      if (stop.wasRunning) await startAfterFailure(ctx, stop.restartHint);
    }
    if (state.safetyBackup !== null)
      throw new OpsError(
        describeFailure(error, "the restore"),
        error instanceof OpsError ? error.exitCode : 1,
        error instanceof OpsError ? error.element : undefined,
        { backupId: state.safetyBackup, cause: error },
      );
    throw error;
  }
}

/** The stopped replica's state: its newest generation rebuilt into `file`, or why it cannot be read, `accepted` when the restore over it was accepted before the stop; `unfinished` names unfinished placements on top of it. */
export type Current = (
  { kind: "readable"; seal: SealReport; file: string } | { kind: "unreadable"; reason: string; accepted: boolean }
) & { unfinished: string[] };

/** Reads the stopped replica: skips and names unfinished placements on top, classifies the seal of the newest generation and rebuilds it, asking about an unsealed stop when it can be read. */
export async function readCurrent(ctx: OpsContext, stop: Stopped, accepted: boolean): Promise<Current> {
  const prefix = ctx.env.app.replicaPrefix;
  let unfinished: string[] = [];
  let seal: SealReport;
  try {
    const gens = await stableGenerations(ctx.app, prefix, ctx.poll);
    unfinished = await unfinishedPlacements(ctx, gens);
    for (const name of unfinished)
      ctx.out.warn(
        `generation ${name} is an unfinished placement of an earlier restore (a snapshot without origin.json); this restore reads the generation before it and places a complete one after it`,
      );
    const newest = gens[gens.length - unfinished.length - 1];
    if (!newest)
      return {
        kind: "unreadable",
        reason: `the replica under ${prefix} has no generation${unfinished.length > 0 ? " besides the unfinished placement" : ""}`,
        accepted,
        unfinished,
      };
    seal = sealOfStop(
      await sealOf(ctx.app, prefix, newest, runtimeVersion(await ctx.target.describe()), ctx.poll, (generation) =>
        placedUnstarted(ctx, generation),
      ),
      stop.sealedBefore,
    );
  } catch (caught) {
    const cause = await failureOf(ctx, caught);
    if (cause instanceof OpsError) return { kind: "unreadable", reason: cause.message, accepted, unfinished };
    throw cause;
  }
  let file: string;
  try {
    ({ file } = await rebuildOnce(ctx, seal.listed));
  } catch (cause) {
    if (cause instanceof OpsError) return { kind: "unreadable", reason: cause.message, accepted, unfinished };
    throw cause;
  }
  await acceptSeal(ctx, seal, stop.stoppedAt);
  return { kind: "readable", seal, file, unfinished };
}

const NO_COPY = "no backup holds their present version";

function reportStored(ctx: OpsContext, manifest: Manifest, stored: StoredRestore): Record<string, unknown> {
  warnKept(ctx, manifest.id, stored.kept, NO_COPY);
  warnFailed(ctx, manifest.id, stored.failed);
  return {
    storedWritten: stored.written.length,
    storedKept: stored.kept,
    storedFailed: stored.failed,
    storedLeft: stored.left,
  };
}

async function restoreStopped(
  ctx: OpsContext,
  { manifest, restoredDb, blobs, files, unreadableAccepted }: PreparedBackup,
  stop: Stopped,
  state: RestoreState,
  options: RestoreOptions,
): Promise<Omit<RestoreResult, "secrets">> {
  const current = await readCurrent(ctx, stop, unreadableAccepted);
  const originals = await restoreOriginals(ctx, blobs, true);
  const delivery = await restoreDelivery(ctx, files, true);
  const planned = await restoreStored(ctx, files, { replaces: () => options.noSafetyBackup !== true, dryRun: true });
  const unchangedStore =
    originals.length === 0 &&
    delivery.written.length === 0 &&
    delivery.removed.length === 0 &&
    planned.written.length === 0;
  const startable =
    current.unfinished.length === 0 &&
    (current.kind === "unreadable" ||
      !namedByTimeAlone(current.seal.generation) ||
      current.seal.listed.files["origin.json"] !== undefined);
  const loss = await reportLoss(
    ctx,
    current,
    restoredDb,
    manifest.source.lastFrameAt ?? manifest.createdAt,
    "the backup",
    (report) => !(report.identical && unchangedStore && startable),
  );

  const referenced = new Set(blobs.map((b) => b.key));
  const newerOriginals = AreaMap.of(ctx.env)
    .only("originals", await ctx.app.list(ctx.env.app.mediaPrefix))
    .map((info) => info.key)
    .filter((k) => !referenced.has(k));
  if (newerOriginals.length > 0)
    ctx.out.info(
      `${newerOriginals.length} original(s) in the store are not in the backup and stay: ${newerOriginals.slice(0, 10).join(", ")}${newerOriginals.length > 10 ? ", …" : ""}`,
    );
  const base: Omit<RestoreResult, "secrets"> = {
    backupId: manifest.id,
    noop: false,
    loss,
    safetyBackup: null,
    sessionsDeleted: 0,
    originalsRestored: originals,
    newerOriginals,
    delivery,
    stored: planned,
    promoted: null,
    acknowledgement: null,
  };
  if (loss?.identical === true && unchangedStore && startable) {
    const noop = [planned.kept, planned.failed, planned.left].every((files) => files.length === 0);
    ctx.out.info(
      noop
        ? "nothing differs from the backup apart from login sessions, which stay; starting the app again"
        : "the database, the originals and the public site are those of the backup apart from login sessions, which stay; starting the app again",
    );
    const from =
      current.kind === "readable" &&
      ctx.target.transport === "promote" &&
      (await isUnacknowledgedPromotion(ctx.app, ctx.env.app.replicaPrefix, current.seal.listed))
        ? current.seal.listed
        : null;
    if (current.kind === "readable" && current.seal.state === "placed")
      await recordPlacement(ctx, current.seal.generation);
    if (from !== null) await waitUntilStartable(ctx, from.at, await appClock(ctx));
    await ctx.journal.record(
      "start",
      "started",
      current.kind === "readable" ? { generation: current.seal.generation } : {},
    );
    await startTarget(ctx, () => {
      state.started = true;
    });
    await recordQuietly(ctx, "restore", "done", {
      backupId: manifest.id,
      noop,
      ...reportStored(ctx, manifest, planned),
    });
    return { ...base, noop };
  }

  const clock = await transportClock(ctx);
  const safetyBackup = await writeSafetyBackup(ctx, current, stop.stoppedAt, state, options.noSafetyBackup === true);
  const beforeWrite = (): void => {
    state.changed = true;
  };
  await restoreOriginals(ctx, blobs, false, beforeWrite);
  await restoreDelivery(ctx, files, false, beforeWrite);
  const held =
    safetyBackup === null || files.stored.length === 0
      ? new Map<string, string>()
      : await heldVersions(ctx, safetyBackup);
  const stored = await restoreStored(ctx, files, {
    replaces: (current) => held.get(current.key) === current.etag,
    beforeWrite,
  });
  await ctx.journal.record("blobs", "done", {
    originals: originals.length,
    deliveryWritten: delivery.written.length,
    deliveryRemoved: delivery.removed.length,
    ...reportStored(ctx, manifest, stored),
  });

  const placed = await placeAndStart(ctx, restoredDb, clock, manifest.id, state);
  await recordQuietly(ctx, "restore", "done", {
    backupId: manifest.id,
    safetyBackup,
    acknowledgement: placed.acknowledgement,
  });
  return { ...base, stored, safetyBackup, ...placed };
}

/**
 * Reports what replacing the current database with `restoredDb` discards or reverts, since `since`, with `point`
 * naming the restored state in the report. Asks for `access-changes` when `needsConsent` holds for the report and the
 * environment is `production` or access changes; over an unreadable current database it resolves to null, and unless
 * that was accepted before the stop it says so and asks ({@link confirmUnreadable}); when the comparison itself
 * fails, it warns, asks for `access-changes` in every environment and resolves to null.
 */
export async function reportLoss(
  ctx: OpsContext,
  current: Current,
  restoredDb: string,
  since: number,
  point: string,
  needsConsent: (loss: LossReport) => boolean,
): Promise<LossReport | null> {
  if (current.kind === "unreadable") {
    const lines = [
      fixedText`the current database cannot be read: ${current.reason}`,
      fixedText`what was saved after the restored state is discarded: it cannot be listed, and the pre-restore backup holds the originals and delivery keys but no database`,
    ];
    if (!current.accepted) for (const line of lines) ctx.out.warn(line);
    await ctx.journal.record("loss-report", "failed", { error: current.reason });
    if (!current.accepted) await confirmUnreadable(ctx, lines);
    return null;
  }
  let loss: LossReport;
  try {
    loss = lossReport(current.file, restoredDb, since);
  } catch (cause) {
    const reason = describeFailure(cause, "comparing the two databases");
    const lines = [
      fixedText`the loss report cannot be built, so what this restore discards is unknown: ${reason}`,
      fixedText`access changes cannot be listed; every login session ends; everyone signs in again`,
    ];
    for (const line of lines) ctx.out.warn(line);
    await ctx.journal.record("loss-report", "failed", { error: reason });
    await confirm(ctx.answers, "access-changes", fixedLines(lines));
    return null;
  }
  const lines = describeLoss(ctx, loss, point);
  await ctx.journal.record("loss-report", "done", {
    tables: loss.tables,
    auditEntriesAfter: loss.auditEntriesAfter,
    access: loss.access,
  });
  if (needsConsent(loss) && (ctx.env.production || hasAccessChanges(loss)))
    await confirm(
      ctx.answers,
      "access-changes",
      fixedLines([...lines, fixedText`every login session ends; everyone signs in again`]),
    );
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
  } else if (!ctx.target.installDatabase) throw noTransport(ctx);
  return clock;
}

/** Writes and verifies the `pre-restore` backup of the stopped state into `state`, or warns and resolves to null when `skip` is set. */
export async function writeSafetyBackup(
  ctx: OpsContext,
  current: Current,
  stoppedAt: number,
  state: RestoreState,
  skip: boolean,
): Promise<string | null> {
  if (skip) {
    ctx.out.warn(
      "no pre-restore backup is written (--no-safety-backup), so nothing brings back the state this restore replaces",
    );
    return null;
  }
  const mode: BackupMode =
    current.kind === "unreadable"
      ? { kind: "unreadable", reason: current.reason, stoppedAt }
      : { kind: "stopped", seal: current.seal, stoppedAt };
  let written: BackupResult;
  try {
    written = await createBackup(ctx, { kind: "pre-restore", mode, pinFor: ctx.runId });
  } catch (caught) {
    const cause = await failureOf(ctx, caught);
    if (!(cause instanceof Interrupted))
      ctx.out.error(
        "the pre-restore backup failed, so nothing was restored; with --no-safety-backup the restore runs without one, and then nothing brings back the state it replaces",
      );
    throw cause;
  }
  state.safetyBackup = written.id;
  ctx.out.info(
    fixedText`pre-restore backup ${literal(written.id)} written and ${literal(verifiedText(written.verification))}`,
  );
  return written.id;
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
export async function placeAndStart(
  ctx: OpsContext,
  restoredDb: string,
  clock: ServerClock | null,
  source: string,
  state: RestoreState,
): Promise<Placed> {
  const beforeWrite = (): void => {
    state.changed = true;
  };
  const sessionsDeleted = deleteSessions(restoredDb);
  const prepared = ctx.workspace.path("restore.db");
  vacuumInto(restoredDb, prepared);
  const problem = integrityProblem(prepared);
  if (problem !== null)
    throw new OpsError(
      `the database to restore ${problem.text}`,
      1,
      "db.sqlite",
      problem.damaged ? { hint: fixedText`choose another backup or an earlier time` } : { cause: problem.cause },
    );
  let promoted: Promoted | null = null;
  let ack: Acknowledgement | null = null;
  if (clock !== null) {
    promoted = await promote({
      store: ctx.app,
      prefix: ctx.env.app.replicaPrefix,
      target: ctx.target,
      database: prepared,
      origin: { kind: "restore", source },
      workDir: ctx.workspace.dir,
      signingKey: ctx.replicaSigningKey,
      serverNow: clock.now,
      skewMs: clock.skewMs,
      clock: ctx.clock,
      poll: ctx.poll,
      beforePlace: async (generation) => {
        await recordPlacement(ctx, generation);
        beforeWrite();
      },
    });
    await ctx.journal.record("promote", "done", { generation: promoted.generation, sha256: promoted.sha256 });
    await waitUntilStartable(ctx, promoted.at, clock);
  } else {
    if (!ctx.target.installDatabase) throw noTransport(ctx);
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
      ctx.out.warn(
        `the restore is done and the app started again, but checking whether it acknowledged ${promoted.generation} failed: ${messageOf(cause)}`,
        notesOf(cause),
      );
    }
  }
  return { sessionsDeleted, promoted, acknowledgement: ack };
}

async function isUnacknowledgedPromotion(store: ObjectStore, prefix: string, generation: Generation): Promise<boolean> {
  if (
    generation.files["origin.json"] === undefined &&
    (await store.get(markerKey(prefix, generation.name, "origin"))) === null
  )
    return false;
  return (
    generation.files["applied.json"] === undefined &&
    (await store.get(markerKey(prefix, generation.name, "applied"))) === null
  );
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
  ctx.out.warn(
    `the app did not acknowledge ${promoted.generation} within ${seconds} s (update.syncWindowSeconds) after it became ready: a runtime writes ${markerKey(prefix, promoted.generation, "applied")} at the end of its first successful replication.sync after a boot run that reported the restore, and reports the restore again at every start until it is written`,
    {
      hint: fixedText`look for that key later; when it does not appear, look for a failed boot run or replication.sync in the log of the app`,
    },
  );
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
export async function restoreToLocal(
  ctx: OpsContext,
  options: LocalRestoreOptions,
): Promise<{ file: string; sessionsDeleted: number; scrubbed: ScrubbedRows | null; originals: number }> {
  const dir = resolve(options.dir);
  const file = join(dir, "kestrel.db");
  if (options.withMedia && options.backupId === null)
    throw new OpsError("--with-media needs --backup <id>", 2, "--with-media");
  if (existsSync(file))
    throw new OpsError(`${file} exists already, and a local copy replaces nothing`, 1, file, {
      hint: fixedText`choose an empty directory`,
    });
  const source = ctx.workspace.path("local-source.db");
  let blobs: BlobEntry[] = [];
  if (options.backupId === null && options.point !== undefined) {
    const chosen = await replicaPoint(ctx, options.point);
    for (const line of cutWarnings(chosen)) ctx.out.warn(line);
    const built = await buildPoint(
      ctx.app,
      ctx.env.app.replicaPrefix,
      buildable(chosen),
      source,
      chosen.at,
      ctx.replicaSigningKey,
    );
    reportUnchecked(ctx, built);
    ctx.out.info(
      fixedText`generation ${literal(built.generation)} rebuilt up to ${literal(new Date(built.at).toISOString())} (${built.segments} segment(s))`,
    );
  } else if (options.backupId === null) {
    const gens = await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll);
    const unfinished = await unfinishedPlacements(ctx, gens);
    for (const name of unfinished)
      ctx.out.warn(
        `generation ${name} is an unfinished placement of a restore that failed (a snapshot without origin.json); the copy holds the generation before it`,
      );
    const newest = gens[gens.length - unfinished.length - 1];
    if (!newest)
      throw noGeneration(ctx.env.app.replicaPrefix, unfinished.length > 0 ? " besides the unfinished placement" : "");
    reportUnchecked(
      ctx,
      await buildDatabase(
        ctx.app,
        ctx.env.app.replicaPrefix,
        await completeGeneration(ctx.app, ctx.env.app.replicaPrefix, newest, ctx.poll),
        source,
        undefined,
        ctx.replicaSigningKey,
      ),
    );
  } else {
    const manifest = await readManifest(ctx, options.backupId);
    if (manifest === null) throw missingBackup(options.backupId);
    await downloadDb(ctx, manifest, source);
    blobs = await entries<BlobEntry>(ctx, ctx.location + keys.blobs(manifest.id));
    if (options.withMedia && blobs.length !== manifest.blobs.count)
      throw new OpsError(
        `blobs.jsonl of backup ${manifest.id} ${entryCountMismatch(blobs.length, manifest.blobs.count)}, so the originals it lists are incomplete; the backup fails verification`,
        1,
        "blobs.jsonl",
        { hint: OTHER_BACKUP_HINT },
      );
    if (options.withMedia && manifest.stored !== undefined && manifest.stored.count > 0)
      ctx.out.info(
        fixedText`the backup also holds ${amountOf([manifest.stored])} outside the originals, which a local copy leaves out: ${describeGroups(manifest.stored.groups)}`,
      );
  }
  const sessionsDeleted = options.keepSessions ? 0 : deleteSessions(source);
  const scrubbed = options.scrubAccounts === true ? scrubAccounts(source) : null;
  if (options.withMedia) {
    const twins = caseTwins(blobs);
    const first = twins[0];
    if (first !== undefined && ignoresCase(dir))
      throw new OpsError(
        `${dir} does not tell apart names that differ only in case, and the backup holds originals whose keys do: ${twins.map((pair) => pair.join(" and ")).join("; ")}`,
        1,
        first[0],
        { hint: fixedText`restore into a directory on a case-sensitive file system` },
      );
    const bytes = blobs.reduce((n, b) => n + b.size, 0);
    await confirm(
      ctx.answers,
      "confirm",
      fixedText`download ${blobs.length} original(s), ${literal((bytes / 1024 / 1024).toFixed(1))} MiB, into ${dir}/blobs`,
    );
  }
  const createdDirs: string[] = [];
  const makeDir = (path: string): void => {
    const first = createDirectorySync(path, { mode: 0o700 });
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
        if (data === null)
          throw new OpsError(
            `backup object ${entry.object} is missing, so the copy would lack original ${entry.key}`,
            1,
            entry.key,
            { hint: OTHER_BACKUP_HINT },
          );
        const out = join(dir, "blobs", entry.key);
        if (!resolve(out).startsWith(join(dir, "blobs") + "/"))
          throw new OpsError(
            `refusing to write ${entry.key} outside ${dir}/blobs: the key leads out of the directory`,
            1,
            entry.key,
          );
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
