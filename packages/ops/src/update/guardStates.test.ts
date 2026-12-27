import { describe, expect, it } from "vitest";
import { listBackups } from "../backup.ts";
import { LOCATION, PREFIXES } from "../harness.fixture.ts";
import { keys } from "../layout.ts";
import { listGenerations, type Generation } from "../replica.ts";
import { useVirtualTime } from "./harness.fixture.ts";
import { ROLLBACK_GUARD_STEP } from "./journal.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import { continueRun, createScenario, deployUntil, type Scenario } from "./scenario.fixture.ts";
import { UPDATE_EXIT, type UpdateContext } from "./types.ts";

useVirtualTime();

const GUARDS = [
  "none",
  "done",
  "failed",
  "killed before its stop",
  "killed inside its stop",
  "killed after its stop",
] as const;
const APPS = ["not started", "the previous release", "the new release"] as const;
const SAVED = [
  "nothing",
  "a synced page",
  "an unsynced page",
  "an unsynced page after a first sync",
  "an unsynced page and a clean stop",
] as const;
const SEALS = ["fresh", "old", "none"] as const;

type Guard = (typeof GUARDS)[number];
type App = (typeof APPS)[number];
type Saved = (typeof SAVED)[number];
type Seal = (typeof SEALS)[number];

const NOTHING = "nothing to say";
const UNSEALED = "asks unsealed-stop";
const WRITTEN = "asks rollback-accepted";
const NAMED = "names backup 2";
const UNKNOWN = "says what is not known";
const UNSEEN = "does not mention the page";

const EXPECTED: Partial<
  Record<"not started" | "started", Partial<Record<Saved, Partial<Record<Seal, Record<Guard, string>>>>>>
> = {
  "not started": {
    nothing: {
      old: {
        none: NOTHING,
        done: NOTHING,
        failed: NOTHING,
        "killed before its stop": NOTHING,
        "killed inside its stop": NOTHING,
        "killed after its stop": NOTHING,
      },
      none: {
        none: NOTHING,
        done: `${UNSEALED}, then ${UNKNOWN}`,
        failed: NOTHING,
        "killed before its stop": UNSEALED,
        "killed inside its stop": NOTHING,
        "killed after its stop": NOTHING,
      },
    },
  },
  started: {
    nothing: {
      fresh: {
        none: NOTHING,
        done: NOTHING,
        failed: NOTHING,
        "killed before its stop": NOTHING,
        "killed inside its stop": NOTHING,
        "killed after its stop": NOTHING,
      },
      old: {
        none: NOTHING,
        done: `${UNSEALED}, then ${UNKNOWN}`,
        failed: UNSEALED,
        "killed before its stop": UNSEALED,
        "killed inside its stop": UNSEALED,
        "killed after its stop": UNSEALED,
      },
      none: {
        none: NOTHING,
        done: `${UNSEALED}, then ${UNKNOWN}`,
        failed: UNSEALED,
        "killed before its stop": UNSEALED,
        "killed inside its stop": UNSEALED,
        "killed after its stop": UNSEALED,
      },
    },
    "a synced page": {
      fresh: {
        none: WRITTEN,
        done: `${WRITTEN}, then ${NAMED}`,
        failed: WRITTEN,
        "killed before its stop": WRITTEN,
        "killed inside its stop": WRITTEN,
        "killed after its stop": WRITTEN,
      },
      none: {
        none: UNSEALED,
        done: `${UNSEALED}, ${WRITTEN}, then ${NAMED}`,
        failed: UNSEALED,
        "killed before its stop": UNSEALED,
        "killed inside its stop": UNSEALED,
        "killed after its stop": UNSEALED,
      },
    },
    "an unsynced page": {
      old: {
        none: UNSEEN,
        done: `${UNSEALED}, then ${UNKNOWN}`,
        failed: UNSEALED,
        "killed before its stop": UNSEALED,
        "killed inside its stop": UNSEALED,
        "killed after its stop": UNSEALED,
      },
      none: {
        none: UNSEEN,
        done: `${UNSEALED}, then ${UNKNOWN}`,
        failed: UNSEALED,
        "killed before its stop": UNSEALED,
        "killed inside its stop": UNSEALED,
        "killed after its stop": UNSEALED,
      },
    },
    "an unsynced page after a first sync": {
      none: {
        none: UNSEALED,
        done: `${UNSEALED}, then ${UNKNOWN}`,
        failed: UNSEALED,
        "killed before its stop": UNSEALED,
        "killed inside its stop": UNSEALED,
        "killed after its stop": UNSEALED,
      },
    },
    "an unsynced page and a clean stop": {
      fresh: {
        none: WRITTEN,
        done: `${WRITTEN}, then ${NAMED}`,
        failed: WRITTEN,
        "killed before its stop": WRITTEN,
        "killed inside its stop": WRITTEN,
        "killed after its stop": WRITTEN,
      },
    },
  },
};

function impossible(app: App, saved: Saved, seal: Seal): string | null {
  if (app === "not started" && saved !== "nothing") return "no app ran that could save a page";
  if (app === "not started" && seal === "fresh") return "no app ran that could write a seal";
  if (saved === "an unsynced page and a clean stop" && seal !== "fresh")
    return "a teardown ships the page and seals the generation";
  if ((saved === "an unsynced page" || saved === "an unsynced page after a first sync") && seal === "fresh")
    return "a teardown that seals ships the page before, which is the row of the clean stop";
  if ((saved === "a synced page" || saved === "an unsynced page after a first sync") && seal === "old")
    return "the first sync writes a generation of its own, so the sealed one is not the newest any more";
  return null;
}

const expected = (guard: Guard, app: App, saved: Saved, seal: Seal): string | undefined =>
  EXPECTED[app === "not started" ? app : "started"]?.[saved]?.[seal]?.[guard];

const PAGE = "saved-by-hand";
const QUESTION = /\(([a-z-]+)\): $/;
const killed = (): Promise<never> => Promise.reject(new Error("the process was killed"));

function breakRollback(ctx: UpdateContext, seal: Seal): void {
  const record = ctx.journal.record.bind(ctx.journal);
  const [step, state] = seal === "old" ? ["stop", "skipped"] : ["re-promote", "done"];
  ctx.journal.record = async (name, ended, data) =>
    name === step && ended === state ? Promise.reject(new Error("the store answered 500")) : record(name, ended, data);
}

async function rollBackOnce(s: Scenario, runId: string, change: (ctx: UpdateContext) => void): Promise<string[]> {
  const { ctx, run } = await continueRun(s, runId, "update rollback");
  const asked: string[] = [];
  ctx.answers = {
    answers: {},
    yes: false,
    prompt: async (question) => {
      const id = QUESTION.exec(question)?.[1] ?? question;
      asked.push(id);
      return id === "rollback-accepted" ? "prod" : "accept";
    },
  };
  change(ctx);
  const outcome = await rollbackCommand(ctx, run);
  expect(outcome, outcome.message).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "rolling-back" });
  return asked;
}

async function startByHand(s: Scenario, app: Exclude<App, "not started">, saved: Saved, seal: Seal): Promise<void> {
  const { target } = s.h;
  if (app === "the previous release") await target.setDroplet(s.previousDroplet);
  const { release } = target;
  const syncs =
    saved === "a synced page" || (saved === "nothing" && seal === "fresh")
      ? Number.POSITIVE_INFINITY
      : saved === "an unsynced page after a first sync"
        ? 1
        : 0;
  Object.assign(release, { seals: seal === "fresh", syncs });
  target.failNextBoot = saved === "an unsynced page and a clean stop";
  await target.start();
  if (saved !== "nothing") target.app?.run(`INSERT INTO pages VALUES ('${PAGE}', 'Saved after a start by hand', '')`);
  if (saved === "a synced page") await target.app?.sync();
  const stop = target.stop.bind(target);
  target.stop = async () => {
    target.stop = stop;
    const stopped = await stop();
    Object.assign(release, { seals: true, syncs: Number.POSITIVE_INFINITY });
    return stopped;
  };
}

async function secondAttempt(s: Scenario, runId: string, guard: Exclude<Guard, "none">, seal: Seal): Promise<string[]> {
  const { target } = s.h;
  const start = target.start.bind(target);
  target.start = () => Promise.reject(new Error("the platform answered 500"));
  try {
    return await rollBackOnce(s, runId, (ctx) => {
      if (guard === "done") return breakRollback(ctx, seal);
      const record = ctx.journal.record.bind(ctx.journal);
      if (guard === "killed inside its stop") {
        let dead = false;
        ctx.journal.record = async (step, state, data) => {
          dead ||= step === "stop" && state === "done";
          return dead ? killed() : record(step, state, data);
        };
        return;
      }
      if (guard === "killed before its stop")
        ctx.journal.record = async (step, state, data) =>
          record(step, state, data).then(() => (step === ROLLBACK_GUARD_STEP ? killed() : undefined));
      else ctx.steps = { ...ctx.steps, waitForSeal: killed };
      if (guard === "killed after its stop")
        ctx.journal.record = async (step, state, data) =>
          step === ROLLBACK_GUARD_STEP && state !== "started" ? killed() : record(step, state, data);
    });
  } finally {
    target.start = start;
  }
}

const safety = async (s: Scenario): Promise<string[]> =>
  (await listBackups({ envName: "prod", backups: s.h.store, location: LOCATION }))
    .filter((b) => b.kind === "pre-restore")
    .sort((a, b) => a.newestWrite - b.newestWrite)
    .map((b) => b.id);

async function resumed(s: Scenario, runId: string): Promise<string> {
  const { ctx, run } = await continueRun(s, runId, "update resume", { answers: {}, yes: false });
  const outcome = await resume(ctx, run);
  const question = /stopped: "([a-z-]+)" needs /.exec(outcome.message)?.[1];
  if (question !== undefined) return `asks ${question}`;
  expect(outcome, outcome.message).toMatchObject({ state: "rolled-back" });
  const backups = await safety(s);
  for (const id of backups) expect(outcome.message).toContain(id);
  const holding: number[] = [];
  for (const [index, id] of backups.entries())
    if (Buffer.from((await s.h.store.get(LOCATION + keys.db(id))) ?? new Uint8Array()).includes(PAGE))
      holding.push(index + 1);
  if (holding.length > 0) return `names backup ${holding.join(" and ")}`;
  return outcome.message.includes("so what the release saved after that is not known and in no backup")
    ? UNKNOWN
    : NOTHING;
}

async function newest(s: Scenario): Promise<Generation> {
  const found = (await listGenerations(s.h.store, PREFIXES.replica)).at(-1);
  if (found === undefined) throw new Error("a generation expected");
  return found;
}

async function outcomeOf(guard: Guard, app: App, saved: Saved, seal: Seal): Promise<string> {
  const s = await createScenario({
    from: { renders: false },
    update: { syncWindowSeconds: 30, sealTimeoutSeconds: 1 },
  });
  try {
    const { runId } = await deployUntil(s, "start");
    await rollBackOnce(s, runId, (ctx) => breakRollback(ctx, seal));
    const before = await newest(s);
    if (app !== "not started") await startByHand(s, app, saved, seal);
    const asked = guard === "none" ? [] : await secondAttempt(s, runId, guard, seal);
    if (guard === "none" && app !== "not started") await s.h.target.stop();
    if (guard !== "done" && guard !== "killed before its stop") {
      const { name, files } = await newest(s);
      expect(files["sealed.json"] === undefined ? "none" : name === before.name ? "old" : "fresh").toBe(seal);
    }
    const told = await resumed(s, runId);
    const end = told === NOTHING && saved !== "nothing" ? UNSEEN : told;
    return guard === "done" && asked.length > 0 ? `${asked.map((id) => `asks ${id}`).join(", ")}, then ${end}` : end;
  } finally {
    await s.h.dispose();
  }
}

const combinations = GUARDS.flatMap((guard) =>
  APPS.flatMap((app) => SAVED.flatMap((saved) => SEALS.map((seal) => ({ guard, app, saved, seal })))),
);

describe("update resume after a rollback that broke, by the second attempt, the app started by hand in between, what it saved and the seal its stop left", () => {
  it("knows an outcome for every combination that can occur, and a reason for every other", () => {
    for (const { guard, app, saved, seal } of combinations)
      expect(expected(guard, app, saved, seal) === undefined, `${guard} | ${app} | ${saved} | ${seal}`).toBe(
        impossible(app, saved, seal) !== null,
      );
  });

  it("passes over a page only where a stop by hand lost it and neither the replica nor the journal shows that an app ran", () => {
    const unseen = combinations.filter(({ guard, app, saved, seal }) =>
      expected(guard, app, saved, seal)?.includes(UNSEEN),
    );
    expect(
      unseen.map(({ guard, saved }) => `${guard} | ${saved}`).filter((row, i, rows) => rows.indexOf(row) === i),
    ).toEqual(["none | an unsynced page"]);
  });

  it.each(combinations.filter(({ app, saved, seal }) => impossible(app, saved, seal) === null))(
    "second attempt $guard, app $app, saved $saved, seal $seal",
    async ({ guard, app, saved, seal }) => {
      expect(await outcomeOf(guard, app, saved, seal)).toBe(expected(guard, app, saved, seal));
    },
  );
});
