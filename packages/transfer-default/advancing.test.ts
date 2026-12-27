import { beforeEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createAdvancing } from "./advancing.ts";
import type { JobRow } from "./store.ts";

const WAITS_FOR_ADVANCE = "transfer/default: advancing the jobs failed; the next transfer.advance tries again";

const jobRow = (id: string, more: Partial<JobRow> = {}): JobRow =>
  boundaryCast<JobRow>({ id, phase: "importing", generation: 0, ...more }, "host");

describe("transfer/default passes over the running jobs", () => {
  let jobs: JobRow[];
  let failing: Map<string, "answers" | "throws">;
  let taken: string[];
  let lines: Array<{ message: string; error: unknown }>;
  let during: (id: string) => void;
  let passFails: "answers" | "throws" | null;
  let advancing: ReturnType<typeof createAdvancing>;

  beforeEach(() => {
    jobs = [];
    failing = new Map();
    taken = [];
    lines = [];
    during = () => undefined;
    passFails = null;
    const logger: Logger = {
      ...silentLogger,
      error: (message, data) => void lines.push({ message, error: data?.error }),
    };
    advancing = createAdvancing(logger, "jobs", async () => {
      for (const job of [...jobs]) {
        await advancing.step(job, async () => {
          taken.push(job.id);
          during(job.id);
          const failed = failing.get(job.id);
          if (failed === "throws") throw new Error(job.id);
          return failed === undefined ? ok({ goesOn: false, took: 0 }) : err(failure("TRANSIENT", job.id));
        });
      }
      if (passFails === "throws") throw new Error("pass");
      return passFails === null ? ok({ jobs: jobs.length, cut: false }) : err(failure("TRANSIENT", "pass"));
    });
  });

  const nudged = async (jobId?: string): Promise<string[]> => {
    taken.length = 0;
    advancing.nudge(jobId);
    for (let round = 0; round < 3; round++) {
      await new Promise((resolve) => setImmediate(resolve));
      await advancing.idle();
    }
    return [...taken];
  };

  it("take the other jobs on when one fails, and name every failure once", async () => {
    jobs = [jobRow("full"), jobRow("first"), jobRow("busy"), jobRow("second")];
    failing.set("full", "throws").set("busy", "answers");
    expect(await nudged()).toEqual(["full", "first", "busy", "second"]);
    expect(lines).toHaveLength(2);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: WAITS_FOR_ADVANCE, error: "full" }),
        expect.objectContaining({ message: WAITS_FOR_ADVANCE }),
      ]),
    );
  });

  it.each(["answers", "throws"] as const)(
    "name the jobs that failed also when the store fails for all of them afterwards (it %s)",
    async (how) => {
      jobs = [jobRow("full"), jobRow("busy")];
      failing.set("full", "throws").set("busy", "throws");
      passFails = how;
      await nudged();
      expect(lines.map(({ message }) => message)).toEqual([WAITS_FOR_ADVANCE, WAITS_FOR_ADVANCE, WAITS_FOR_ADVANCE]);
      expect(lines.slice(0, 2).map(({ error }) => error)).toEqual(["full", "busy"]);
      lines.length = 0;
      const answered = await advancing.advance().then(
        (result) => expectErr(result, "TRANSIENT").message,
        (error: unknown) => (error instanceof Error ? error.message : ""),
      );
      expect(answered).toBe("pass");
      expect(lines.map(({ error }) => error)).toEqual(["full", "busy"]);
    },
  );

  it("leave a failed job out until transfer.advance, which takes it again", async () => {
    jobs = [jobRow("full"), jobRow("other")];
    failing.set("full", "answers");
    expect(await nudged()).toEqual(["full", "other"]);
    expect(await nudged()).toEqual(["other"]);
    expect(await nudged()).toEqual(["other"]);
    expect(lines).toHaveLength(1);
    taken.length = 0;
    expect(expectErr(await advancing.advance(), "TRANSIENT").message).toBe("full");
    expect(taken).toEqual(["full", "other"]);
    expect(await nudged()).toEqual(["other"]);
    failing.clear();
    taken.length = 0;
    expectOk(await advancing.advance());
    expect(await nudged()).toEqual(["full", "other"]);
  });

  it.each(["before", "after"] as const)(
    "take a failed job again when transfer.advance runs while the pass is under way, asked for %s it failed",
    async (when) => {
      jobs = [jobRow("full"), jobRow("other")];
      failing.set("full", "answers");
      const asked: Array<Promise<unknown>> = [];
      during = (id) => {
        if (asked.length === 0 && id === (when === "before" ? "full" : "other"))
          asked.push(advancing.advance().catch(() => undefined));
      };
      expect(await nudged()).toEqual(["full", "other", "full", "other"]);
      await Promise.all(asked);
      expect(await nudged()).toEqual(["other"]);
    },
  );

  it("take a failed job again when transfer.advance has them run later", async () => {
    jobs = [jobRow("full")];
    failing.set("full", "answers");
    await nudged();
    taken.length = 0;
    advancing.advanceLater();
    await new Promise((resolve) => setImmediate(resolve));
    await advancing.idle();
    expect(taken).toEqual(["full"]);
    expect(lines).toHaveLength(2);
  });

  it("take a failed job again when a request on it moves the jobs on, and no other failed one", async () => {
    jobs = [jobRow("full"), jobRow("busy")];
    failing.set("full", "answers").set("busy", "answers");
    await nudged();
    expect(await nudged("busy")).toEqual(["busy"]);
    expect(await nudged()).toEqual([]);
  });

  it.each([{ phase: "relinking" }, { generation: 1 }] as const)(
    "take a failed job again once it is %o",
    async (more) => {
      jobs = [jobRow("full")];
      failing.set("full", "answers");
      await nudged();
      jobs = [jobRow("full", more)];
      expect(await nudged()).toEqual(["full"]);
    },
  );

  it("forget a failed job that is not running any more", async () => {
    jobs = [jobRow("full")];
    failing.set("full", "answers");
    await nudged();
    jobs = [];
    await nudged();
    jobs = [jobRow("full")];
    expect(await nudged()).toEqual(["full"]);
  });
});
