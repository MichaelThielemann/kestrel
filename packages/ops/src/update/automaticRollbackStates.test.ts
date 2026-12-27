import { describe, expect, it } from "vitest";
import { useVirtualTime } from "./harness.fixture.ts";
import { readUpdateRun } from "./journal.ts";
import { resume } from "./resume.ts";
import { rollbackCommand } from "./rollback.ts";
import { continueRun, createScenario, deployUntil, type Scenario } from "./scenario.fixture.ts";
import { nextCommand } from "./status.ts";
import { UPDATE_EXIT, type VerifyResult } from "./types.ts";
import { concludeVerify } from "./verify.ts";

useVirtualTime();

const COMMANDS = ["update deploy", "update resume"] as const;
const RELEASES = [
  "still runs",
  "stopped in order",
  "crashed",
  "stopped in order, then runs again",
  "stopped in order twice",
  "stopped in order, then crashed",
  "never started",
] as const;
const SAVED = [
  "nothing, and synced",
  "a page, and synced it",
  "a page after its last sync",
  "nothing, and never synced",
  "a page, and never synced",
] as const;

type Command = (typeof COMMANDS)[number];
type Release = (typeof RELEASES)[number];
type Saved = (typeof SAVED)[number];

const COMPLETE = "rolls back, and the backup holds the stopped state";
const IN_ORDER = "rolls back, and names what an instance after the stop in order can have saved";
const NO_SYNC = "rolls back, and names what the release can have saved before its first sync";
const WROTE = "holds the run without a stop: the release wrote";
const NOT_CURRENT = "holds the run without a stop: the replica is not current";
const LATE = "starts the release again: it wrote until the stop";
const UNSEALED = "starts the release again: it left no seal";
const EARLIER = "starts the release again: the seal was there before the stop";

const byCommand = (deploy: string, later: string): Record<Command, string> => ({
  "update deploy": deploy,
  "update resume": later,
});
const both = (outcome: string): Record<Command, string> => byCommand(outcome, outcome);

const EXPECTED: Record<Release, Partial<Record<Saved, Record<Command, string>>>> = {
  "still runs": {
    "nothing, and synced": both(COMPLETE),
    "a page, and synced it": both(WROTE),
    "a page after its last sync": both(LATE),
    "nothing, and never synced": both(NOT_CURRENT),
    "a page, and never synced": both(NOT_CURRENT),
  },
  "stopped in order": {
    "nothing, and synced": byCommand(IN_ORDER, EARLIER),
    "a page, and synced it": both(WROTE),
    "a page after its last sync": both(WROTE),
    "nothing, and never synced": both(NO_SYNC),
    "a page, and never synced": both(WROTE),
  },
  crashed: {
    "nothing, and synced": both(UNSEALED),
    "a page, and synced it": both(WROTE),
    "a page after its last sync": both(UNSEALED),
    "nothing, and never synced": both(NO_SYNC),
    "a page, and never synced": both(NO_SYNC),
  },
  "stopped in order, then runs again": {
    "nothing, and synced": both(COMPLETE),
    "a page, and synced it": both(WROTE),
    "a page after its last sync": both(LATE),
    "nothing, and never synced": both(NOT_CURRENT),
    "a page, and never synced": both(NOT_CURRENT),
  },
  "stopped in order twice": {
    "nothing, and synced": byCommand(IN_ORDER, EARLIER),
    "a page, and synced it": both(WROTE),
    "a page after its last sync": both(WROTE),
    "nothing, and never synced": byCommand(IN_ORDER, EARLIER),
    "a page, and never synced": both(WROTE),
  },
  "stopped in order, then crashed": {
    "nothing, and synced": both(UNSEALED),
    "a page, and synced it": both(WROTE),
    "a page after its last sync": both(UNSEALED),
    "nothing, and never synced": byCommand(IN_ORDER, EARLIER),
    "a page, and never synced": byCommand(IN_ORDER, EARLIER),
  },
  "never started": {
    "nothing, and never synced": both(NO_SYNC),
  },
};

const impossible = (release: Release, saved: Saved): string | null =>
  release === "never started" && saved !== "nothing, and never synced"
    ? "no instance ran that could save or sync"
    : null;

const FAILED: VerifyResult = {
  verdict: "failed",
  checks: [{ name: "ready", ok: false, hard: true, detail: "answers 503" }],
  ready: { outcome: "not-ready", status: 503 },
  ownGeneration: null,
};
const UNKNOWN: VerifyResult = {
  ...FAILED,
  verdict: "unverifiable",
  ready: { outcome: "unverifiable", status: null, reason: "no connection" },
};

const neverSyncs = (saved: Saved): boolean => saved.endsWith("never synced");
const runsAtTheCheck = (release: Release): boolean =>
  release === "still runs" || release === "stopped in order, then runs again";

async function saveAndEnd(s: Scenario, release: Release, saved: Saved): Promise<void> {
  const { target } = s.h;
  if (release === "never started") return;
  if (release.startsWith("stopped in order") && release !== "stopped in order") {
    await target.endInstance(true);
    target.release.syncs = neverSyncs(saved) ? 0 : Number.POSITIVE_INFINITY;
    await target.startInstance();
  }
  if (saved.startsWith("a page"))
    target.app?.run("INSERT INTO pages VALUES ('news', 'News', 'saved on the new release')");
  if (saved === "a page, and synced it") await target.app?.sync();
  if (release === "stopped in order" || release === "stopped in order twice") await target.endInstance(true);
  if (release.endsWith("crashed")) await target.endInstance(false);
}

type Waited = readonly [least: number, below: number];
const NO_WINDOW: Waited = [0, 500];
const ONE_WINDOW: Waited = [1000, 1500];
const UNTIL_THE_START: Waited = [1000, 5000];

const REASONS: ReadonlyArray<readonly [RegExp, string, Waited]> = [
  [/the pre-restore backup \S+ holds the stopped state$/, COMPLETE, UNTIL_THE_START],
  [
    / the pre-restore backup \S+ holds that state; the release had stopped in order at that time and no instance ran, so what an instance that started after that saved before its first sync is not known and in no backup$/,
    IN_ORDER,
    UNTIL_THE_START,
  ],
  [
    / no sync of the release since its start: what it saved before its first sync is in no backup, /,
    NO_SYNC,
    UNTIL_THE_START,
  ],
  [
    /, but the new release wrote since its start: pages \(1 added\); nothing was rolled back automatically: /,
    WROTE,
    NO_WINDOW,
  ],
  [
    / could not be read: the running release has (?:not acknowledged|shipped nothing) .* nothing was rolled back automatically: /,
    NOT_CURRENT,
    ONE_WINDOW,
  ],
  [
    /: the new release wrote between the check and the stop: pages \(1 added\); the app was started again; /,
    LATE,
    NO_WINDOW,
  ],
  [
    /: the release left no seal when it stopped, so what it saved after its last shipped segment of \S+Z is not known and in no backup; the app was started again; /,
    UNSEALED,
    ONE_WINDOW,
  ],
  [
    /: the replica still shows the seal of \S+Z, which was there before this stop, and the release left no other, so what it saved after that is not known and in no backup; the app was started again; /,
    EARLIER,
    ONE_WINDOW,
  ],
];

async function outcomeOf(command: Command, release: Release, saved: Saved): Promise<string> {
  const first = release === "still runs" || release === "stopped in order" || release === "crashed";
  const s = await createScenario({
    from: { renders: false },
    to: { renders: false, crashes: release === "never started", ...(first && neverSyncs(saved) ? { syncs: 0 } : {}) },
    update: { syncWindowSeconds: runsAtTheCheck(release) && neverSyncs(saved) ? 1 : 30, sealTimeoutSeconds: 1 },
  });
  try {
    const { ctx, runId } = await deployUntil(s, "start");
    if (command === "update resume")
      expect(await concludeVerify(ctx, "deploy", UNKNOWN)).toMatchObject({
        exitCode: UPDATE_EXIT.refused,
        state: "halted",
      });
    await saveAndEnd(s, release, saved);
    const stops = s.h.target.actions.length;
    const later = command === "update deploy" ? null : await continueRun(s, runId, command);
    if (later !== null) later.ctx.steps = { ...later.ctx.steps, verify: async () => FAILED };
    const began = Date.now();
    const outcome = later === null ? await concludeVerify(ctx, "deploy", FAILED) : await resume(later.ctx, later.run);
    const waited = Date.now() - began;
    const told = REASONS.filter(([reason]) => reason.test(outcome.message));
    expect(
      told.map(([, end]) => end),
      outcome.message,
    ).toHaveLength(1);
    const [, end, [least, below]] = told[0] ?? [null, "", NO_WINDOW];
    expect(waited, end).toBeGreaterThanOrEqual(least);
    expect(waited, end).toBeLessThan(below);
    expect(outcome, outcome.message).toMatchObject(
      end.startsWith("rolls back")
        ? { exitCode: UPDATE_EXIT.rolledBack, state: "rolled-back" }
        : { exitCode: UPDATE_EXIT.refused, state: "halted" },
    );
    expect(s.h.target.release.runtime).toBe(end.startsWith("rolls back") ? "6.0.0" : "7.0.0");
    if (!end.startsWith("rolls back"))
      expect(nextCommand(await readUpdateRun(ctx, runId), "update deploy")).toBe(
        `kestrel update ${end === EARLIER || end === UNSEALED ? "rollback" : "resume"} --env prod --run ${runId}`,
      );
    if (end.startsWith("holds")) expect(s.h.target.actions).toHaveLength(stops);
    if (end.startsWith("starts")) expect(s.h.target.actions.slice(stops)).toEqual(["stop", "start"]);
    return end;
  } finally {
    await s.h.dispose();
  }
}

const combinations = COMMANDS.flatMap((command) =>
  RELEASES.flatMap((release) => SAVED.map((saved) => ({ command, release, saved }))),
);

describe("the automatic rollback after a failed verification, by the command that verified, what became of the release and what its last instance saved", () => {
  it("knows an outcome for every combination that can occur, and a reason for every other", () => {
    for (const { command, release, saved } of combinations)
      expect(EXPECTED[release][saved]?.[command] === undefined, `${command} | ${release} | ${saved}`).toBe(
        impossible(release, saved) !== null,
      );
  });

  it("goes back on the seal of a stop in order only within the command that started the release, since the app can have been started by hand before a later one", () => {
    const inOrder = combinations.filter(
      ({ command, release, saved }) => EXPECTED[release][saved]?.[command] === IN_ORDER,
    );
    expect(new Set(inOrder.map(({ command }) => command))).toEqual(new Set(["update deploy"]));
    for (const { release, saved } of inOrder) expect(EXPECTED[release][saved]?.["update resume"]).toBe(EARLIER);
  });

  it.each(combinations.filter(({ release, saved }) => impossible(release, saved) === null))(
    "$command, release $release, saved $saved",
    async ({ command, release, saved }) => {
      expect(await outcomeOf(command, release, saved)).toBe(EXPECTED[release][saved]?.[command]);
    },
  );

  it.each([
    [
      "keeps stopping in order",
      true,
      /the replica still shows the seal of \S+Z, which was there before this stop, and the release left no other, so what it saved after that is not known and in no backup$/,
    ],
    [
      "keeps crashing",
      false,
      /the release left no seal when it stopped, so what it saved after its last shipped segment of \S+Z is not known and in no backup$/,
    ],
  ])(
    "names update rollback and the answer it needs first for a release that %s, and goes back with it",
    async (_what, teardown, why) => {
      const s = await createScenario({
        from: { renders: false },
        to: { renders: false },
        update: { syncWindowSeconds: 30, sealTimeoutSeconds: 1 },
      });
      try {
        const { ctx, runId } = await deployUntil(s, "start");
        expect(await concludeVerify(ctx, "deploy", UNKNOWN)).toMatchObject({
          exitCode: UPDATE_EXIT.refused,
          state: "halted",
        });
        const scope = `--env prod --run ${runId}`;
        for (let round = 0; round < 2; round++) {
          await s.h.target.endInstance(teardown);
          const later = await continueRun(s, runId, "update resume");
          later.ctx.steps = { ...later.ctx.steps, verify: async () => FAILED };
          const held = await resume(later.ctx, later.run);
          expect(held).toMatchObject({ exitCode: UPDATE_EXIT.refused, state: "halted" });
          const [reason = "", next] = held.message.split("; the app was started again; ");
          expect(reason).toMatch(why);
          expect(next).toBe(
            `anything saved after that time and before the stop is lost either way; update rollback ${scope} asks before it discards what was written since, also "unsealed-stop" when its stop leaves no seal again, and takes a safety backup before it rolls back; update resume ${scope} helps when the release starts now and stays up: it verifies the release again, and once that passes, update accept ${scope} keeps what it wrote`,
          );
          expect(nextCommand(await readUpdateRun(ctx, runId), "update deploy")).toBe(
            `kestrel update rollback ${scope}`,
          );
        }
        await s.h.target.endInstance(teardown);
        const byHand = await continueRun(s, runId, "update rollback");
        const back = await rollbackCommand(byHand.ctx, byHand.run);
        expect(back, back.message).toMatchObject({ exitCode: UPDATE_EXIT.done, state: "rolled-back" });
        expect(s.h.target.release.runtime).toBe("6.0.0");
      } finally {
        await s.h.dispose();
      }
    },
  );
});
