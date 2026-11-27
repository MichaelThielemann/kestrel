import { listBackups, type BackupSummary } from "./backup.ts";
import { runtimeVersion, type OpsContext } from "./context.ts";
import { environmentProblems } from "./environments.ts";
import { listRuns, openRuns, type RunSummary } from "./journal.ts";
import { keys } from "./layout.ts";
import { Interrupted } from "./interrupt.ts";
import { BEAT_MS, heldLocks, type HeldLock } from "./lock.ts";
import type { Output } from "./output.ts";
import { unfinishedMessage, unfinishedPlacements } from "./placements.ts";
import { backupAgeProblem, replicaAge } from "./freshness.ts";
import { fixedText, literal } from "./redact.ts";
import { listGenerations, MAX_SKEW_MS } from "./replica.ts";
import { stalledUpdateRuns } from "./stalledUpdates.ts";
import { appClock, leftoverProbe } from "./serverTime.ts";
import type { ObjectStore } from "./store.ts";
import type { TargetFacts, TargetStatus } from "./target.ts";

/** Whether the app's own credentials can delete in the backup location: `yes` means they cannot. */
export type Protection = "yes" | "no" | "unknown";

/** What `status` reports. */
export interface StatusReport {
  env: string;
  target: TargetStatus & { facts: TargetFacts };
  /** `ageMs` is the age of the newest generation against the store's clock; negative when the generation is stamped after it. */
  replica: { generations: number; newest: string | null; lastFrameAt: number | null; sealed: boolean; runtime: string | null; ageMs?: number };
  backups: BackupSummary[];
  openRuns: RunSummary[];
  locks: HeldLock[];
  clockSkewMs: number;
  protectedFromApp: Protection;
  /** Findings that do not make `status` end with exit 1, such as a stale replica while `app.replicaMaxAgeHours` is not set. */
  warnings: string[];
  problems: string[];
}

const MISSED_BEATS = 3;

const isAccessDenied = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  const name: unknown = Reflect.get(cause, "name");
  const meta: unknown = Reflect.get(cause, "$metadata");
  const status: unknown = typeof meta === "object" && meta !== null ? Reflect.get(meta, "httpStatusCode") : undefined;
  return name === "AccessDenied" || status === 403;
};

/**
 * Writes a probe with the tool's credentials and tries to delete it with the app's: only an access-denied answer
 * proves the backups are out of the app's reach. The tool's credentials delete the probe afterwards; a delete that
 * fails does not change the result and is warned about on `out` once per output, since `backup prune` removes stale
 * probes.
 */
export async function probeProtection(tool: ObjectStore, app: ObjectStore | null, location: string, runId: string, out?: Output): Promise<Protection> {
  if (app === null) return "unknown";
  const key = location + keys.probe(runId);
  await tool.put(key, new TextEncoder().encode("probe"), { contentType: "text/plain" });
  try {
    await app.delete(key);
    return (await tool.head(key)) === null ? "no" : "unknown";
  } catch (cause) {
    return isAccessDenied(cause) ? "yes" : "unknown";
  } finally {
    await tool.delete(key).catch((cause: unknown) => {
      if (cause instanceof Interrupted) throw cause;
      leftoverProbe(out, key, "protection");
    });
  }
}

/**
 * Reads the state of an environment without changing anything but short-lived probe objects. A problem ends `status`
 * with exit 1: a backup location the app can delete in or that overlaps an app prefix, an unfinished placement, more
 * than one instance, a store clock more than 30 s off this machine's, a held lock without a recent heartbeat, an
 * update run in an open state that no live process continues, a newest replica generation older than
 * `app.replicaMaxAgeHours` while the app runs, and a newest verified backup older than `backups.maxAgeHours`. A
 * running backup or update with a live lock is none. Without `app.replicaMaxAgeHours`, a replica older than 26 hours
 * is a warning.
 */
export async function status(ctx: OpsContext, appCredentialStore: ObjectStore | null): Promise<StatusReport> {
  const now = ctx.clock();
  const facts = await ctx.target.describe();
  const targetStatus = await ctx.target.status();
  const gens = await listGenerations(ctx.app, ctx.env.app.replicaPrefix);
  const newest = gens.at(-1) ?? null;
  const clock = await appClock(ctx);
  const problems = environmentProblems(ctx.env);
  const protectedFromApp = await probeProtection(ctx.backups, appCredentialStore, ctx.location, ctx.runId, ctx.out);
  if (protectedFromApp === "no") problems.push("the app's credentials can delete backups");
  const unfinished = (await unfinishedPlacements(ctx, gens)).at(-1);
  if (unfinished !== undefined) problems.push(unfinishedMessage(unfinished));
  if (targetStatus.instances > 1) problems.push(`the target runs ${targetStatus.instances} instances; backup and restore need exactly one writer`);
  const warnings: string[] = [];
  const ageMs = newest === null ? undefined : clock.now() - newest.lastFrameAt;
  if (newest !== null && targetStatus.state === "started") {
    const age = replicaAge(ctx.env, newest.name, newest.lastFrameAt, clock.now());
    if (age.stale) (age.configured ? problems : warnings).push(age.message);
  }
  const backups = await listBackups(ctx);
  const newestVerified = backups.filter((b) => b.verified === true).at(-1);
  const backupAge = backupAgeProblem(ctx.env, newestVerified?.at ?? null, now);
  if (backupAge !== null) problems.push(backupAge);
  if (Math.abs(clock.skewMs) > MAX_SKEW_MS) problems.push(`the store's clock is ${Math.round(Math.abs(clock.skewMs) / 1000)} s off this machine's (limit ${MAX_SKEW_MS / 1000} s), so a promotion from here would be refused`);
  const locks = (await heldLocks(ctx.backups, ctx.location, now)).filter((l) => l.runId !== ctx.runId);
  const liveRuns = new Set<string>();
  for (const lock of locks) {
    if (now - lock.lastBeat < MISSED_BEATS * BEAT_MS) liveRuns.add(lock.runId);
    else problems.push(fixedText`run ${literal(lock.runId)} (${literal(lock.command)}) on ${lock.host} holds a lock without a heartbeat for ${Math.round((now - lock.lastBeat) / 60_000)} min; once that process no longer runs, the next writing command takes the lock with --break-lock`);
  }
  problems.push(...(await stalledUpdateRuns(ctx, liveRuns)));
  return {
    env: ctx.envName,
    target: { ...targetStatus, facts },
    replica: { generations: gens.length, newest: newest?.name ?? null, lastFrameAt: newest?.lastFrameAt ?? null, sealed: newest?.files["sealed.json"] !== undefined, runtime: runtimeVersion(facts), ...(ageMs === undefined ? {} : { ageMs }) },
    backups,
    openRuns: openRuns(await listRuns(ctx.backups, ctx.location), now).filter((r) => r.runId !== ctx.runId),
    locks,
    clockSkewMs: clock.skewMs,
    protectedFromApp,
    warnings,
    problems,
  };
}
