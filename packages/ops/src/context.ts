import type { AreaFinding, OpsEnvironment } from "./areas.ts";
import type { UpdateSettings } from "./environments.ts";
import { messageOf, notesOf, OpsError } from "./errors.ts";
import type { Interrupt } from "./interrupt.ts";
import type { Journal } from "./journal.ts";
import type { Output } from "./output.ts";
import type { AnswerSource } from "./questions.ts";
import { fixedText, type Redactor } from "./redact.ts";
import type { PollOptions } from "./replica.ts";
import type { ObjectStore } from "./store.ts";
import type { Target, TargetFacts } from "./target.ts";
import type { HostFacts } from "./update/types.ts";
import type { Workspace } from "./workspace.ts";

/** The package whose version decides whether a replica is sealed at teardown. */
export const REPLICATION_PACKAGE = "@michaelthielemann/kestrel-replication-sqlite";

/** Everything a backup, restore or status run works with. */
export interface OpsContext {
  envName: string;
  /** The environment with the places of its files, as its settings and {@link HostFacts.blobAreas} name them together. */
  env: OpsEnvironment;
  /** What `status` reports about the places of the files: what keeps a writing command from running, prefixes inside each other, and why the modules could not name their areas. */
  areaState?: { findings: readonly AreaFinding[]; overlaps: readonly string[]; notice: string | null };
  /** The app's bucket, reached with the tool's own credentials. */
  app: ObjectStore;
  /** The bucket of the backup location (often the app's), with the tool's credentials. */
  backups: ObjectStore;
  /** The backup location's prefix in {@link OpsContext.backups}. */
  location: string;
  target: Target;
  /** Facts the host project contributes to an update; its secret variable names also decide which values a backup fingerprints. */
  host?: HostFacts;
  /** The environment's `update` settings of an update command; other commands leave it out and the environment's own apply. */
  update?: UpdateSettings;
  out: Output;
  answers: AnswerSource;
  clock: () => number;
  redactor: Redactor;
  workspace: Workspace;
  runId: string;
  journal: Journal;
  tool: { name: string; version: string };
  /** Versions of the project's packages and the lockfile hash, recorded in each manifest. */
  project: { versions: Record<string, string>; lockfileSha256: string | null };
  poll: PollOptions;
  /** The signals this run listens to; `prepareStop` raises one that arrived since the last store operation. */
  interrupt?: Interrupt;
  /** How long a start waits for the app's readiness check: `update.readyTimeoutSeconds` of the environment. */
  readyTimeoutMs: number;
  /** The `signingKey` of the app's replication module, from `app.replicaSigningKey`: the snapshots this run places are signed with it and the generations it rebuilds must be. */
  replicaSigningKey?: string | undefined;
  /** The generations this run rebuilt with objects that carry no checksum; `--json` prints them as `uncheckedRebuilds`. */
  uncheckedRebuilds?: UncheckedRebuild[];
}

/** A replica generation rebuilt with objects that carry no checksum, as releases before 6.1 wrote them. */
export interface UncheckedRebuild {
  generation: string;
  /** The most snapshot and segments one rebuild of the generation applied without a checksum. */
  count: number;
}

/** Reports a rebuild that applied objects without a checksum: one warning per generation and run, and an entry in {@link OpsContext.uncheckedRebuilds}. */
export function reportUnchecked(
  ctx: Pick<OpsContext, "out" | "uncheckedRebuilds">,
  built: { generation: string; unverified: number },
): void {
  if (built.unverified === 0) return;
  const known = ctx.uncheckedRebuilds?.find((entry) => entry.generation === built.generation);
  if (known !== undefined) {
    known.count = Math.max(known.count, built.unverified);
    return;
  }
  ctx.uncheckedRebuilds?.push({ generation: built.generation, count: built.unverified });
  ctx.out.warn(
    `generation ${built.generation} was rebuilt with at least ${built.unverified} object(s) that carry no checksum, as a release before 6.1 wrote them, so they were not checked`,
  );
}

/** The replication runtime version a target reports, or null when it cannot tell. */
export function runtimeVersion(facts: TargetFacts): string | null {
  return facts.packages[REPLICATION_PACKAGE] ?? null;
}

/** Starts the app a failed step stopped; a start that fails is printed, with `hint` in place of its own when one is given, since the error of the step ends the command. */
export async function startAfterFailure(ctx: OpsContext, hint?: string): Promise<void> {
  try {
    await startTarget(ctx);
  } catch (caught) {
    const cause = await failureOf(ctx, caught);
    ctx.out.error(fixedText`starting the app again failed: ${messageOf(cause)}; the app may be down`, {
      ...notesOf(cause),
      ...(hint === undefined ? {} : { hint }),
    });
  }
}

/** The fix for an app that started but did not pass its readiness check in time. */
export const READY_HINT = fixedText`look for the reason in the log of the app; when its start only takes longer, raise update.readyTimeoutSeconds of the environment`;

/**
 * What ends a step that failed with `error`: {@link Interrupted} when a signal arrived until then, since Ctrl-C ends the
 * program a step runs as well, so its failure says nothing about the step; it is printed as a warning. Otherwise `error`.
 */
export async function failureOf(ctx: OpsContext, error: unknown): Promise<unknown> {
  const interrupted = (await ctx.interrupt?.arrived()) ?? null;
  if (interrupted === null) return error;
  ctx.out.warn(fixedText`the running step failed after the signal: ${messageOf(error)}`);
  return interrupted;
}

/** Records a journal entry, reporting a failure to write it as a warning instead of failing the step it describes. */
export async function recordQuietly(
  ctx: OpsContext,
  step: string,
  state: "done" | "failed",
  data: Record<string, unknown>,
): Promise<void> {
  await ctx.journal
    .record(step, state, data)
    .catch((cause: unknown) =>
      ctx.out.warn(
        fixedText`the journal entry ${step}-${state} could not be written, so the journal of the run lacks it: ${messageOf(cause)}`,
        notesOf(cause),
      ),
    );
}

/** Starts the target and waits for its readiness check; `started` is called once the start resolved, before the wait. */
export async function startTarget(ctx: OpsContext, started?: () => void): Promise<void> {
  await ctx.target.start();
  started?.();
  const ready = await ctx.target.waitReady(ctx.readyTimeoutMs);
  await recordQuietly(ctx, "start", ready ? "done" : "failed", { ready });
  if (!ready)
    throw new OpsError(
      `the app did not become ready within ${Math.round(ctx.readyTimeoutMs / 1000)} s: its readiness check did not pass`,
      1,
      "target",
      { hint: READY_HINT },
    );
}
