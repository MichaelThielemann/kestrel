import { OpsError } from "../errors.ts";
import { confirm } from "../questions.ts";
import { fixedText, literal } from "../redact.ts";
import { discardDatabase } from "../sqlite.ts";
import { workOf } from "./startedWork.ts";
import type {
  DatabaseCheckResult,
  DatabaseProblem,
  RehearsalCheck,
  StartedWork,
  UpdateContext,
  UpdatePlan,
  UpdateReceipt,
} from "./types.ts";

/** What a check of the database found and what was accepted of it, as the journal records it. */
export interface DatabaseVerdict {
  /** The findings of the copy. */
  problems: DatabaseProblem[];
  /** The findings the operator accepted, at `update prepare` or at the gate. */
  accepted: DatabaseProblem[];
}

/** One line that names a finding and its module. */
export const describeProblem = (problem: DatabaseProblem): string =>
  `${problem.module} ${problem.check}: ${problem.message}`;

const same = (a: DatabaseProblem, b: DatabaseProblem): boolean =>
  a.module === b.module && a.check === b.check && a.message === b.message;
const recorded = ({ module, check, message }: DatabaseProblem): DatabaseProblem => ({ module, check, message });
const fixes = (problems: readonly DatabaseProblem[]): string | undefined =>
  [...new Set(problems.flatMap(({ check, hint }) => (hint === undefined ? [] : [`${check}: ${hint}`])))].join("\n") ||
  undefined;
const contains = (list: readonly DatabaseProblem[], problem: DatabaseProblem): boolean =>
  list.some((item) => same(item, problem));

async function checkCopy(ctx: UpdateContext, database: string): Promise<DatabaseCheckResult> {
  const result = await ctx.checkDatabase(database);
  if (result.refusal !== null)
    throw new OpsError(
      fixedText`the start of the release on a copy of the stored data did not pass: ${literal(result.refusal)}`,
      1,
      "database-check",
      result.hint === undefined ? {} : { hint: result.hint },
    );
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
export async function checkAtGate(
  ctx: UpdateContext,
  database: string,
  plan: UpdatePlan,
  receipt: UpdateReceipt | null,
): Promise<DatabaseVerdict> {
  const accepted: DatabaseProblem[] = [];
  if (receipt !== null) {
    const fromReceipt = receiptAccepted(receipt);
    if (fromReceipt === null)
      throw new OpsError(
        fixedText`the receipt of update prepare (run ${literal(receipt.runId)}) holds no passed database-check, so it is not known whether the release starts on the stored data`,
        1,
        "gate",
        { hint: fixedText`run update prepare --env ${literal(ctx.envName)} again for this release` },
      );
    accepted.push(...fromReceipt);
  }
  if (plan.storage.length > 0) return { problems: [], accepted };
  const { problems, started } = await checkCopy(ctx, database);
  if (started !== undefined) discardDatabase(started.file);
  const unanswered = problems.filter((problem) => !contains(accepted, problem));
  if (unanswered.length > 0) {
    await confirm(ctx.answers, "database-check", question(unanswered), fixes(unanswered));
    accepted.push(...unanswered.map(recorded));
  }
  return { problems: problems.map(recorded), accepted };
}

/** What the check after the stop found: what the gate accepted of the findings, and what the release did to stored content on the copy, null for a check that keeps no copy. */
export interface CutoverCheck {
  verdict: DatabaseVerdict;
  work: StartedWork | null;
}

/**
 * Starts the release on a copy after the stop and fails when it finds a problem the gate did not accept or when it
 * refuses to start: a hard failure that rolls back. `accepted` is what the gate recorded.
 */
export async function checkAtCutover(
  ctx: UpdateContext,
  accepted: readonly DatabaseProblem[],
  database: string,
): Promise<CutoverCheck> {
  const { problems, started } = await checkCopy(ctx, database);
  const unaccepted = problems.filter((problem) => !contains(accepted, problem));
  if (unaccepted.length > 0)
    throw new OpsError(
      fixedText`the stored data of the cutover copy differs from what the release declares in a way the gate did not accept: ${literal(unaccepted.map(describeProblem).join("; "))}`,
      1,
      "database-check",
      {
        hint: fixedText`change what the release declares, or deploy again and accept the differences with the answer "database-check"`,
      },
    );
  const verdict: DatabaseVerdict = { problems: problems.map(recorded), accepted: [...accepted] };
  return { verdict, work: started === undefined ? null : workOf(ctx, database, started) };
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
    if (typeof module === "string" && typeof check === "string" && typeof message === "string")
      out.push({ module, check, message });
  }
  return out;
}

/**
 * The rehearsal check of `update prepare`: starts the release on the rehearsal copy, which already holds its storage
 * shape, and asks the same question as the gate about each finding. A refusal to start fails the check; so does an
 * unanswered question, and a failed check writes no receipt. `work` is what the release did to stored content at that
 * start, null when it refused to start.
 */
export async function rehearseDatabase(
  ctx: UpdateContext,
  database: string,
): Promise<{ check: RehearsalCheck; work: StartedWork | null }> {
  const result = await ctx.checkDatabase(database);
  if (result.refusal !== null)
    return {
      check: {
        name: "database-check",
        ok: false,
        detail: `the start of the release on the migrated copy did not pass: ${result.refusal}${result.hint === undefined ? "" : `; ${result.hint}`}`,
      },
      work: null,
    };
  if (result.started !== undefined)
    ctx.out.info(
      fixedText`the release was ready on the copy after ${(result.started.bootMs / 1000).toFixed(1)} s, with everything it changes in the stored data at its first start; a deploy waits for the same start while the app is stopped`,
    );
  const problems = result.problems;
  if (problems.length > 0) await confirm(ctx.answers, "database-check", question(problems), fixes(problems));
  const work = result.started === undefined ? null : workOf(ctx, database, result.started);
  if (problems.length === 0)
    return { check: { name: "database-check", ok: true, detail: "no problem found", accepted: [] }, work };
  return {
    check: {
      name: "database-check",
      ok: true,
      detail: `accepted: ${problems.map(describeProblem).join("; ")}`,
      counts: { accepted: problems.length },
      accepted: problems.map(recorded),
    },
    work,
  };
}
