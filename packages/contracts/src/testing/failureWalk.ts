import { createStoreFaults, isDistinctFault, type FaultKind, type StoreCall, type StoreFaults } from "./storeFaults.ts";

/** What an operation answered: a `Result`, or any value that says in `ok` whether the operation reported success. */
export interface Reported {
  ok: boolean;
}

/** An operation, its repair and what must hold afterwards, for {@link walkFailures}. */
export interface FailureWalk<W> {
  /** The kinds to walk, in this order; all four by default. An empty list only counts the calls. */
  kinds?: readonly FaultKind[];
  /** The calls to fail; all of them by default. The walk throws when this leaves none. */
  only?: (call: StoreCall, kind: FaultKind) => boolean;
  /** Builds a world of its own for each run, on stores wrapped by `faults`. Its calls are not counted, and none fails. */
  setUp: (faults: StoreFaults) => Promise<W>;
  /**
   * The operation under test. It makes the same calls in the same order in each world. A call it leaves running and that
   * comes after its answer is neither counted nor failed, so it waits for its background work before it answers.
   */
  operation: (world: W) => Promise<Reported>;
  /**
   * `"reported"` takes an operation that throws for one that reports a failure, for a start, which has no other way to
   * say so. By default a throw is a finding, since an operation answers a store failure as an error.
   */
  throws?: "reported";
  /**
   * What happens anyway after a failure: the operation is repeated, the next scheduled run comes, the process starts again.
   * After a `dead` call the world's process answers nothing more, so the repair starts another on the unwrapped stores.
   */
  repair: (world: W, after: { dead: boolean }) => Promise<void>;
  /** What is wrong with the stored state, one text for each problem. It reads the unwrapped stores. */
  problems: (world: W) => Promise<string[]>;
  /** Releases what `setUp` opened. */
  tearDown?: (world: W) => Promise<void>;
}

/** A state a failed call left behind. */
export interface WalkFinding {
  kind: FaultKind;
  /** The number of the failed call, counted from 1. */
  at: number;
  call: StoreCall;
  /**
   * When the state was wrong: `success` right after the operation reported success, before any repair; `repaired` after the
   * repair; `landed` when a `late` call took effect after a repair and another repair followed; `threw` when the operation
   * threw.
   */
  when: "success" | "repaired" | "landed" | "threw";
  problem: string;
}

export interface WalkReport {
  /** The calls of the operation when nothing fails. */
  calls: readonly StoreCall[];
  /** The number of times the operation ran with a failing call. */
  runs: number;
  findings: WalkFinding[];
}

type Ended = { kind: "answered"; ok: boolean } | { kind: "threw"; cause: unknown } | { kind: "dead" };

const reasonOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

async function operate<W>(walk: FailureWalk<W>, world: W, faults: StoreFaults): Promise<Ended> {
  const ended = async (): Promise<Ended> => {
    try {
      const { ok } = await walk.operation(world);
      return { kind: "answered", ok };
    } catch (cause) {
      return { kind: "threw", cause };
    }
  };
  const first = await Promise.race([ended(), faults.died.then((): Ended => ({ kind: "dead" }))]);
  faults.disarm();
  return faults.dead ? { kind: "dead" } : first;
}

async function inWorld<W, T>(walk: FailureWalk<W>, run: (world: W, faults: StoreFaults) => Promise<T>): Promise<T> {
  const faults = createStoreFaults();
  const world = await walk.setUp(faults);
  try {
    return await run(world, faults);
  } finally {
    await walk.tearDown?.(world);
  }
}

async function callsOf<W>(walk: FailureWalk<W>): Promise<readonly StoreCall[]> {
  return inWorld(walk, async (world, faults) => {
    faults.arm();
    const ended = await operate(walk, world, faults);
    if (ended.kind === "threw") throw ended.cause;
    if (ended.kind !== "answered" || !ended.ok)
      throw new Error("failureWalk: the operation fails although no call fails; correct setUp or operation");
    const at: Array<[string, string[]]> = [["the operation", await walk.problems(world)]];
    const calls = [...faults.calls];
    if (calls.length === 0)
      throw new Error("failureWalk: the operation makes no counted call; pass it the stores that faults wraps");
    await walk.repair(world, { dead: false });
    at.push(["the repair", await walk.problems(world)]);
    for (const [after, left] of at)
      if (left.length > 0)
        throw new Error(`failureWalk: the state after ${after} is wrong although no call fails: ${left.join("; ")}`);
    return calls;
  });
}

async function failAt<W>(
  walk: FailureWalk<W>,
  kind: FaultKind,
  at: number,
  counted: StoreCall,
  landing: "before the repair" | "after the repair",
): Promise<WalkFinding[]> {
  return inWorld(walk, async (world, faults) => {
    faults.arm({ call: at, kind });
    const ended = await operate(walk, world, faults);
    const call = faults.hit;
    if (call === undefined)
      throw new Error(
        `failureWalk: the operation ended after ${faults.calls.length} calls and did not reach call ${at}; it must make the same calls in each world`,
      );
    if (call.store !== counted.store || call.method !== counted.method)
      throw new Error(
        `failureWalk: call ${at} is ${counted.store}.${counted.method} when nothing fails and ${call.store}.${call.method} in the run that fails it; the operation must make the same calls in each world`,
      );
    const found: WalkFinding[] = [];
    const note = (when: WalkFinding["when"], problems: readonly string[]): void => {
      for (const problem of problems) found.push({ kind, at, call, when, problem });
    };
    if (ended.kind === "threw" && walk.throws !== "reported") note("threw", [`it threw: ${reasonOf(ended.cause)}`]);
    if (ended.kind === "answered" && ended.ok) note("success", await walk.problems(world));
    if (landing === "before the repair") await faults.land();
    await walk.repair(world, { dead: faults.dead });
    if (landing === "before the repair") note("repaired", await walk.problems(world));
    else if (await faults.land()) {
      await walk.repair(world, { dead: false });
      note("landed", await walk.problems(world));
    }
    return found;
  });
}

/**
 * Runs an operation once to count its calls to the stores, then once more for each call and each kind of failure, and
 * judges the state each run leaves: at once when the operation reported success, and after the repair in any case. A `late`
 * call runs twice: it takes effect before the repair, and between two repairs. A kind that does to a call what `refused`
 * does is left out.
 *
 * Findings are answered, not thrown, so a test can tell known ones from others. It throws when the walk itself is at fault:
 * the operation or its repair leaves a wrong state although no call fails, no call is counted or none is failed, or the call
 * to fail is missing in a run or is one of another store or method.
 */
export async function walkFailures<W>(walk: FailureWalk<W>): Promise<WalkReport> {
  const calls = await callsOf(walk);
  const findings: WalkFinding[] = [];
  let runs = 0;
  const kinds = walk.kinds ?? (["refused", "kept", "dead", "late"] as const);
  for (const kind of kinds)
    for (const [index, call] of calls.entries()) {
      if (!isDistinctFault(call, kind) || walk.only?.(call, kind) === false) continue;
      runs += 1;
      const at = index + 1;
      findings.push(...(await failAt(walk, kind, at, call, "before the repair")));
      if (kind !== "late") continue;
      runs += 1;
      for (const found of await failAt(walk, kind, at, call, "after the repair"))
        if (found.when === "landed") findings.push(found);
    }
  if (kinds.length > 0 && runs === 0)
    throw new Error("failureWalk: no call is failed; only and kinds leave out every call the operation makes");
  return { calls, runs, findings };
}

const WHEN: Readonly<Record<WalkFinding["when"], string>> = {
  success: "right after it reported success",
  repaired: "after the repair",
  landed: "after it landed late and another repair",
  threw: "instead of an error",
};

/** One line for each finding, for the message of a failed assertion. */
export function describeFindings(findings: readonly WalkFinding[]): string[] {
  return findings.map(
    ({ kind, at, call, when, problem }) =>
      `call ${at} ${call.method} ${call.target} ${kind}: ${problem} (${WHEN[when]})`,
  );
}
