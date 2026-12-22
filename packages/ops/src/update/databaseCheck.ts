import { OpsError } from "../errors.ts";
import { confirm } from "../questions.ts";
import { fixedText, literal } from "../redact.ts";
import type { DatabaseCheckResult, DatabaseProblem, RehearsalCheck, UpdateContext, UpdatePlan, UpdateReceipt } from "./types.ts";

/** What a check of the database found and what was accepted of it, as the journal records it. */
export interface DatabaseVerdict {
  /** The findings of the copy. */
  problems: DatabaseProblem[];
  /** The findings the operator accepted, at `update prepare` or at the gate. */
  accepted: DatabaseProblem[];
}

/** One line that names a finding and its module. */
export const describeProblem = (problem: DatabaseProblem): string => `${problem.module} ${problem.check}: ${problem.message}`;

const same = (a: DatabaseProblem, b: DatabaseProblem): boolean => a.module === b.module && a.check === b.check && a.message === b.message;
const contains = (list: readonly DatabaseProblem[], problem: DatabaseProblem): boolean => list.some((item) => same(item, problem));

const NO_CHECK = "this command line cannot check the stored data against what the release declares: the release has no kestrel command line to start it on a copy of the data. Install @michaelthielemann/kestrel-cli in the release, or run the update with kestrel update from the project";

function checker(ctx: UpdateContext): NonNullable<UpdateContext["checkDatabase"]> {
  if (ctx.checkDatabase === null) throw new OpsError(NO_CHECK, 2, "database-check");
  return ctx.checkDatabase;
}

async function checkCopy(ctx: UpdateContext, database: string): Promise<DatabaseCheckResult> {
  const result = await checker(ctx)(database);
  if (result.refusal !== null) throw new OpsError(fixedText`the release refuses to start on a copy of the stored data: ${literal(result.refusal)}`, 1, "database-check");
  return result;
}

const question = (problems: readonly DatabaseProblem[]) =>
  fixedText`the stored data differs from what the release declares, and the deploy would carry that into production:\n${literal(problems.map((problem) => `- ${describeProblem(problem)}`).join("\n"))}`;

/** The findings a receipt's rehearsal accepted; null when its rehearsal holds no passed `database-check`. */
export function receiptAccepted(receipt: UpdateReceipt): DatabaseProblem[] | null {
  const check = receipt.rehearsal.checks.find((c) => c.name === "database-check");
  return check?.ok === true ? (check.accepted ?? []) : null;
}

/**
 * The check of the stored data before the stop. A deploy that needs a receipt takes the findings its rehearsal
 * accepted and refuses a receipt without a passed `database-check`; without storage migrations pending, the release is
 * also started on the copy of the replica the gate holds, and each finding the receipt did not accept is the question
 * `database-check`, which `--yes` does not answer, so an unanswered run ends before anything changed. A release that
 * refuses to start on the copy ends the run too. With storage migrations pending the copy does not have the release's
 * storage shape yet; the check then runs after the stop on the storage-migrated copy.
 */
export async function checkAtGate(ctx: UpdateContext, database: string, plan: UpdatePlan, receipt: UpdateReceipt | null): Promise<DatabaseVerdict> {
  checker(ctx);
  const accepted: DatabaseProblem[] = [];
  if (receipt !== null) {
    const fromReceipt = receiptAccepted(receipt);
    if (fromReceipt === null) throw new OpsError(fixedText`the receipt of update prepare (run ${literal(receipt.runId)}) holds no passed database-check; run update prepare --env ${literal(ctx.envName)} again for this release`, 1, "gate");
    accepted.push(...fromReceipt);
  }
  if (plan.storage.length > 0) return { problems: [...accepted], accepted };
  const problems = (await checkCopy(ctx, database)).problems.map((problem) => ({ ...problem }));
  const unanswered = problems.filter((problem) => !contains(accepted, problem));
  if (unanswered.length > 0) {
    await confirm(ctx.answers, "database-check", question(unanswered));
    accepted.push(...unanswered);
  }
  return { problems, accepted };
}

/**
 * Starts the release on a copy after the stop and fails when it finds a problem the gate did not accept or when it
 * refuses to start: a hard failure that rolls back. `accepted` is what the gate recorded.
 */
export async function checkAtCutover(ctx: UpdateContext, accepted: readonly DatabaseProblem[], database: string): Promise<DatabaseVerdict> {
  const problems = (await checkCopy(ctx, database)).problems.map((problem) => ({ ...problem }));
  const unaccepted = problems.filter((problem) => !contains(accepted, problem));
  if (unaccepted.length > 0) throw new OpsError(fixedText`the stored data of the cutover copy differs from what the release declares in a way the gate did not accept: ${literal(unaccepted.map(describeProblem).join("; "))}`, 1, "database-check");
  return { problems, accepted: [...accepted] };
}

/** The findings the gate recorded as accepted, from its journal record. */
export function gateAccepted(data: Record<string, unknown> | undefined): DatabaseProblem[] {
  const recorded: unknown = Reflect.get(Object(Reflect.get(Object(data), "databaseCheck")), "accepted");
  if (!Array.isArray(recorded)) return [];
  const out: DatabaseProblem[] = [];
  for (const item of recorded) {
    const module: unknown = Reflect.get(Object(item), "module");
    const check: unknown = Reflect.get(Object(item), "check");
    const message: unknown = Reflect.get(Object(item), "message");
    if (typeof module === "string" && typeof check === "string" && typeof message === "string") out.push({ module, check, message });
  }
  return out;
}

/**
 * The rehearsal check of `update prepare`: starts the release on the rehearsal copy, which already holds its storage
 * shape, and asks the same question as the gate about each finding. A refusal to start fails the check; so does an
 * unanswered question, and a failed check writes no receipt. Without a check of a database copy the check fails.
 */
export async function rehearseDatabase(ctx: UpdateContext, database: string): Promise<RehearsalCheck> {
  if (ctx.checkDatabase === null) return { name: "database-check", ok: false, detail: NO_CHECK };
  const result = await ctx.checkDatabase(database);
  if (result.refusal !== null) return { name: "database-check", ok: false, detail: `the release refuses to start on the migrated copy: ${result.refusal}` };
  const problems = result.problems.map((problem) => ({ ...problem }));
  if (problems.length === 0) return { name: "database-check", ok: true, detail: "no problem found", accepted: [] };
  await confirm(ctx.answers, "database-check", question(problems));
  return { name: "database-check", ok: true, detail: `accepted: ${problems.map(describeProblem).join("; ")}`, counts: { accepted: problems.length }, accepted: problems };
}
