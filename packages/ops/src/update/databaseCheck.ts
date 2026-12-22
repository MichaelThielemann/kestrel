import { OpsError } from "../errors.ts";
import { confirm } from "../questions.ts";
import { fixedText, literal } from "../redact.ts";
import type { DatabaseCheckResult, DatabaseProblem, RehearsalCheck, UpdateContext, UpdatePlan, UpdateRun } from "./types.ts";

/** What a check of the database found, as the journal records it. */
export interface DatabaseVerdict {
  /** False when nothing was checked; `reason` says why. */
  checked: boolean;
  reason?: string;
  /** The problems of the copy, each as {@link problemKey}. */
  problems: string[];
  /** The problems the operator accepted, each as {@link problemKey}. */
  accepted: string[];
}

/** One line that names a problem and its module. */
export const problemKey = (problem: DatabaseProblem): string => `${problem.module} ${problem.check}: ${problem.message}`;

const UNCHECKED_STORAGE = "storage migrations are pending, so the data is checked by update prepare on its migrated copy";

async function checkCopy(ctx: UpdateContext, database: string): Promise<DatabaseCheckResult | null> {
  if (ctx.checkDatabase === undefined) {
    ctx.out.warn("this command line cannot start the release on a copy of the data, so the stored data is not checked against what the release declares; run kestrel check --db on a copy of the data");
    return null;
  }
  const result = await ctx.checkDatabase(database);
  if (result.refusal !== null) throw new OpsError(fixedText`the release refuses to start on a copy of the stored data: ${literal(result.refusal)}`, 1, "database-check");
  return result;
}

const unchecked = (reason: string): DatabaseVerdict => ({ checked: false, reason, problems: [], accepted: [] });

/**
 * Starts the release on the copy of the replica the gate holds and asks about what it found that stops a deploy: each
 * problem is one question, `database-check`, that `--yes` does not answer, so an unanswered run ends before anything
 * changed. A release that refuses to start on the copy ends the run too. Nothing is checked while storage migrations
 * are pending, because the copy does not have the release's storage shape yet; `update prepare` checks the migrated
 * copy then.
 */
export async function checkAtGate(ctx: UpdateContext, database: string, plan: UpdatePlan): Promise<DatabaseVerdict> {
  if (plan.storage.length > 0) return unchecked(UNCHECKED_STORAGE);
  const result = await checkCopy(ctx, database);
  if (result === null) return unchecked("no check of a database copy is available");
  const problems = result.problems.map(problemKey);
  if (problems.length > 0) await confirm(ctx.answers, "database-check", fixedText`the stored data differs from what the release declares, and the deploy would carry that into production:\n${literal(problems.map((line) => `- ${line}`).join("\n"))}`);
  return { checked: true, problems, accepted: problems };
}

/**
 * Starts the release on the copy of the cutover backup, before its migrations, and fails when it finds a problem the
 * gate did not accept or when it refuses to start: a hard failure that rolls back.
 */
export async function checkAtCutover(ctx: UpdateContext, run: UpdateRun, database: string, plan: UpdatePlan): Promise<DatabaseVerdict> {
  if (plan.storage.length > 0) return unchecked(UNCHECKED_STORAGE);
  const result = await checkCopy(ctx, database);
  if (result === null) return unchecked("no check of a database copy is available");
  const gate = run.records.find((r) => r.phase === "deploy" && r.step === "gate" && r.state === "done");
  const recorded: unknown = Reflect.get(Object(gate?.data.databaseCheck), "accepted");
  const accepted = Array.isArray(recorded) ? recorded.filter((item): item is string => typeof item === "string") : [];
  const problems = result.problems.map(problemKey);
  const unaccepted = problems.filter((line) => !accepted.includes(line));
  if (unaccepted.length > 0) throw new OpsError(fixedText`the stored data of the cutover backup differs from what the release declares in a way the gate did not accept: ${literal(unaccepted.join("; "))}`, 1, "database-check");
  return { checked: true, problems, accepted };
}

/**
 * The rehearsal check of `update prepare`: starts the release on the rehearsal copy, which already holds its storage
 * shape, and asks the same question as the gate about each problem. A refusal to start fails the check; so does an
 * unanswered question, and a failed check writes no receipt. Nothing is checked without a check of a database copy.
 */
export async function rehearseDatabase(ctx: UpdateContext, database: string): Promise<RehearsalCheck | null> {
  if (ctx.checkDatabase === undefined) return null;
  const result = await ctx.checkDatabase(database);
  if (result.refusal !== null) return { name: "database-check", ok: false, detail: `the release refuses to start on the migrated copy: ${result.refusal}` };
  const problems = result.problems.map(problemKey);
  if (problems.length === 0) return { name: "database-check", ok: true, detail: "no problem found" };
  await confirm(ctx.answers, "database-check", fixedText`the stored data differs from what the release declares, and the deploy would carry that into production:\n${literal(problems.map((line) => `- ${line}`).join("\n"))}`);
  return { name: "database-check", ok: true, detail: `accepted: ${problems.join("; ")}`, counts: { accepted: problems.length } };
}
