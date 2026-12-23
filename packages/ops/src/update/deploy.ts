import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { acceptSeal, createBackup, precopy, readManifest } from "../backup.ts";
import { runsBeforeStop, stopTarget } from "../context.ts";
import { describeFailure, messageOf, notesOf, OpsError } from "../errors.ts";
import { Interrupted } from "../interrupt.ts";
import { hex, keys, unstamp } from "../layout.ts";
import { maskSecretEnv, secretEnvNames } from "../secrets.ts";
import { recordPlacement } from "../placements.ts";
import { fixedText, literal, type Redactor } from "../redact.ts";
import { confirm } from "../questions.ts";
import { checkReadableSite, majorOf, MAX_SKEW_MS, promote, refuseRuntimeBefore6, stableGenerations } from "../replica.ts";
import { appClock, checkClockForPromotion, isClockRefusal, type ServerClock } from "../serverTime.ts";
import { sha256, sha256File } from "../sqlite.ts";
import { releaseUpdatePin } from "./cleanup.ts";
import { checkAtCutover, checkAtGate, gateAccepted } from "./databaseCheck.ts";
import { checkGate } from "./gate.ts";
import { continueJournal, listUpdateRuns, readUpdateRun } from "./journal.ts";
import { UPDATE_PIN_PREFIX, updateKeys } from "./layout.ts";
import { computePlan, pinsCutover, planHash, releaseContentMigrations, replicaCopy, runtimeOf, sameVersions, versionSet } from "./plan.ts";
import { previousReleaseStart, startedPrevious } from "./rollback.ts";
import type { RecordedConfiguration } from "./target.ts";
import { UPDATE_EXIT, type DeployStep, type RollbackResult, type UpdateContext, type UpdateOutcome, type UpdatePlan, type UpdateReceipt, type UpdateRecord, type UpdateRun, type VerifyResult, type VersionSet } from "./types.ts";
import { stoppedAfterRollback } from "./status.ts";
import { concludeVerify, outcomeOf } from "./verify.ts";

type Entry = "seal" | "cutover-backup" | "migrate" | "swap" | "start" | "verify";

interface Flow {
  plan: UpdatePlan | null;
  from: VersionSet | null;
  pin: boolean;
  staged: string;
  stoppedAt: number;
  cutoverBackup: string | null;
  promoted: { generation: string; nonce: string; at: number } | null;
  startedAt: number | null;
  startedBefore: boolean;
}

const record = (ctx: UpdateContext, step: DeployStep, state: "started" | "done" | "failed" | "skipped", data: Record<string, unknown> = {}): Promise<void> => ctx.journal.record(step, state, { phase: "deploy", ...data });

const sleeper = (ctx: UpdateContext) => ctx.poll.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

async function cutoverDatabase(ctx: UpdateContext, backupId: string, file: string): Promise<{ file: string; sha256: string; siteId: string | undefined }> {
  const manifest = await readManifest(ctx, backupId);
  if (manifest?.db === null || manifest === null) throw new OpsError(`the cutover backup ${backupId} holds no database, so there is nothing to migrate from`, 1, backupId);
  const written = ctx.workspace.path(`${backupId}.db`);
  if (existsSync(written) && sha256File(written) === manifest.db.sha256) {
    copyFileSync(written, file);
    return { file, sha256: manifest.db.sha256, siteId: manifest.siteId };
  }
  const data = await ctx.backups.get(ctx.location + keys.db(backupId));
  if (data === null || sha256(data) !== manifest.db.sha256) throw new OpsError(`the database of the cutover backup ${backupId} is ${data === null ? "missing" : "damaged: it differs from its manifest"}`, 1, keys.db(backupId));
  writeFileSync(file, data);
  return { file, sha256: manifest.db.sha256, siteId: manifest.siteId };
}

function planCopy(ctx: UpdateContext, file: string): string {
  const copy = ctx.workspace.path(`plan-${hex(4)}.db`);
  copyFileSync(file, copy);
  return copy;
}

async function earlierDeploys(ctx: UpdateContext): Promise<UpdateRun[]> {
  const runs: UpdateRun[] = [];
  for (const entry of await listUpdateRuns(ctx, ctx.envName)) if (entry.command === "update deploy" && entry.runId !== ctx.run.id) runs.push(await readUpdateRun(ctx, entry.runId));
  return runs;
}

async function acceptImplicitly(ctx: UpdateContext, runId: string): Promise<void> {
  const earlier = await readUpdateRun(ctx, runId);
  await continueJournal(ctx, earlier).record("accept", "done", { phase: "accept", implicit: true, by: ctx.run.id });
  const pinned = earlier.records.find((r) => r.step === "cutover-backup" && r.state === "done")?.data.pinned !== false;
  ctx.out.info(fixedText`update run ${literal(runId)} is accepted by this deploy${pinned && earlier.cutoverBackup !== null ? fixedText`; its cutover backup ${literal(earlier.cutoverBackup)} stays pinned until kestrel update cleanup --env ${literal(ctx.envName)} --run ${literal(runId)}` : literal("")}`);
}

function fingerprintSecrets(redactor: Redactor, recorded: RecordedConfiguration, secretNames: ReadonlySet<string>): RecordedConfiguration {
  const verbatim: Array<[string, string, string | null]> = [
    ["start command", "command", recorded.command],
    ["health check endpoint", "healthCheck.endpoint", recorded.healthCheck.endpoint],
  ];
  for (const [field, element, value] of verbatim) {
    if (value !== null && redactor.holds(value)) throw new OpsError(fixedText`the ${literal(field)} of the app holds a credential of the tool; the recorded configuration would keep it in the backup location, and a rollback restores it verbatim, so no fingerprint can stand in for it`, 2, element, { hint: fixedText`move the credential into an environment variable of the app and deploy again` });
  }
  return { ...recorded, env: maskSecretEnv(redactor, recorded, secretNames) };
}

async function putOnce(ctx: UpdateContext, key: string, text: string): Promise<void> {
  if ((await ctx.backups.head(key)) !== null) throw new OpsError(`refusing to overwrite ${key}: this run recorded the configuration already`, 1, key);
  await ctx.backups.put(key, new TextEncoder().encode(text), { contentType: "application/json" });
}

async function waitUntilStartable(ctx: UpdateContext, at: number, clock: ServerClock): Promise<void> {
  const sleep = sleeper(ctx);
  const behind = (): number => at + 1000 - Math.min(clock.now(), ctx.clock());
  while (behind() > 0) await sleep(Math.min(1000, behind()));
}

function withReceiptVersions(plan: UpdatePlan, receipt: UpdateReceipt | null): UpdatePlan {
  const from = plan.versions.from ?? receipt?.versions.from ?? null;
  return from === plan.versions.from ? plan : { ...plan, versions: { ...plan.versions, from } };
}

function stopQuestion(ctx: UpdateContext, plan: UpdatePlan): string {
  const migrations = plan.storage.length + plan.content.length;
  return fixedText`stop ${literal(ctx.envName)} now for the cutover backup${migrations > 0 ? fixedText`, ${migrations} migration(s)` : literal("")} and the start of the new release; the app stays down until the new release is verified`;
}

/**
 * Deploys the release in the order of `DEPLOY_STEPS`. While the old release serves: `gate` (with
 * `checkClockForPromotion`, so a clock the promotion would refuse ends the run before the stop), `stage` (a staging
 * failure ends the run with exit 1 and the app was never stopped), `configuration` (recorded once into the backup
 * location; a plain variable whose value holds a secret of the tool is kept only as a fingerprint, while a start
 * command or health check endpoint that holds one ends the run with exit 2, since a rollback restores both verbatim), `precopy`. The gate refuses
 * running versions that name a release before 6; they are those of `runningVersions`, or when it knows none, the
 * `versions.from` of the receipt the gate matched. Then `stop` (after the `update-stop` answer), `seal` (waits for the
 * seal after STOPPED), `cutover-backup` (verified; it records the running versions, or without them the major of the
 * Kestrel version the seal names, 6 for a seal that names none, and no major for a replica without a seal, with a
 * warning; pinned for this run until `update cleanup` when {@link pinsCutover} says so), `migrate` (on a copy of the cutover
 * database), and `promote`, `swap` and `start` as one step without a question between them. `verify` decides: passed
 * runs `retire` and ends with exit 0; failed runs the automatic rollback and ends with exit 3 once it verified the
 * cutover state; unverifiable halts with exit 1 and leaves the new release running.
 */
export async function deploy(ctx: UpdateContext): Promise<UpdateOutcome> {
  let step: DeployStep = "gate";
  let stopBegun = false;
  let flow: Flow;
  try {
    await record(ctx, "gate", "started");
    const planned = await computePlan(ctx, await replicaCopy(ctx, ctx.workspace.path("plan.db")));
    const gate = await checkGate(ctx, planned, await earlierDeploys(ctx));
    await checkClockForPromotion(ctx);
    const plan = withReceiptVersions(planned, gate.receipt);
    refuseRuntimeBefore6(runtimeOf(plan.versions.from));
    const databaseCheck = await checkAtGate(ctx, ctx.workspace.path("plan.db"), plan, gate.receipt);
    if (gate.accepts !== null) await acceptImplicitly(ctx, gate.accepts);
    await record(ctx, "gate", "done", { receipt: gate.receipt === null ? null : `${gate.planHash}/${gate.receipt.runId}`, versions: plan.versions, planHash: gate.planHash, ordinary: gate.ordinary, pin: pinsCutover(plan), releaseContent: releaseContentMigrations(ctx), configuration: gate.configuration, databaseCheck });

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
    const copied = await precopy(ctx, [ctx.env.app.mediaPrefix, ctx.env.app.deliveryPrefix]);
    await record(ctx, "precopy", "done", { copied });

    step = "stop";
    await checkReadableSite(ctx);
    await confirm(ctx.answers, "update-stop", stopQuestion(ctx, plan));
    await record(ctx, "stop", "started");
    const running = await runsBeforeStop(ctx);
    stopBegun = true;
    const { stoppedAt } = await stopTarget(ctx, { running });
    flow = { plan, from: plan.versions.from, pin: pinsCutover(plan), staged: staged.droplet, stoppedAt, cutoverBackup: null, promoted: null, startedAt: null, startedBefore: false };
  } catch (error) {
    if (error instanceof Interrupted && stopBegun) throw new Interrupted(error.signal, fixedText`the stop began, so the app may be stopped; ${abortEndsRun(ctx)}`);
    if (stopBegun) return failedStop(ctx, error);
    await record(ctx, step, "failed", { error: messageOf(error) }).catch(() => undefined);
    if (error instanceof Interrupted) throw new Interrupted(error.signal, fixedText`the app was not stopped, and production is unchanged`);
    const exitCode = error instanceof OpsError && error.exitCode === 2 ? UPDATE_EXIT.usage : UPDATE_EXIT.refused;
    return outcomeOf(ctx, exitCode, fixedText`the deploy stopped at ${literal(step)} before the app was stopped; production is unchanged: ${describeFailure(error)}`, error);
  }
  return afterStop(ctx, flow, "seal");
}

const abortEndsRun = (ctx: UpdateContext): string => fixedText`update abort --env ${literal(ctx.envName)} --run ${literal(ctx.run.id)} starts the previous release and ends the run, while a start by hand leaves the run open, and an open run refuses every later deploy`;

const LOST_BY_HAND = fixedText`what the app saves after a start by hand is lost once the run goes on`;

async function failedStop(ctx: UpdateContext, error: unknown): Promise<UpdateOutcome> {
  const now = await ctx.target.status().catch(() => null);
  const runs = now?.state === "started";
  await record(ctx, "stop", "failed", { error: messageOf(error), appStopped: !runs }).catch(() => undefined);
  if (runs) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the deploy stopped at stop: ${messageOf(error)}; the previous release runs, nothing else changed`, error);
  return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the deploy failed at stop: ${messageOf(error)}; the app ${now === null ? literal("may be stopped (its state cannot be read)") : literal("is stopped")} and did not start again; ${abortEndsRun(ctx)}`, error);
}

function interruptedAfterStop(ctx: UpdateContext, step: DeployStep): string {
  const scope = fixedText`--env ${literal(ctx.envName)} --run ${literal(ctx.run.id)}`;
  const state = step === "verify" ? fixedText`the new release runs and is not verified` : step === "start" ? fixedText`the new release may be starting and is not verified` : fixedText`the app is stopped, and ${LOST_BY_HAND}`;
  return fixedText`${state}; update resume ${scope} continues the run, update abort ${scope} ends it`;
}

function known(run: UpdateRun, flow: Pick<Flow, "staged" | "cutoverBackup" | "promoted">): UpdateRun {
  const promoted = flow.promoted === null ? run.promoted : { generation: flow.promoted.generation, nonce: flow.promoted.nonce };
  return { ...run, stagedDroplet: run.stagedDroplet ?? flow.staged, cutoverBackup: run.cutoverBackup ?? flow.cutoverBackup, promoted: run.promoted ?? promoted };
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
      const seal = await ctx.steps.waitForSeal(ctx, flow.stoppedAt, flow.from);
      await acceptSeal(ctx, seal, flow.stoppedAt);
      await record(ctx, "seal", "done", { state: seal.state, generation: seal.generation });
      step = "cutover-backup";
      await record(ctx, "cutover-backup", "started");
      const running = { ...ctx, project: { versions: flow.from ?? {}, lockfileSha256: null } };
      const cutoverMajor = flow.from !== null || seal.seal === null ? null : (majorOf(seal.seal.kestrelVersion ?? null) ?? 6);
      if (flow.from === null && cutoverMajor === null) ctx.out.warn(fixedText`the running versions are unknown, and the stopped replica carries no seal that tells the major of the release that wrote the stored data; the cutover backup records neither, so prune cannot keep it as the newest backup of its major`);
      const backup = await createBackup(running, { kind: "cutover", mode: { kind: "stopped", seal, stoppedAt: flow.stoppedAt }, versions: flow.from ?? {}, ...(cutoverMajor === null ? {} : { major: cutoverMajor }), ...(flow.pin ? { pinFor: UPDATE_PIN_PREFIX + ctx.run.id } : {}) });
      flow.cutoverBackup = backup.id;
      await record(ctx, "cutover-backup", "done", { backupId: backup.id, pinned: flow.pin });
      ctx.out.info(fixedText`cutover backup ${literal(backup.id)} written and verified${flow.pin ? literal(", pinned until update cleanup") : literal("")}`);
    }
    if (at("migrate")) {
      step = "migrate";
      const cutover = flow.cutoverBackup;
      if (cutover === null) throw new OpsError("the run has no cutover backup to migrate from", 1, "migrate");
      const start = await cutoverDatabase(ctx, cutover, ctx.workspace.path("cutover.db"));
      const plan = flow.plan ?? (await computePlan(ctx, planCopy(ctx, start.file)));
      flow.plan = plan;
      const accepted = gateAccepted((await readUpdateRun(ctx, ctx.run.id)).records.find((r) => r.phase === "deploy" && r.step === "gate" && r.state === "done")?.data);
      const checkCopyAt = async (file: string): Promise<void> => {
        step = "database-check";
        const open = (await readUpdateRun(ctx, ctx.run.id)).records.filter((r) => r.phase === "deploy" && r.step === "database-check").at(-1)?.state === "started";
        if (!open) await record(ctx, "database-check", "started", { cutoverBackup: cutover });
        await record(ctx, "database-check", "done", { ...(await checkAtCutover(ctx, accepted, file)) });
        step = "migrate";
      };
      if (plan.storage.length === 0) await checkCopyAt(start.file);
      await record(ctx, "migrate", "started", { cutoverBackup: cutover });
      let database = start.file;
      if (plan.storage.length > 0 || plan.content.length > 0) {
        const migrated = await ctx.steps.migrateCopy(ctx, { cutoverBackup: cutover, plan, outFile: ctx.workspace.path("migrated.db"), checkStorageCopy: checkCopyAt });
        database = ctx.workspace.path("migrated.db");
        await record(ctx, "migrate", "done", { migrated: true, sha256: migrated.sha256, storage: migrated.storage.map((m) => m.module), content: migrated.content, changedTables: migrated.changedTables });
      } else await record(ctx, "migrate", "done", { migrated: false });

      step = "promote";
      if (!(await readUpdateRun(ctx, ctx.run.id)).records.some((r) => r.phase === "deploy" && r.step === "database-check" && r.state === "done")) throw new OpsError("the run holds no database-check that passed, so the migrated copy is not promoted", 1, "promote");
      await record(ctx, "promote", "started");
      if (database === start.file && sha256File(start.file) !== start.sha256) throw new OpsError(fixedText`the database of the cutover backup ${literal(cutover)} changed on disk before its promotion, so it is no longer what the backup holds`, 1, "promote");
      const clock = await appClock(ctx);
      const placing = { ...ctx, runId: ctx.run.id };
      const promoted = await promote({ store: ctx.app, prefix: ctx.env.app.replicaPrefix, target: ctx.target, database, ...(database === start.file ? { verifiedSha256: start.sha256 } : {}), origin: { kind: "upgrade", source: cutover }, signingKey: ctx.replicaSigningKey, siteId: start.siteId, serverNow: clock.now, skewMs: clock.skewMs, clock: ctx.clock, poll: ctx.poll, beforePlace: (generation) => recordPlacement(placing, generation) });
      flow.promoted = { generation: promoted.generation, nonce: promoted.nonce, at: promoted.at };
      await record(ctx, "promote", "done", { generation: promoted.generation, nonce: promoted.nonce, sha256: promoted.sha256 });
    }
    const promoted = flow.promoted;
    if (promoted === null) throw new OpsError("the run has no promoted generation", 1, "promote");
    if (at("swap")) {
      step = "swap";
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
    result = await ctx.steps.verify(ctx, { promoted: { generation: promoted.generation, nonce: promoted.nonce }, startedAt: flow.startedAt ?? ctx.clock(), cutoverBackup: flow.cutoverBackup });
  } catch (error) {
    if (error instanceof Interrupted) throw new Interrupted(error.signal, interruptedAfterStop(ctx, step));
    const failure = fixedText`${literal(step)}: ${describeFailure(error)}`;
    await record(ctx, step, "failed", { error: messageOf(error) }).catch(() => undefined);
    if (step === "cutover-backup" && flow.cutoverBackup === null) await readUpdateRun(ctx, ctx.run.id).then((run) => releaseUnfinishedBackups(ctx, run)).catch(() => undefined);
    if (flow.startedBefore) return concludeVerify(ctx, "deploy", failedStart(failure), (run) => known(run, flow), true);
    ctx.out.error(fixedText`the deploy failed after the stop at ${failure}; rolling back`, notesOf(error));
    let ended: RollbackResult["ended"];
    try {
      ended = (await ctx.steps.rollback(ctx, known(await readUpdateRun(ctx, ctx.run.id), flow), { kind: "automatic", failure })).ended;
    } catch (cause) {
      const scope = fixedText`--env ${literal(ctx.envName)} --run ${literal(ctx.run.id)}`;
      if (isClockRefusal(cause)) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the deploy failed at ${failure}, and the automatic rollback stopped before it changed anything: ${messageOf(cause)}; the app stays stopped, and ${LOST_BY_HAND}; update resume ${scope} rolls back from a machine whose clock is within ${MAX_SKEW_MS / 1000} s of the store's${flow.promoted === null ? fixedText`, update abort ${scope} starts the previous release on the unchanged replica` : literal("")}`, cause);
      const attempt = await readUpdateRun(ctx, ctx.run.id).catch(() => null);
      const reached = attempt === null ? "none" : previousReleaseStart(attempt);
      if (attempt !== null && reached === "started") return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the deploy failed at ${failure}, and the automatic rollback did not finish: ${messageOf(cause)}; the rollback started the previous release, which runs unverified; update resume ${scope} ${startedPrevious(attempt) === null ? literal("runs the rollback again") : literal("verifies it again; once that release is stopped by hand, it runs the whole rollback again, which discards what was saved since, after a question")}`, cause);
      if (reached === "starting") return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the deploy failed at ${failure}, and the automatic rollback did not finish: ${messageOf(cause)}; it was starting the previous release, so the app may run or be stopped (the status of the target shows which); update resume ${scope} continues the rollback: it verifies that release while it runs, and otherwise runs the rollback again`, cause);
      return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the deploy failed at ${failure}, and the automatic rollback did not finish: ${messageOf(cause)}; the app stays stopped, and ${LOST_BY_HAND}; update resume ${scope} runs the rollback again`, cause);
    }
    if (ended === "stopped") return outcomeOf(ctx, UPDATE_EXIT.refused, stoppedAfterRollback(ctx, fixedText`the deploy failed at ${failure}`, flow.from));
    return outcomeOf(ctx, UPDATE_EXIT.rolledBack, flow.cutoverBackup === null ? fixedText`the deploy failed at ${failure} before its cutover backup; nothing was promoted, and the previous release runs again on the unchanged replica` : fixedText`the deploy failed at ${failure}; rolled back to the cutover state`);
  }
  return concludeVerify(ctx, "deploy", result, (run) => known(run, flow), flow.startedBefore);
}

function failedStart(failure: string): VerifyResult {
  return { verdict: "failed", checks: [{ name: "instance", hard: true, ok: false, detail: failure }], ready: { outcome: "not-ready", status: 0 }, ownGeneration: null };
}

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function releaseMismatch(ctx: UpdateContext, run: UpdateRun, gate: UpdateRecord | undefined): string | null {
  const here = versionSet(ctx.release.versions);
  if (run.versions !== null && !sameVersions(run.versions.to, here)) return `the run deploys ${describeVersions(run.versions.to)}, but this process has the release ${describeVersions(here)}`;
  const recorded: unknown = gate?.data.releaseContent;
  const content = releaseContentMigrations(ctx);
  if (isTextList(recorded) && (recorded.length !== content.length || recorded.some((id, i) => content[i] !== id))) return `the run's release brings the content migrations [${recorded.join(", ")}], but this process knows [${content.join(", ")}]`;
  return null;
}

async function configurationMismatch(ctx: UpdateContext, gate: UpdateRecord | undefined): Promise<string | null> {
  const recorded: unknown = gate?.data.configuration;
  if (typeof recorded !== "string") return null;
  let here: string | null;
  try {
    here = (await ctx.target.checkReleaseConfiguration?.({ dir: ctx.release.dir }, { resolveSources: true }))?.fingerprint ?? null;
  } catch (error) {
    return `the configuration of the release cannot be applied from this process: ${messageOf(error)}`;
  }
  return here === recorded ? null : `the configuration this process would apply (${here?.slice(0, 12) ?? "none"}) differs from the one the gate checked (${recorded.slice(0, 12)})`;
}

const describeVersions = (versions: Readonly<Record<string, string>>): string => Object.entries(versionSet(versions)).map(([name, version]) => `${name}@${version}`).join(", ") || "no kestrel package";

const doneStep = (run: UpdateRun, step: string): boolean => run.records.some((r) => r.phase === "deploy" && r.step === step && r.state === "done");
const startedStep = (run: UpdateRun, step: string): boolean => run.records.some((r) => r.phase === "deploy" && r.step === step);

/**
 * Continues deploy run `run` after its last done step (see `UpdateRun.lastDone`). It refuses with exit 2 when this
 * process deploys another release than the run, by its versions or by the content migrations the host facts name
 * (the gate records both), or, while the swap is still ahead, by the fingerprint of the configuration it would apply
 * (`UpdateTarget.checkReleaseConfiguration`); and checks the last step's postcondition first: a plan of the cutover database that
 * differs from the receipt or from the plan the gate recorded is refused; a migration that did not finish starts again from the cutover backup's database; a promotion whose generation
 * is not the newest any more is refused; after `promote` it swaps and starts; after `start` it verifies. A run whose
 * `start` began keeps its recorded start time, so verification counts the render and every crash since that start;
 * since its new release may have served from then on, a failed verification or a failure of the start ends through the
 * guarded `concludeVerify`: held when the release wrote, otherwise rolled back after the stop and a `pre-restore`
 * backup.
 */
export async function continueDeploy(ctx: UpdateContext, run: UpdateRun): Promise<UpdateOutcome> {
  if (run.state !== "down" && run.state !== "verifying") return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`update run ${literal(run.runId)} is ${literal(run.state)}; only a deploy that stopped the app and has not concluded can be continued${run.state === "deploying" ? fixedText`; ${startedStep(run, "stop") ? literal("its stop began, so the app may be stopped") : literal("nothing changed yet")}; update abort --env ${literal(ctx.envName)} --run ${literal(run.runId)} ends it, then a new deploy can start` : literal("")}`);
  const stop = run.records.find((r) => r.phase === "deploy" && r.step === "stop" && r.state === "done");
  const stoppedAt = stop?.data.stoppedAt;
  if (run.stagedDroplet === null || typeof stoppedAt !== "number") return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`update run ${literal(run.runId)} records no staged droplet or no completed stop, so it cannot be continued; update ${run.cutoverBackup === null ? literal("abort") : literal("rollback")} --env ${literal(ctx.envName)} --run ${literal(run.runId)} ends it`);
  const startRecord = [...run.records].reverse().find((r) => r.phase === "deploy" && r.step === "start");
  const recordedStart = startRecord?.data.startedAt;
  const gate = run.records.find((r) => r.phase === "deploy" && r.step === "gate" && r.state === "done");
  const mismatch = releaseMismatch(ctx, run, gate) ?? (doneStep(run, "swap") ? null : await configurationMismatch(ctx, gate));
  if (mismatch !== null) return outcomeOf(ctx, UPDATE_EXIT.usage, fixedText`refusing to continue update run ${literal(run.runId)}: ${mismatch}; the bundle or checkout that started it continues it (node .kestrel-ops/run.mjs update resume --env ${literal(ctx.envName)} --run ${literal(run.runId)}), and update rollback goes back to the previous release`);
  const pin = gate?.data.pin;
  const flow: Flow = { plan: null, from: run.versions?.from ?? null, pin: pin !== false, staged: run.stagedDroplet, stoppedAt, cutoverBackup: run.cutoverBackup, promoted: run.promoted === null ? null : { ...run.promoted, at: unstamp(run.promoted.generation) }, startedAt: typeof recordedStart === "number" ? recordedStart : null, startedBefore: startedStep(run, "start") };
  if (flow.promoted !== null) {
    if (!startedStep(run, "start")) {
      const newest = (await stableGenerations(ctx.app, ctx.env.app.replicaPrefix, ctx.poll)).at(-1);
      if (newest?.name !== flow.promoted.generation) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the promoted generation ${literal(flow.promoted.generation)} is not the newest any more (${newest?.name ?? literal("none")} is); starting the release now would restore other data; update rollback --env ${literal(ctx.envName)} --run ${literal(run.runId)} goes back to the cutover state`);
      return afterStop(ctx, flow, doneStep(run, "swap") ? "start" : "swap");
    }
    return afterStop(ctx, flow, doneStep(run, "start") ? "verify" : "start");
  }
  if (flow.cutoverBackup !== null) {
    const recorded: unknown = gate?.data.planHash;
    const expected = run.receipt?.split("/")[0] ?? (typeof recorded === "string" ? recorded : null);
    if (expected !== null) {
      const plan = await computePlan(ctx, (await cutoverDatabase(ctx, flow.cutoverBackup, ctx.workspace.path("cutover-plan.db"))).file);
      const hash = planHash(plan);
      if (hash !== expected) return outcomeOf(ctx, UPDATE_EXIT.refused, fixedText`the plan of the cutover database (${hash.slice(0, 12)}) differs from the ${run.receipt === null ? literal("plan") : literal("receipt")} the gate ${run.receipt === null ? literal("recorded") : literal("matched")} (${expected.slice(0, 12)}), so the migrations were not rehearsed for this data; update rollback --env ${literal(ctx.envName)} --run ${literal(run.runId)} goes back to the previous release`);
      flow.plan = plan;
    }
    return afterStop(ctx, flow, "migrate");
  }
  await releaseUnfinishedBackups(ctx, run);
  return afterStop(ctx, flow, "seal");
}

async function releaseUnfinishedBackups(ctx: UpdateContext, run: UpdateRun): Promise<void> {
  for (const r of run.records) {
    const id = r.data.backupId;
    if (r.phase === "deploy" && r.step === "backup" && r.state === "started" && typeof id === "string" && id !== run.cutoverBackup && (await releaseUpdatePin(ctx, id, run.runId))) ctx.out.info(fixedText`released the update pin of the unfinished cutover backup ${literal(id)}`);
  }
}
