import { renameSync, writeFileSync } from "node:fs";
import { AreaMap, prefixesOf } from "../areas.ts";
import { readManifest, readSeal } from "../backup.ts";
import { failureOf, READY_HINT, recordQuietly, startTarget } from "../context.ts";
import { messageOf, notesOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { hex, keys, parseJsonOrNull, type Manifest, type SealState, type SiteEntry } from "../layout.ts";
import { newestPlaced, placedByUpdate } from "../placements.ts";
import {
  checkBackupSite,
  markerKey,
  namedByTimeAlone,
  promote,
  readAcknowledgement,
  refuseRuntimeBefore6,
  stableGenerations,
  type Promoted,
} from "../replica.ts";
import { restoreDelivery, restoreOriginals } from "../restore.ts";
import { appClock, checkClockForPromotion, waitUntilStartable, type ServerClock } from "../serverTime.ts";
import { deleteSessions, discardDatabase, sha256 } from "../sqlite.ts";
import { stopTarget } from "../stop.ts";
import { stableList, type ObjectInfo } from "../store.ts";
import {
  deliveryFiles,
  lackingRecord,
  readableEntries,
  restoreStored,
  sortBackedUp,
  warnFailed,
  warnKept,
  warnLacking,
  type BackedUpFiles,
} from "../stored.ts";
import { releaseUnfinishedBackups, releaseUpdatePin } from "./cleanup.ts";
import { cutoverDatabase, cutoverEntries, recordedConfiguration } from "./cutover.ts";
import { guardedSince, guardRollback, reasonData } from "./guard.ts";
import { abortStartedPrevious } from "./resumeAction.ts";
import { holdsUpdatePin } from "./savedCode.ts";
import { readUpdateRun, reportOf } from "./journal.ts";
import { updateKeys } from "./layout.ts";
import { sealedBeforeStops, stoppedVersions, type StartedPrevious } from "./previousStart.ts";
import { runtimeOf } from "./plan.ts";
import {
  endedOnlyBy,
  EndedOnlyByError,
  guardedOwnUpTo,
  guardedUpTo,
  unlessNamed,
  warnSavedBelow,
} from "./startedByHand.ts";
import { stoppedAfterRollback } from "./status.ts";
import { laterDeploys, recordSuperseded } from "./superseded.ts";
import type { ConfigurationRestore, ReadyProbe, RecordedConfiguration } from "./target.ts";
import {
  OPEN_STATES,
  UPDATE_EXIT,
  type DerivedReport,
  type RollbackReason,
  type RollbackResult,
  type RollbackStep,
  type UpdateContext,
  type UpdateExitCode,
  type UpdateOutcome,
  type UpdateRecord,
  type UpdateRun,
  type UpdateRunState,
} from "./types.ts";
import { fixedText, literal } from "../redact.ts";
import { restoreConfiguration } from "../secrets.ts";

export { previousReleaseStart, startedPrevious, type StartedPrevious } from "./previousStart.ts";

const DELIVERY_PASSES = 5;

type RollbackJournalStep = RollbackStep | "rollback" | "unpin";

const record = (
  ctx: UpdateContext,
  step: RollbackJournalStep,
  state: UpdateRecord["state"],
  data: Record<string, unknown> = {},
): Promise<void> => ctx.journal.record(step, state, data);

const recordFailure = (ctx: UpdateContext, step: RollbackJournalStep, data: Record<string, unknown>): Promise<void> =>
  recordQuietly(ctx, step, "failed", data);

const sleepOf = (ctx: UpdateContext): ((ms: number) => Promise<void>) =>
  ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

async function holdsEntry(ctx: UpdateContext, info: ObjectInfo, entry: SiteEntry): Promise<boolean> {
  if (info.size !== entry.size) return false;
  if (info.etag === entry.etag || info.etag === entry.objectEtag) return true;
  const live = await ctx.app.get(info.key);
  const copy = await ctx.backups.get(ctx.location + entry.object);
  return live !== null && copy !== null && sha256(live) === sha256(copy);
}

async function replaceDelivery(
  ctx: UpdateContext,
  files: BackedUpFiles,
  clock: ServerClock,
): Promise<RollbackResult["delivery"]> {
  const written = new Set<string>();
  const removed = new Set<string>();
  const { site } = files;
  const wanted = new Map(site.map((entry) => [entry.key, entry]));
  for (let pass = 1; ; pass++) {
    const startedAt = clock.now();
    const done = await restoreDelivery(ctx, files, false);
    done.written.forEach((key) => written.add(key));
    done.removed.forEach((key) => removed.add(key));
    const live = (await deliveryFiles(ctx)).filter((info) => wanted.has(info.key) || files.removable(info.key));
    const stray: string[] = [];
    for (const info of live) {
      const entry = wanted.get(info.key);
      if (
        entry === undefined ||
        (info.lastModified >= startedAt - 1000 && !(await holdsEntry(ctx, info, entry))) ||
        info.size !== entry.size
      )
        stray.push(info.key);
    }
    const listed = new Set(live.map((info) => info.key));
    stray.push(...site.filter((entry) => !listed.has(entry.key)).map((entry) => entry.key));
    if (stray.length === 0) return { written: [...written].sort(), removed: [...removed].sort(), relisted: pass };
    if (pass >= DELIVERY_PASSES)
      throw new OpsError(
        `the delivery prefix ${ctx.env.app.deliveryPrefix} still changed after ${pass} replacements (${stray.slice(0, 5).join(", ")}): a render keeps writing`,
        1,
        ctx.env.app.deliveryPrefix,
        { hint: fixedText`check that no instance of the app runs` },
      );
    ctx.out.warn(
      `${stray.length} key(s) under ${ctx.env.app.deliveryPrefix} changed while it was replaced, such as ${stray[0] ?? ""}; replacing it again`,
    );
    await sleepOf(ctx)(ctx.poll.delayMs ?? 1000);
  }
}

const DERIVED_SAMPLE = 20;

async function compareDerived(ctx: UpdateContext, manifest: Manifest): Promise<RollbackResult["derived"]> {
  const recorded = new Map((await cutoverEntries(ctx, manifest, "derived")).map((entry) => [entry.key, entry]));
  const added = new Set<string>();
  const changed = new Set<string>();
  const seen = new Set<string>();
  const areas = AreaMap.of(ctx.env);
  for (const prefix of prefixesOf(ctx.env.app.areas.derived)) {
    for (const info of areas.only("derived", await stableList(ctx.app, prefix, ctx.poll))) {
      seen.add(info.key);
      const entry = recorded.get(info.key);
      if (entry === undefined) added.add(info.key);
      else if (entry.etag !== info.etag || entry.size !== info.size) changed.add(info.key);
    }
  }
  const missing = [...recorded.keys()].filter((key) => !seen.has(key));
  return { added: [...added].sort(), changed: [...changed].sort(), missing: missing.sort() };
}

async function reportDerived(ctx: UpdateContext, manifest: Manifest): Promise<RollbackResult["derived"]> {
  try {
    return await compareDerived(ctx, manifest);
  } catch (cause) {
    if (cause instanceof Interrupted) throw cause;
    ctx.out.warn(
      fixedText`the derived files could not be compared with the cutover backup ${literal(manifest.id)}: ${messageOf(cause)}; the release writes them again`,
      notesOf(cause),
    );
    return { added: [], changed: [], missing: [], problem: messageOf(cause) };
  }
}

function derivedRecord(derived: RollbackResult["derived"]): DerivedReport {
  return {
    ...(derived.problem === undefined ? {} : { problem: derived.problem }),
    added: derived.added.length,
    changed: derived.changed.length,
    missing: derived.missing.length,
    keys: {
      added: derived.added.slice(0, DERIVED_SAMPLE),
      changed: derived.changed.slice(0, DERIVED_SAMPLE),
      missing: derived.missing.slice(0, DERIVED_SAMPLE),
    },
  };
}

async function stopAndSeal(ctx: UpdateContext, run: UpdateRun): Promise<SealState> {
  const running = stoppedVersions(run);
  const before = await ctx.target.status();
  if (before.state !== "stopped" || before.instances > 0) {
    const stop = await stopTarget(ctx);
    const seal = await ctx.steps
      .waitForSeal(ctx, stop.stoppedAt, running, stop.sealedBefore)
      .catch((cause: unknown) => {
        if (cause instanceof Interrupted) throw cause;
        ctx.out.warn(
          `the stopped replica could not be read, so it is not known whether the app shipped its last changes: ${messageOf(cause)}`,
          notesOf(cause),
        );
        return null;
      });
    await record(
      ctx,
      "seal",
      "done",
      seal === null ? { state: "unreadable" } : { state: seal.state, generation: seal.generation },
    );
    return seal?.state ?? "unreadable";
  }
  await record(ctx, "stop", "skipped", { reason: "the app is stopped" });
  const seal = await readSeal(ctx, runtimeOf(running), sealedBeforeStops(run)).catch((cause: unknown) => {
    if (cause instanceof Interrupted) throw cause;
    return null;
  });
  const state = seal?.state ?? "unreadable";
  await record(
    ctx,
    "seal",
    state === "sealed" ? "skipped" : "done",
    seal === null ? { state } : { state, generation: seal.generation },
  );
  return state;
}

const PREVIOUS_RELEASE_HINT = fixedText`deploy the previous release again and start it`;

const notReady = (ready: ReadyProbe): OpsError =>
  new OpsError(
    `the previous release started, but its readiness check answers ${ready.outcome}${ready.status === null ? "" : ` (${ready.status})`}`,
    1,
    "target",
    { hint: READY_HINT },
  );

async function restoreDroplet(
  ctx: UpdateContext,
  run: UpdateRun,
  recorded: RecordedConfiguration | null,
): Promise<boolean> {
  const wanted = run.previousDroplet ?? recorded?.droplet ?? null;
  if (wanted === null) {
    await record(ctx, "restore-droplet", "failed", { reason: "the run recorded no previous droplet" });
    ctx.out.error("the run recorded no previous droplet; the app stays stopped on the cutover state", {
      hint: PREVIOUS_RELEASE_HINT,
    });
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
    ctx.out.error(`${reason}; the app stays stopped on the cutover state`, { hint: PREVIOUS_RELEASE_HINT });
    return false;
  }
  const file = ctx.workspace.path(`droplet-${wanted}`);
  writeFileSync(file, bits, { mode: 0o600 });
  const uploaded = await ctx.target.restoreDroplet(file);
  await ctx.target.setDroplet(uploaded);
  await record(ctx, "restore-droplet", "done", { droplet: uploaded, savedAs: key, replaces: wanted });
  return true;
}

async function verifyPrevious(
  ctx: UpdateContext,
  promoted: Pick<Promoted, "generation" | "nonce">,
): Promise<Record<string, unknown>> {
  const ready = await ctx.target.probeReady();
  if (ready.outcome !== "ready") throw notReady(ready);
  const sleep = sleepOf(ctx);
  const deadline = ctx.clock() + ctx.update.syncWindowSeconds * 1000;
  for (;;) {
    if ((await readAcknowledgement(ctx.app, ctx.env.app.replicaPrefix, promoted)) === "applied")
      return { ready: ready.status, provenance: "applied", generation: promoted.generation };
    if (ctx.clock() >= deadline) break;
    await sleep(ctx.poll.delayMs ?? 1000);
  }
  throw new OpsError(
    fixedText`the previous release did not acknowledge generation ${literal(promoted.generation)} in applied.json within ${ctx.update.syncWindowSeconds} s (update.syncWindowSeconds), so it is not known whether it runs on the restored database`,
    1,
    ctx.env.app.replicaPrefix,
    { hint: fixedText`look for a failed boot run or replication.sync in the log of the app` },
  );
}

async function refuseSavedSince(ctx: UpdateContext, run: UpdateRun): Promise<void> {
  const ends = await endedOnlyBy(ctx, run);
  if (ends !== null) throw new EndedOnlyByError(ends.text, 1, "rollback");
  const guarded = guardedUpTo(run);
  if (guarded === "") return;
  const since = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).filter((g) => g.name > guarded);
  const placed = (await newestPlaced(ctx, since))?.name ?? guarded;
  const saved = since.filter((g) => g.name > placed && !namedByTimeAlone(g.name)).at(-1);
  if (saved !== undefined)
    throw new OpsError(
      fixedText`the app was started by hand after the rollback had stopped it, and it saved generation ${literal(saved.name)} since, which neither the question of the rollback nor its pre-restore backup covers; nothing was promoted over it`,
      1,
      `gen/${saved.name}`,
    );
}

async function warnSavedDuringPlacement(
  ctx: UpdateContext,
  run: UpdateRun,
  manifest: Manifest,
  placed: string,
): Promise<void> {
  const floor = guardedOwnUpTo(run) || manifest.source.generation;
  if (floor === null) return;
  await warnSavedBelow(ctx, floor, placed, (saved) => {
    const restore = fixedText`kestrel restore --generation ${literal(saved)} --env ${literal(ctx.envName)}`;
    const below = run.records
      .filter(
        (r) =>
          r.state === "done" &&
          (r.step === "promote" || r.step === "re-promote") &&
          typeof r.data.generation === "string" &&
          r.data.generation < saved,
      )
      .at(-1);
    const restored = run.records.some(
      (r) => r.step === "restore-droplet" && (r.state === "done" || r.state === "skipped") && r.seq > (below?.seq ?? 0),
    );
    if (below?.step === "re-promote" && !restored) return fixedText`enter again what is missing`;
    return below?.step === "promote"
      ? fixedText`run update deploy --env ${literal(ctx.envName)} with the release that was rolled back, whose data it holds, then ${restore}`
      : fixedText`run ${restore} once this rollback ended`;
  });
}

async function rollBackStopped(
  ctx: UpdateContext,
  run: UpdateRun,
  manifest: Manifest,
  progress: { started: boolean },
): Promise<RollbackResult> {
  const cutover = await cutoverDatabase(ctx, manifest);
  const seal = await stopAndSeal(ctx, run);
  const current = await readUpdateRun(ctx, run.runId);
  await refuseSavedSince(ctx, current);

  const dbFile = ctx.workspace.path(`rollback-${hex(4)}.db`);
  renameSync(cutover, dbFile);
  const sessionsDeleted = deleteSessions(dbFile);
  const clock = await appClock(ctx);
  const promoted = await promote({
    store: ctx.app,
    prefix: ctx.env.app.replicaPrefix,
    target: ctx.target,
    database: dbFile,
    origin: { kind: "restore", source: manifest.id },
    workDir: ctx.workspace.dir,
    signingKey: ctx.replicaSigningKey,
    siteId: manifest.siteId,
    serverNow: clock.now,
    skewMs: clock.skewMs,
    clock: ctx.clock,
    poll: ctx.poll,
  });
  discardDatabase(dbFile);
  await record(ctx, "re-promote", "done", {
    generation: promoted.generation,
    nonce: promoted.nonce,
    sha256: promoted.sha256,
    sessionsDeleted,
  });
  await warnSavedDuringPlacement(ctx, current, manifest, promoted.generation);

  const blobs = await cutoverEntries(ctx, manifest, "blobs");
  const originalsRestored = await restoreOriginals(ctx, blobs, false);
  await record(ctx, "restore-originals", "done", { restored: originalsRestored });

  const storedList = await readableEntries(ctx.location + keys.stored(manifest.id), () =>
    cutoverEntries(ctx, manifest, "stored"),
  );
  const files = sortBackedUp(ctx, manifest, await cutoverEntries(ctx, manifest, "site"), storedList.entries, true);
  const delivery = await replaceDelivery(ctx, files, clock);
  const restored = await restoreStored(ctx, files, { replaces: () => false });
  const stored = { ...restored, failed: [...storedList.failed, ...restored.failed] };
  warnKept(ctx, manifest.id, stored.kept, "a rollback replaces no stored file");
  warnFailed(ctx, manifest.id, stored.failed);
  const derived = await reportDerived(ctx, manifest);
  await record(ctx, "restore-delivery", "done", {
    written: delivery.written.length,
    removed: delivery.removed.length,
    relisted: delivery.relisted,
    stored: { ...stored, written: stored.written.length },
    derived: derivedRecord(derived),
  });
  const differing = [...derived.added, ...derived.changed, ...derived.missing];
  if (differing.length > 0)
    ctx.out.warn(
      fixedText`derived keys differ from the cutover backup ${literal(manifest.id)}: ${derived.added.length} added, ${derived.changed.length} changed, ${derived.missing.length} missing, such as ${differing.slice(0, 5).join(", ")}; the release writes them again`,
    );

  const recorded = await recordedConfiguration(ctx, run.runId);
  let configuration: ConfigurationRestore = { set: [], removed: [], unchanged: [], unrestorable: [] };
  if (recorded === null) {
    ctx.out.warn(fixedText`run ${literal(run.runId)} recorded no configuration; the app keeps its current one`);
    await record(ctx, "restore-configuration", "skipped", { reason: "no recorded configuration" });
  } else {
    configuration = await restoreConfiguration(ctx, recorded);
    await record(ctx, "restore-configuration", "done", { ...configuration });
  }

  const result: RollbackResult = {
    ended: "stopped",
    generation: promoted.generation,
    seal,
    delivery,
    stored,
    originalsRestored,
    configuration: { set: configuration.set, removed: configuration.removed, unrestorable: configuration.unrestorable },
    derived,
  };
  if (!(await restoreDroplet(ctx, run, recorded))) {
    await record(ctx, "start", "skipped", { reason: "no previous droplet to start" });
    if (await releaseUpdatePin(ctx, manifest.id, run.runId))
      await record(ctx, "unpin", "done", { backupId: manifest.id });
    await record(ctx, "rollback", "done", { ended: "stopped", generation: promoted.generation });
    return result;
  }

  await waitUntilStartable(ctx, promoted.at, clock);
  await record(ctx, "start", "started", { generation: promoted.generation });
  progress.started = true;
  await startTarget(ctx);
  let verified: Record<string, unknown>;
  try {
    verified = await verifyPrevious(ctx, promoted);
  } catch (error) {
    await recordFailure(ctx, "rollback-verify", { message: messageOf(error) });
    throw error;
  }
  await concludeRollback(ctx, run, promoted.generation, verified);
  return { ...result, ended: "previous-release" };
}

async function concludeRollback(
  ctx: UpdateContext,
  run: UpdateRun,
  generation: string,
  verified: Record<string, unknown>,
): Promise<void> {
  const released = run.cutoverBackup !== null && (await releaseUpdatePin(ctx, run.cutoverBackup, run.runId));
  await record(ctx, "rollback-verify", "done", { phase: "rollback", ...verified });
  if (released) await record(ctx, "unpin", "done", { backupId: run.cutoverBackup });
  await record(ctx, "rollback", "done", { ended: "previous-release", generation });
}

/**
 * Brings back the cutover state of deploy run `run`, in the order of `ROLLBACK_STEPS`, opened by a `rollback` started
 * record and closed by `rollback` done. Its first step is `checkClockForPromotion`, so on a machine whose clock a
 * promotion would refuse it changes nothing but the journal, which reads `rolling-back` for `update resume`. The
 * database of the cutover backup is read next, so one that is missing or damaged stops nothing either. Then it stops
 * the app if it runs and waits for the seal after STOPPED, and ends there, the app stopped, when the replica then
 * shows what an app that was started by hand saved and no guard asked about ({@link endedOnlyBy}, or a generation
 * after {@link guardedUpTo} and after the last whole placement since, about which `update resume` asks); promotes the cutover
 * backup's database again (before any old droplet can start); copies back originals whose key holds other bytes; sets
 * the public site to the backup's and lists it again until no key is newer than the start of the replacement; puts
 * back stored files that are gone, and neither replaces nor deletes any, where a file that cannot be read or written is
 * named in a warning and in `restore-delivery` and never ends the rollback;
 * checks the derived prefixes against the backup's ETag listing; restores the recorded configuration verbatim, without
 * a question; makes the previous droplet current (uploading its saved bits when it was deleted); starts it and verifies
 * it: readiness, and provenance through `applied.json`. Without a previous droplet or its bits the rollback ends with the app stopped on the cutover state
 * (`ended: "stopped"`); then, or once the previous release runs verified, the run's update pin on the cutover backup is
 * released, and only then the journal closes the rollback, so a signal that arrives before the release leaves it to
 * `update resume`. A run that stopped the app but has no cutover backup yet promoted nothing: its rollback makes the
 * previous droplet current, starts it on the unchanged replica, checks its readiness and releases the pins on the
 * cutover backups the run did not finish. It refuses instead while the app's current droplet is the one the run staged,
 * or while the newest generation carries an `origin.json` of kind `upgrade` that no `applied.json` acknowledges.
 */
export async function rollback(ctx: UpdateContext, run: UpdateRun, reason: RollbackReason): Promise<RollbackResult> {
  if (run.cutoverBackup === null) {
    if (run.promoted !== null)
      throw new OpsError(
        fixedText`run ${literal(run.runId)} records a promotion but no cutover backup to roll back to`,
        1,
        "rollback",
        {
          hint: fixedText`run the command again, since a store may list new keys late; when it stays so, a backup from before the run brings its state back and loses what was saved after it`,
        },
      );
    return restartPrevious(ctx, run, reason);
  }
  refuseRuntimeBefore6(runtimeOf(run.versions?.from ?? null));
  const manifest = await readManifest(ctx, run.cutoverBackup);
  if (manifest === null)
    throw new OpsError(
      fixedText`the cutover backup ${literal(run.cutoverBackup)} of run ${literal(run.runId)} does not exist or is incomplete`,
      1,
      run.cutoverBackup,
    );
  await checkBackupSite(ctx, manifest);
  const lacking = lackingRecord(manifest);
  if (lacking.lacks !== undefined && !(await guardedSince(ctx, run))) warnLacking(ctx, manifest, "the rollback");
  await record(ctx, "rollback", "started", {
    phase: "rollback",
    ...reasonData(reason),
    cutoverBackup: manifest.id,
    ...lacking,
  });
  const progress = { started: false };
  try {
    await checkClockForPromotion(ctx);
    return await rollBackStopped(ctx, run, manifest, progress);
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    await recordFailure(ctx, "rollback", { message: messageOf(error) });
    ctx.out.error(
      fixedText`the rollback of run ${literal(run.runId)} did not finish: ${messageOf(error)}${unlessNamed(error, fixedText`; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} ${progress.started ? literal("verifies the started previous release again") : literal("runs it again from its first step")}`)}`,
    );
    throw error;
  }
}

/**
 * Finishes the rollback of deploy run `run` whose last attempt already started the previous release (`started`) on
 * the generation it promoted, without promoting again: once the app runs that attempt's droplet, it waits for the
 * readiness check and verifies the release as the rollback does, then releases the run's update pin on the cutover
 * backup and records `rollback` done. Resolves to null, before it changes anything, when the app does not run that
 * droplet; throws when the verification fails.
 */
export async function finishStartedRollback(
  ctx: UpdateContext,
  run: UpdateRun,
  started: StartedPrevious,
): Promise<Pick<RollbackResult, "ended" | "generation"> | null> {
  const status = await ctx.target.status();
  if (
    status.state !== "started" ||
    status.instances === 0 ||
    started.droplet === null ||
    (await ctx.target.currentDroplet()) !== started.droplet
  )
    return null;
  let verified: Record<string, unknown>;
  try {
    if (!(await ctx.target.waitReady(ctx.readyTimeoutMs)))
      throw new OpsError(
        `the previous release did not become ready within ${Math.round(ctx.readyTimeoutMs / 1000)} s: its readiness check did not pass`,
        1,
        "target",
        { hint: READY_HINT },
      );
    verified = await verifyPrevious(ctx, started);
  } catch (error) {
    await recordFailure(ctx, "rollback-verify", { phase: "rollback", message: messageOf(error) });
    throw error;
  }
  await concludeRollback(ctx, run, started.generation, verified);
  return { ended: "previous-release", generation: started.generation };
}

async function promotedInPlace(ctx: UpdateContext, run: UpdateRun): Promise<string | null> {
  if (run.stagedDroplet !== null && (await ctx.target.currentDroplet()) === run.stagedDroplet)
    return fixedText`the app's current droplet is ${literal(run.stagedDroplet)}, the one run ${literal(run.runId)} staged`;
  const newest = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1);
  if (newest === undefined) return null;
  if (!(await placedByUpdate(ctx, newest.name))) return null;
  const applied = await ctx.app.get(markerKey(ctx.env.app.replicaPrefix, newest.name, "applied"));
  if (applied === null || parseJsonOrNull(applied) === null)
    return `the newest generation ${newest.name} was placed by an update and no release acknowledged it`;
  return null;
}

async function restartPrevious(ctx: UpdateContext, run: UpdateRun, reason: RollbackReason): Promise<RollbackResult> {
  await record(ctx, "rollback", "started", { phase: "rollback", ...reasonData(reason), cutoverBackup: null });
  try {
    const promoted = await promotedInPlace(ctx, run);
    if (promoted !== null)
      throw new OpsError(
        fixedText`run ${literal(run.runId)} shows no cutover backup, but ${promoted}; the previous release does not start on it; once the journal lists the cutover backup, update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} rolls back to it`,
        1,
        "rollback",
      );
    const seal = await stopAndSeal(ctx, run);
    const generation = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1)?.name ?? "";
    const recorded = await recordedConfiguration(ctx, run.runId);
    const result: RollbackResult = {
      ended: "stopped",
      generation,
      seal,
      delivery: { written: [], removed: [], relisted: 0 },
      originalsRestored: [],
      configuration: { set: [], removed: [], unrestorable: [] },
      derived: { added: [], changed: [], missing: [] },
    };
    if (!(await restoreDroplet(ctx, run, recorded))) {
      await record(ctx, "start", "skipped", { reason: "no previous droplet to start" });
      await releaseUnfinishedBackups(ctx, run);
      await record(ctx, "rollback", "done", { ended: "stopped", generation });
      return result;
    }
    await record(ctx, "start", "started", { generation, reason: "nothing was promoted" });
    await startTarget(ctx);
    const ready = await ctx.target.probeReady();
    if (ready.outcome !== "ready") throw notReady(ready);
    await releaseUnfinishedBackups(ctx, run);
    await record(ctx, "rollback-verify", "done", { ready: ready.status, provenance: "unchanged", generation });
    await record(ctx, "rollback", "done", { ended: "previous-release", generation });
    return { ...result, ended: "previous-release" };
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    await recordFailure(ctx, "rollback", { message: messageOf(error) });
    ctx.out.error(
      fixedText`the rollback of run ${literal(run.runId)} did not finish: ${messageOf(error)}; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} runs it again from its first step`,
    );
    throw error;
  }
}

async function outcome(
  ctx: UpdateContext,
  runId: string,
  exitCode: UpdateExitCode,
  message: string,
  fallback: UpdateRunState,
  cause?: unknown,
): Promise<UpdateOutcome> {
  const run = await readUpdateRun(ctx, runId).catch(() => null);
  return {
    exitCode,
    runId,
    state: run?.state ?? fallback,
    message,
    report: run === null ? { runId, steps: [], downtimeMs: null } : reportOf(run),
    ...(cause === undefined ? {} : { notes: notesOf(cause) }),
  };
}

const ROLLBACK_FROM: ReadonlySet<UpdateRunState> = new Set([
  "down",
  "verifying",
  "halted",
  "verified",
  "accepted",
  "rolling-back",
]);

async function supersededRefusal(
  ctx: UpdateContext,
  run: UpdateRun,
  later: readonly UpdateRun[],
): Promise<string | null> {
  const open = later.find((other) => OPEN_STATES.has(other.state));
  if (open !== undefined)
    return fixedText`update run ${literal(open.runId)}, a later deploy, is ${literal(open.state)}; finish it first`;
  const newest = later.at(-1);
  if (newest === undefined || (await holdsUpdatePin(ctx, run))) return null;
  return fixedText`update run ${newest.runId}, a later deploy, superseded run ${literal(run.runId)}, which holds no pin on its cutover backup any more; roll back ${newest.runId} instead`;
}

/**
 * `update rollback`: rolls deploy run `run` back on request, through {@link guardRollback} in mode `ask`: once the
 * new release started it checks the cutover backup and the replica, stops the app, asks for the environment's name when
 * the stopped release wrote stored content (`compareWritten`; always after `accept`), and takes a
 * verified `pre-restore` backup; over a replica that cannot be read it asks before the stop. A run that later deploys of the environment
 * superseded is rolled back only while it holds the update pin on its cutover backup (the way back across a major),
 * and never while one of them is open; each superseding run is then recorded as `superseded`, so it reads
 * `rolled-back`. Exit 0 once the previous release runs verified, 1 when the rollback could not finish or was refused.
 */
export async function rollbackCommand(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome> {
  if (abortStartedPrevious(run))
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`run ${literal(run.runId)} is ${literal(run.state)}, and update abort began to start the previous release on the unchanged replica, so a rollback would discard what that release saved since; update abort --env ${literal(ctx.envName)} --run ${literal(run.runId)} ends the run and keeps it`,
      run.state,
    );
  if (!ROLLBACK_FROM.has(run.state) || run.cutoverBackup === null)
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`run ${literal(run.runId)} is ${literal(run.state)}${run.cutoverBackup === null ? literal(" without a cutover backup") : literal("")}; there is nothing to roll back${run.state === "deploying" || run.state === "down" ? literal(" (update abort ends a run before its cutover backup)") : literal("")}`,
      run.state,
    );
  const manifest = await readManifest(ctx, run.cutoverBackup);
  if (manifest === null)
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`the cutover backup ${literal(run.cutoverBackup)} of run ${literal(run.runId)} does not exist or is incomplete`,
      run.state,
    );
  const later = await laterDeploys(ctx, run);
  const superseded = await supersededRefusal(ctx, run, later);
  if (superseded !== null)
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`refusing to roll back run ${literal(run.runId)}: ${superseded}`,
      run.state,
    );
  const guarded = await guardRollback(ctx, run, manifest, "ask", { kind: "requested" });
  if (!guarded.ok) return outcome(ctx, run.runId, UPDATE_EXIT.refused, guarded.message, run.state, guarded.cause);
  await recordSuperseded(ctx, run, later);
  try {
    const result = await ctx.steps.rollback(ctx, run, { kind: "requested" });
    if (result.ended === "stopped")
      return outcome(
        ctx,
        run.runId,
        UPDATE_EXIT.refused,
        fixedText`${stoppedAfterRollback(ctx, fixedText`run ${literal(run.runId)} was rolled back to the cutover backup ${literal(manifest.id)}`, run.versions?.from ?? null)}${guarded.discarded}`,
        "rolled-back",
      );
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.done,
      fixedText`rolled back to the cutover backup ${literal(manifest.id)}; the previous release runs on generation ${literal(result.generation)}${guarded.discarded}`,
      "rolled-back",
    );
  } catch (error) {
    return outcome(
      ctx,
      run.runId,
      UPDATE_EXIT.refused,
      fixedText`the rollback did not finish: ${messageOf(error)}${unlessNamed(error, fixedText`; update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)} runs it again`)}${guarded.held}`,
      "rolling-back",
      error,
    );
  }
}
