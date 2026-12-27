import { copyFileSync, rmSync } from "node:fs";
import { acceptSeal, createBackup, readManifest } from "../backup.ts";
import { failureOf } from "../context.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { hex, unstamp } from "../layout.ts";
import { maskSecretEnv, secretEnvNames } from "../secrets.ts";
import { recordPlacement } from "../placements.ts";
import { fixedText, literal, type Redactor } from "../redact.ts";
import { confirm } from "../questions.ts";
import { dropRebuilt } from "../rebuilt.ts";
import { checkReadableSite, majorOf, promote, refuseRuntimeBefore6, stableGenerations } from "../replica.ts";
import { appClock, checkClockForPromotion, waitUntilStartable } from "../serverTime.ts";
import { discardDatabase, sha256File } from "../sqlite.ts";
import { prepareStop, stopTarget } from "../stop.ts";
import { precopy, warnMovedAreas } from "../stored.ts";
import { rollBackAutomatically } from "./automaticRollback.ts";
import { releaseUnfinishedBackups } from "./cleanup.ts";
import { checkAtCutover, checkAtGate, gateAccepted } from "./databaseCheck.ts";
import { untouchedCopy } from "./contentMigrations.ts";
import { cutoverDatabase } from "./cutover.ts";
import { startedDir } from "./databaseBoot.ts";
import { checkGate } from "./gate.ts";
import { refuseSmallDisk } from "./diskSpace.ts";
import { instanceStateOf, refuseNamedContent } from "./instanceStateTables.ts";
import { continueJournal, listUpdateRuns, readUpdateRun } from "./journal.ts";
import { outcomeOf } from "./outcome.ts";
import { UPDATE_PIN_PREFIX, updateKeys } from "./layout.ts";
import {
  computePlan,
  pinsCutover,
  planHash,
  releaseContentMigrations,
  replicaCopy,
  runtimeOf,
  sameVersions,
  versionSet,
} from "./plan.ts";
import { sealedBeforeStops } from "./previousStart.ts";
import { endedOnlyBy, warnSavedBelow } from "./startedByHand.ts";
import type { RecordedConfiguration } from "./target.ts";
import {
  UPDATE_EXIT,
  type DeployStep,
  type StartedWork,
  type UpdateContext,
  type UpdateOutcome,
  type UpdatePlan,
  type UpdateReceipt,
  type UpdateRecord,
  type UpdateRun,
  type VerifyResult,
  type VersionSet,
} from "./types.ts";
import { concludeVerify } from "./verify.ts";

type Entry = "seal" | "cutover-backup" | "migrate" | "swap" | "start" | "verify";

interface Flow {
  plan: UpdatePlan | null;
  from: VersionSet | null;
  pin: boolean;
  staged: string;
  stoppedAt: number;
  sealedBefore: readonly string[];
  cutoverBackup: string | null;
  promoted: { generation: string; nonce: string; at: number } | null;
  startedAt: number | null;
}

const record = (
  ctx: UpdateContext,
  step: DeployStep,
  state: "started" | "done" | "failed" | "skipped",
  data: Record<string, unknown> = {},
): Promise<void> => ctx.journal.record(step, state, { phase: "deploy", ...data });

async function cutoverOf(
  ctx: UpdateContext,
  backupId: string,
): Promise<{ file: string; sha256: string; siteId: string | undefined }> {
  const manifest = await readManifest(ctx, backupId);
  if (manifest?.db === null || manifest === null)
    throw new OpsError(
      `the cutover backup ${backupId} holds no database, so there is nothing to migrate from`,
      1,
      backupId,
    );
  return { file: await cutoverDatabase(ctx, manifest), sha256: manifest.db.sha256, siteId: manifest.siteId };
}

async function planOf(ctx: UpdateContext, file: string): Promise<UpdatePlan> {
  const copy = ctx.workspace.path(`plan-${hex(4)}.db`);
  copyFileSync(file, copy);
  try {
    return await computePlan(ctx, copy);
  } finally {
    discardDatabase(copy);
  }
}

const migratedFile = (ctx: UpdateContext): string => ctx.workspace.path("migrated.db");

function discardCopies(ctx: UpdateContext): void {
  for (const file of [migratedFile(ctx), untouchedCopy(migratedFile(ctx))]) discardDatabase(file);
  rmSync(startedDir(ctx), { recursive: true, force: true });
  dropRebuilt(ctx);
}

async function earlierDeploys(ctx: UpdateContext): Promise<UpdateRun[]> {
  const runs: UpdateRun[] = [];
  for (const entry of await listUpdateRuns(ctx, ctx.envName))
    if (entry.command === "update deploy" && entry.runId !== ctx.run.id)
      runs.push(await readUpdateRun(ctx, entry.runId));
  return runs;
}

async function acceptImplicitly(ctx: UpdateContext, runId: string): Promise<void> {
  const earlier = await readUpdateRun(ctx, runId);
  await continueJournal(ctx, earlier).record("accept", "done", { phase: "accept", implicit: true, by: ctx.run.id });
  const pinned = earlier.records.find((r) => r.step === "cutover-backup" && r.state === "done")?.data.pinned !== false;
  ctx.out.info(
    fixedText`update run ${literal(runId)} is accepted by this deploy${pinned && earlier.cutoverBackup !== null ? fixedText`; its cutover backup ${literal(earlier.cutoverBackup)} stays pinned until kestrel update cleanup --env ${literal(ctx.envName)} --run ${literal(runId)}` : literal("")}`,
  );
}

function fingerprintSecrets(
  redactor: Redactor,
  recorded: RecordedConfiguration,
  secretNames: ReadonlySet<string>,
): RecordedConfiguration {
  const verbatim: Array<[string, string, string | null]> = [
    ["start command", "command", recorded.command],
    ["health check endpoint", "healthCheck.endpoint", recorded.healthCheck.endpoint],
  ];
  for (const [field, element, value] of verbatim) {
    if (value !== null && redactor.holds(value))
      throw new OpsError(
        fixedText`the ${literal(field)} of the app holds a credential of the tool; the recorded configuration would keep it in the backup location, and a rollback restores it verbatim, so no fingerprint can stand in for it`,
        2,
        element,
        { hint: fixedText`move the credential into an environment variable of the app and deploy again` },
      );
  }
  return { ...recorded, env: maskSecretEnv(redactor, recorded, secretNames) };
}

async function putOnce(ctx: UpdateContext, key: string, text: string): Promise<void> {
  if ((await ctx.backups.head(key)) !== null)
    throw new OpsError(`refusing to overwrite ${key}: this run recorded the configuration already`, 1, key);
  await ctx.backups.put(key, new TextEncoder().encode(text), { contentType: "application/json" });
}

function withReceiptVersions(plan: UpdatePlan, receipt: UpdateReceipt | null): UpdatePlan {
  const from = plan.versions.from ?? receipt?.versions.from ?? null;
  return from === plan.versions.from ? plan : { ...plan, versions: { ...plan.versions, from } };
}

function stopQuestion(ctx: UpdateContext, plan: UpdatePlan): string {
  const migrations = plan.storage.length + plan.content.length;
  return fixedText`stop ${literal(ctx.envName)} now for the cutover backup${migrations > 0 ? fixedText`, ${migrations} migration(s)` : literal("")} and the start of the new release; the app stays down until the new release starts, and serves on it while the deploy verifies it; a failed verification rolls back only when the new release wrote no stored content`;
}

/**
 * Deploys the release in the order of `DEPLOY_STEPS`. While the old release serves: `gate` (with
 * `checkClockForPromotion`, so a clock the promotion would refuse ends the run before the stop), `stage` (a staging
 * failure ends the run with exit 1 and the app was never stopped), `configuration` (recorded once into the backup
 * location; a plain variable whose value holds a secret of the tool is kept only as a fingerprint, while a start
 * command or health check endpoint that holds one ends the run with exit 2, since a rollback restores both verbatim), `precopy`. The gate refuses
 * running versions that name a release before 6; they are those of `runningVersions`, or when it knows none, the
 * `versions.from` of the receipt the gate matched; it refuses a host that names stored content as instance state too
 * ({@link refuseNamedContent}). Then `stop` (after the `update-stop` answer), `seal` (waits for the
 * seal after STOPPED), `cutover-backup` (verified; it records the running versions, or without them the major of the
 * Kestrel version the seal names, 6 for a seal that names none, and no major for a replica without a seal, with a
 * warning; pinned for this run until `update cleanup` when {@link pinsCutover} says so), `migrate` (on a copy of the cutover
 * database), and `promote`, `swap` and `start` as one step without a question between them. `verify` decides: passed
 * runs `retire` and ends with exit 0; failed runs the automatic rollback ({@link rollBackAutomatically}) and ends with
 * exit 3 once it verified the cutover state, or halts with exit 1 and leaves the new release running when that release
 * wrote stored content (`compareWritten`) or what it wrote cannot be read; unverifiable halts the same way.
 */
export async function deploy(ctx: UpdateContext): Promise<UpdateOutcome> {
  let step: DeployStep = "gate";
  let stopBegun = false;
  let flow: Flow;
  try {
    await record(ctx, "gate", "started", { areas: ctx.env.app.areas });
    const planned = await computePlan(ctx, await replicaCopy(ctx, ctx.workspace.path("plan.db")));
    refuseNamedContent(ctx, ctx.workspace.path("plan.db"));
    refuseSmallDisk(ctx, ctx.workspace.path("plan.db"), planned);
    await warnMovedAreas(ctx);
    const gate = await checkGate(ctx, planned, await earlierDeploys(ctx));
    await checkClockForPromotion(ctx);
    const plan = withReceiptVersions(planned, gate.receipt);
    refuseRuntimeBefore6(runtimeOf(plan.versions.from));
    const databaseCheck = await checkAtGate(ctx, ctx.workspace.path("plan.db"), plan, gate.receipt);
    if (gate.accepts !== null) await acceptImplicitly(ctx, gate.accepts);
    await record(ctx, "gate", "done", {
      receipt: gate.receipt === null ? null : `${gate.planHash}/${gate.receipt.runId}`,
      versions: plan.versions,
      planHash: gate.planHash,
      ordinary: gate.ordinary,
      pin: pinsCutover(plan),
      releaseContent: releaseContentMigrations(ctx),
      configuration: gate.configuration,
      instanceStateTables: [...(ctx.host.instanceStateTables ?? [])],
      databaseCheck,
    });
    discardDatabase(ctx.workspace.path("plan.db"));

    step = "stage";
    await record(ctx, "stage", "started");
    const staged = await ctx.target.stage({ dir: ctx.release.dir });
    await record(ctx, "stage", "done", { droplet: staged.droplet, package: staged.package });
    ctx.out.info(fixedText`staged droplet ${literal(staged.droplet)} while the app keeps running`);

    step = "configuration";
    const droplet = await ctx.target.currentDroplet();
    const secretNames = secretEnvNames(ctx.host, ctx.update);
    const recorded = fingerprintSecrets(ctx.redactor, await ctx.target.readConfiguration(secretNames), secretNames);
    const key = updateKeys.configuration(ctx.envName, ctx.run.id);
    await putOnce(ctx, ctx.location + key, ctx.redactor.document(recorded, 2) + "\n");
    await record(ctx, "configuration", "done", { droplet, key });

    step = "precopy";
    await record(ctx, "precopy", "started");
    const copied = await precopy(ctx);
    await record(ctx, "precopy", "done", { copied });

    step = "stop";
    await checkReadableSite(ctx);
    await confirm(ctx.answers, "update-stop", stopQuestion(ctx, plan));
    const before = await prepareStop(ctx);
    stopBegun = true;
    const { stoppedAt, sealedBefore } = await stopTarget(ctx, { before });
    flow = {
      plan,
      from: plan.versions.from,
      pin: pinsCutover(plan),
      staged: staged.droplet,
      stoppedAt,
      sealedBefore,
      cutoverBackup: null,
      promoted: null,
      startedAt: null,
    };
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    if (error instanceof Interrupted && stopBegun)
      throw new Interrupted(
        error.signal,
        fixedText`the stop began, so the app may be stopped and update resume cannot continue the run; ${abortEndsRun(ctx)}`,
      );
    if (stopBegun) return failedStop(ctx, error);
    await record(ctx, step, "failed", { error: messageOf(error) }).catch(() => undefined);
    if (error instanceof Interrupted)
      throw new Interrupted(error.signal, fixedText`the app was not stopped, and production is unchanged`);
    const exitCode = error instanceof OpsError && error.exitCode === 2 ? UPDATE_EXIT.usage : UPDATE_EXIT.refused;
    return outcomeOf(
      ctx,
      exitCode,
      fixedText`the deploy stopped at ${literal(step)} before the app was stopped; production is unchanged: ${describeFailure(error)}`,
      error,
    );
  }
  return afterStop(ctx, flow, "seal");
}

const abortEndsRun = (ctx: UpdateContext): string =>
  fixedText`update abort --env ${literal(ctx.envName)} --run ${literal(ctx.run.id)} starts the previous release and ends the run, while a start by hand leaves the run open, and an open run refuses every later deploy`;

async function failedStop(ctx: UpdateContext, error: unknown): Promise<UpdateOutcome> {
  const now = await ctx.target.status().catch(() => null);
  const runs = now?.state === "started";
  await record(ctx, "stop", "failed", { error: messageOf(error), appStopped: !runs }).catch(() => undefined);
  if (runs)
    return outcomeOf(
      ctx,
      UPDATE_EXIT.refused,
      fixedText`the deploy stopped at stop: ${messageOf(error)}; the previous release runs, nothing else changed`,
      error,
    );
  return outcomeOf(
    ctx,
    UPDATE_EXIT.refused,
    fixedText`the deploy failed at stop: ${messageOf(error)}; the app ${now === null ? literal("may be stopped (its state cannot be read)") : literal("is stopped")} and did not start again; ${abortEndsRun(ctx)}`,
    error,
  );
}

function interruptedAfterStop(ctx: UpdateContext, step: DeployStep): string {
  const scope = fixedText`--env ${literal(ctx.envName)} --run ${literal(ctx.run.id)}`;
  const state =
    step === "verify"
      ? fixedText`the new release runs and is not verified`
      : step === "start"
        ? fixedText`the new release may be starting and is not verified`
        : fixedText`the app is stopped, and a start by hand keeps the run from going on`;
  return fixedText`${state}; update resume ${scope} continues the run, update abort ${scope} ends it`;
}

function known(run: UpdateRun, flow: Pick<Flow, "staged" | "cutoverBackup" | "promoted" | "startedAt">): UpdateRun {
  const promoted =
    flow.promoted === null ? run.promoted : { generation: flow.promoted.generation, nonce: flow.promoted.nonce };
  const startShows = flow.startedAt === null || run.records.some((r) => r.phase === "deploy" && r.step === "start");
  const start: UpdateRecord[] = startShows
    ? []
    : [
        {
          seq: run.lastSeq + 1,
          step: "start",
          state: "started",
          at: flow.startedAt ?? 0,
          phase: "deploy",
          data: { startedAt: flow.startedAt },
        },
      ];
  return {
    ...run,
    records: [...run.records, ...start],
    stagedDroplet: run.stagedDroplet ?? flow.staged,
    cutoverBackup: run.cutoverBackup ?? flow.cutoverBackup,
    promoted: run.promoted ?? promoted,
  };
}

async function afterStop(ctx: UpdateContext, flow: Flow, entry: Entry): Promise<UpdateOutcome> {
  const order: Entry[] = ["seal", "cutover-backup", "migrate", "swap", "start", "verify"];
  const from = order.indexOf(entry);
  const at = (e: Entry): boolean => order.indexOf(e) >= from;
  let step: DeployStep = entry;
  let result: VerifyResult;
  try {
    if (at("seal")) {
      step = "seal";
      await record(ctx, "seal", "started");
      const seal = await ctx.steps.waitForSeal(ctx, flow.stoppedAt, flow.from, flow.sealedBefore);
      await acceptSeal(ctx, seal, flow.stoppedAt);
      await record(ctx, "seal", "done", { state: seal.state, generation: seal.generation });
      step = "cutover-backup";
      await record(ctx, "cutover-backup", "started");
      const running = { ...ctx, project: { versions: flow.from ?? {}, lockfileSha256: null } };
      const cutoverMajor =
        flow.from !== null || seal.seal === null ? null : (majorOf(seal.seal.kestrelVersion ?? null) ?? 6);
      if (flow.from === null && cutoverMajor === null)
        ctx.out.warn(
          fixedText`the running versions are unknown, and the stopped replica carries no seal that tells the major of the release that wrote the stored data; the cutover backup records neither, so prune cannot keep it as the newest backup of its major`,
        );
      const backup = await createBackup(running, {
        kind: "cutover",
        mode: { kind: "stopped", seal, stoppedAt: flow.stoppedAt },
        versions: flow.from ?? {},
        ...(cutoverMajor === null ? {} : { major: cutoverMajor }),
        ...(flow.pin ? { pinFor: UPDATE_PIN_PREFIX + ctx.run.id } : {}),
      });
      flow.cutoverBackup = backup.id;
      dropRebuilt(ctx);
      await record(ctx, "cutover-backup", "done", { backupId: backup.id, pinned: flow.pin });
      ctx.out.info(
        fixedText`cutover backup ${literal(backup.id)} written and verified${flow.pin ? literal(", pinned until update cleanup") : literal("")}`,
      );
    }
    if (at("migrate")) {
      step = "migrate";
      const cutover = flow.cutoverBackup;
      if (cutover === null) throw new OpsError("the run has no cutover backup to migrate from", 1, "migrate");
      const start = await cutoverOf(ctx, cutover);
      const plan = flow.plan ?? (await planOf(ctx, start.file));
      flow.plan = plan;
      const accepted = gateAccepted(
        (await readUpdateRun(ctx, ctx.run.id)).records.find(
          (r) => r.phase === "deploy" && r.step === "gate" && r.state === "done",
        )?.data,
      );
      const checkCopyAt = async (file: string): Promise<StartedWork | undefined> => {
        step = "database-check";
        const open =
          (await readUpdateRun(ctx, ctx.run.id)).records
            .filter((r) => r.phase === "deploy" && r.step === "database-check")
            .at(-1)?.state === "started";
        if (!open) await record(ctx, "database-check", "started", { cutoverBackup: cutover });
        const { verdict, work } = await checkAtCutover(ctx, accepted, file);
        await record(ctx, "database-check", "done", {
          ...verdict,
          instanceStateTables: work?.instanceState ?? instanceStateOf(ctx, file, []),
          wrote: work?.wrote ?? [],
        });
        step = "migrate";
        return work ?? undefined;
      };
      const started = plan.storage.length === 0 ? await checkCopyAt(start.file) : undefined;
      await record(ctx, "migrate", "started", { cutoverBackup: cutover });
      let database = start.file;
      if (plan.storage.length > 0 || plan.content.length > 0 || (started !== undefined && started.wrote.length > 0)) {
        const migrated = await ctx.steps.migrateCopy(ctx, {
          cutoverBackup: cutover,
          plan,
          outFile: migratedFile(ctx),
          checkStorageCopy: checkCopyAt,
          started,
        });
        database = migratedFile(ctx);
        await record(ctx, "migrate", "done", {
          migrated: true,
          sha256: migrated.sha256,
          storage: migrated.storage.map((m) => m.module),
          content: migrated.content,
          changedTables: migrated.changedTables,
        });
      } else await record(ctx, "migrate", "done", { migrated: false });

      step = "promote";
      const run = await readUpdateRun(ctx, ctx.run.id);
      if (!run.records.some((r) => r.phase === "deploy" && r.step === "database-check" && r.state === "done"))
        throw new OpsError(
          "the run holds no database-check that passed, so the migrated copy is not promoted",
          1,
          "promote",
        );
      await record(ctx, "promote", "started");
      if (database === start.file && sha256File(start.file) !== start.sha256)
        throw new OpsError(
          fixedText`the database of the cutover backup ${literal(cutover)} changed on disk before its promotion, so it is no longer what the backup holds`,
          1,
          "promote",
        );
      if ((await endedOnlyBy(ctx, known(run, flow))) !== null)
        throw new OpsError("the app was started by hand after the stop", 1, "promote");
      const clock = await appClock(ctx);
      const placing = { ...ctx, runId: ctx.run.id };
      const promoted = await promote({
        store: ctx.app,
        prefix: ctx.env.app.replicaPrefix,
        target: ctx.target,
        database,
        ...(database === start.file ? { verifiedSha256: start.sha256 } : {}),
        origin: { kind: "upgrade", source: cutover },
        workDir: ctx.workspace.dir,
        signingKey: ctx.replicaSigningKey,
        siteId: start.siteId,
        serverNow: clock.now,
        skewMs: clock.skewMs,
        clock: ctx.clock,
        poll: ctx.poll,
        beforePlace: (generation) => recordPlacement(placing, generation),
      });
      flow.promoted = { generation: promoted.generation, nonce: promoted.nonce, at: promoted.at };
      if (database !== start.file) discardDatabase(database);
      await record(ctx, "promote", "done", {
        generation: promoted.generation,
        nonce: promoted.nonce,
        sha256: promoted.sha256,
      });
    }
    const promoted = flow.promoted;
    if (promoted === null) throw new OpsError("the run has no promoted generation", 1, "promote");
    if (at("swap")) {
      step = "swap";
      const source =
        flow.cutoverBackup === null ? null : ((await readManifest(ctx, flow.cutoverBackup))?.source.generation ?? null);
      if (source !== null)
        await warnSavedBelow(
          ctx,
          source,
          promoted.generation,
          (saved) =>
            fixedText`run update rollback --env ${literal(ctx.envName)} --run ${literal(ctx.run.id)}, then kestrel restore --generation ${literal(saved)} --env ${literal(ctx.envName)}: that brings it back on the previous release`,
        );
      await waitUntilStartable(ctx, promoted.at, await appClock(ctx));
      await record(ctx, "swap", "started");
      await ctx.target.setDroplet(flow.staged);
      await ctx.target.applyReleaseConfiguration({ dir: ctx.release.dir });
      await record(ctx, "swap", "done", { droplet: flow.staged });
    }
    if (at("start")) {
      step = "start";
      const startedAt = flow.startedAt ?? (await appClock(ctx)).now();
      flow.startedAt = startedAt;
      await record(ctx, "start", "started", { startedAt });
      if ((await ctx.target.status()).state !== "started") await ctx.target.start();
      const ready = await ctx.target.waitReady(ctx.update.readyTimeoutSeconds * 1000);
      await record(ctx, "start", "done", { ready, startedAt });
    }
    step = "verify";
    await record(ctx, "verify", "started");
    result = await ctx.steps.verify(ctx, {
      promoted: { generation: promoted.generation, nonce: promoted.nonce },
      startedAt: flow.startedAt ?? ctx.clock(),
      cutoverBackup: flow.cutoverBackup,
    });
  } catch (caught) {
    const error = await failureOf(ctx, caught);
    if (error instanceof Interrupted) throw new Interrupted(error.signal, interruptedAfterStop(ctx, step));
    const failure = fixedText`${literal(step)}: ${describeFailure(error)}`;
    await record(ctx, step, "failed", { error: messageOf(error) }).catch(() => undefined);
    ctx.out.error(
      fixedText`the deploy failed after the stop at ${failure}${flow.startedAt === null ? literal("; rolling back") : literal("")}`,
      notesOf(error),
    );
    discardCopies(ctx);
    return rollBackAutomatically(ctx, {
      phase: "deploy",
      what: fixedText`the deploy failed at ${failure}`,
      failure,
      verdict: null,
      known: (run) => known(run, flow),
    });
  }
  return concludeVerify(ctx, "deploy", result, (run) => known(run, flow));
}

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

function releaseMismatch(ctx: UpdateContext, run: UpdateRun, gate: UpdateRecord | undefined): string | null {
  const here = versionSet(ctx.release.versions);
  if (run.versions !== null && !sameVersions(run.versions.to, here))
    return `the run deploys ${describeVersions(run.versions.to)}, but this process has the release ${describeVersions(here)}`;
  const recorded: unknown = gate?.data.releaseContent;
  const content = releaseContentMigrations(ctx);
  if (isTextList(recorded) && (recorded.length !== content.length || recorded.some((id, i) => content[i] !== id)))
    return `the run's release brings the content migrations [${recorded.join(", ")}], but this process knows [${content.join(", ")}]`;
  return null;
}

async function configurationMismatch(ctx: UpdateContext, gate: UpdateRecord | undefined): Promise<string | null> {
  const recorded: unknown = gate?.data.configuration;
  if (typeof recorded !== "string") return null;
  let here: string | null;
  try {
    here =
      (await ctx.target.checkReleaseConfiguration?.({ dir: ctx.release.dir }, { resolveSources: true }))?.fingerprint ??
      null;
  } catch (error) {
    return `the configuration of the release cannot be applied from this process: ${messageOf(error)}`;
  }
  return here === recorded
    ? null
    : `the configuration this process would apply (${here?.slice(0, 12) ?? "none"}) differs from the one the gate checked (${recorded.slice(0, 12)})`;
}

const describeVersions = (versions: Readonly<Record<string, string>>): string =>
  Object.entries(versionSet(versions))
    .map(([name, version]) => `${name}@${version}`)
    .join(", ") || "no kestrel package";

const doneStep = (run: UpdateRun, step: string): boolean =>
  run.records.some((r) => r.phase === "deploy" && r.step === step && r.state === "done");
const startedStep = (run: UpdateRun, step: string): boolean =>
  run.records.some((r) => r.phase === "deploy" && r.step === step);

/**
 * Continues deploy run `run` after its last done step (see `UpdateRun.lastDone`). It refuses with exit 2 when this
 * process deploys another release than the run, by its versions or by the content migrations the host facts name
 * (the gate records both), or, while the swap is still ahead, by the fingerprint of the configuration it would apply
 * (`UpdateTarget.checkReleaseConfiguration`); and checks the last step's postcondition first: a plan of the cutover database that
 * differs from the receipt or from the plan the gate recorded is refused; a migration that did not finish starts again from the cutover backup's database; a promotion whose generation
 * is not the newest any more is refused, and so is a run whose app was started by hand before its release started
 * ({@link endedOnlyBy}); after `promote` it swaps and starts; after `start` it verifies. A run whose
 * `start` began keeps its recorded start time, so verification counts the render and every crash since that start;
 * a failed verification or a failure of the start ends as in {@link deploy}.
 */
export async function continueDeploy(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome> {
  if (run.state !== "down" && run.state !== "verifying")
    return outcomeOf(
      ctx,
      UPDATE_EXIT.refused,
      fixedText`update run ${literal(run.runId)} is ${literal(run.state)}; only a deploy that stopped the app and has not concluded can be continued${run.state === "deploying" ? fixedText`; ${startedStep(run, "stop") ? literal("its stop began, so the app may be stopped") : literal("nothing changed yet")}; update abort --env ${literal(ctx.envName)} --run ${literal(run.runId)} ends it, then a new deploy can start` : literal("")}`,
    );
  const stop = run.records.find((r) => r.phase === "deploy" && r.step === "stop" && r.state === "done");
  const stoppedAt = stop?.data.stoppedAt;
  if (run.stagedDroplet === null || typeof stoppedAt !== "number")
    return outcomeOf(
      ctx,
      UPDATE_EXIT.refused,
      fixedText`update run ${literal(run.runId)} records no staged droplet or no completed stop, so it cannot be continued; update ${run.cutoverBackup === null ? literal("abort") : literal("rollback")} --env ${literal(ctx.envName)} --run ${literal(run.runId)} ends it`,
    );
  const startRecord = [...run.records].reverse().find((r) => r.phase === "deploy" && r.step === "start");
  const recordedStart = startRecord?.data.startedAt;
  const gate = run.records.find((r) => r.phase === "deploy" && r.step === "gate" && r.state === "done");
  const mismatch =
    releaseMismatch(ctx, run, gate) ?? (doneStep(run, "swap") ? null : await configurationMismatch(ctx, gate));
  if (mismatch !== null)
    return outcomeOf(
      ctx,
      UPDATE_EXIT.usage,
      fixedText`refusing to continue update run ${literal(run.runId)}: ${mismatch}; the bundle or checkout that started it continues it (node .kestrel-ops/run.mjs update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)}), and update rollback goes back to the previous release`,
    );
  const pin = gate?.data.pin;
  const flow: Flow = {
    plan: null,
    from: run.versions?.from ?? null,
    pin: pin !== false,
    staged: run.stagedDroplet,
    stoppedAt,
    sealedBefore: sealedBeforeStops(run),
    cutoverBackup: run.cutoverBackup,
    promoted: run.promoted === null ? null : { ...run.promoted, at: unstamp(run.promoted.generation) },
    startedAt: typeof recordedStart === "number" ? recordedStart : null,
  };
  const ends = await endedOnlyBy(ctx, run);
  if (flow.promoted !== null) {
    if (!startedStep(run, "start")) {
      const newest = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1);
      if (newest?.name !== flow.promoted.generation)
        return outcomeOf(
          ctx,
          UPDATE_EXIT.refused,
          fixedText`the promoted generation ${literal(flow.promoted.generation)} is not the newest any more (${newest?.name ?? literal("none")} is); starting the release now would restore other data; update rollback --env ${literal(ctx.envName)} --run ${literal(run.runId)} goes back to the cutover state`,
        );
      if (ends !== null) return outcomeOf(ctx, UPDATE_EXIT.refused, ends.text);
      return afterStop(ctx, flow, doneStep(run, "swap") ? "start" : "swap");
    }
    return afterStop(ctx, flow, doneStep(run, "start") ? "verify" : "start");
  }
  if (ends !== null) return outcomeOf(ctx, UPDATE_EXIT.refused, ends.text);
  if (flow.cutoverBackup !== null) {
    const recorded: unknown = gate?.data.planHash;
    const expected = run.receipt?.split("/")[0] ?? (typeof recorded === "string" ? recorded : null);
    if (expected !== null) {
      const plan = await planOf(ctx, (await cutoverOf(ctx, flow.cutoverBackup)).file);
      const hash = planHash(plan);
      if (hash !== expected)
        return outcomeOf(
          ctx,
          UPDATE_EXIT.refused,
          fixedText`the plan of the cutover database (${hash.slice(0, 12)}) differs from the ${run.receipt === null ? literal("plan") : literal("receipt")} the gate ${run.receipt === null ? literal("recorded") : literal("matched")} (${expected.slice(0, 12)}), so the migrations were not rehearsed for this data; update rollback --env ${literal(ctx.envName)} --run ${literal(run.runId)} goes back to the previous release`,
        );
      flow.plan = plan;
    }
    return afterStop(ctx, flow, "migrate");
  }
  await releaseUnfinishedBackups(ctx, run);
  return afterStop(ctx, flow, "seal");
}
