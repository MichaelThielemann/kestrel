import { beforeEach, describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { expectErr, expectOk } from "../testing/result.ts";
import { createAdvancing, type Advancing } from "./jobs.advancing.ts";
import { RESTS, type JobState } from "./jobs.steps.ts";

const jobState = (id: string, more: Partial<JobState> = {}): JobState => ({
  id,
  phase: "running",
  generation: 0,
  updatedAt: 0,
  ...more,
});

describe("passes over the running jobs", () => {
  let jobs: JobState[];
  let taken: string[];
  let lines: string[];
  let step: (id: string) => ReturnType<Parameters<Advancing["step"]>[1]>;
  let underWay: number;
  let most: number;
  let advancing: Advancing;

  beforeEach(() => {
    jobs = [];
    taken = [];
    lines = [];
    underWay = 0;
    most = 0;
    step = () => Promise.resolve(ok({ goesOn: false, took: 0 }));
    const logger: Logger = { ...silentLogger, error: (message) => void lines.push(message) };
    advancing = createAdvancing(
      logger,
      { failed: "advancing failed", next: "the next one tries again", held: "a later one tries again" },
      async () => {
        most = Math.max(most, ++underWay);
        for (const job of [...jobs]) {
          await advancing.step(job, () => {
            taken.push(job.id);
            return step(job.id);
          });
        }
        underWay--;
        return ok({ jobs: jobs.length, cut: false });
      },
    );
  });

  const nudged = async (jobId?: string): Promise<string[]> => {
    taken = [];
    advancing.nudge(jobId);
    for (let round = 0; round < 3; round++) {
      await new Promise((resolve) => setImmediate(resolve));
      await advancing.idle();
    }
    return taken;
  };

  it("run one at a time, and once more for what was asked for meanwhile", async () => {
    jobs = [jobState("one")];
    let release: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    step = () => waiting.then(() => ok({ goesOn: false, took: 0 }));
    const asked = [advancing.advance()];
    await new Promise((resolve) => setImmediate(resolve));
    expect(taken).toEqual(["one"]);
    asked.push(advancing.advance(), advancing.advance());
    release();
    for (const answer of await Promise.all(asked)) expectOk(answer);
    expect(most).toBe(1);
    expect(taken).toEqual(["one", "one"]);
  });

  it("leave a job that failed or rests out until a request, and hold up no other one", async () => {
    jobs = [jobState("full"), jobState("quiet"), jobState("other")];
    step = (id) =>
      Promise.resolve(
        id === "full" ? err(failure("TRANSIENT", "full")) : ok(id === "quiet" ? RESTS : { goesOn: false, took: 0 }),
      );
    expect(await nudged()).toEqual(["full", "quiet", "other"]);
    expect(await nudged()).toEqual(["other"]);
    expect(await nudged("full")).toEqual(["full", "other"]);
    taken = [];
    expect(expectErr(await advancing.advance(), "TRANSIENT").message).toBe("full");
    expect(taken).toEqual(["full", "quiet", "other"]);
    jobs = [jobState("full", { generation: 1 })];
    expect(await nudged()).toEqual(["full"]);
  });

  it("say in the log when the failure is tried again", async () => {
    jobs = [jobState("one")];
    const cause = failure("TRANSIENT", "full");
    step = () => Promise.resolve(err(cause));
    await nudged();
    advancing.staysHeld(cause);
    await nudged("one");
    expect(lines).toEqual(["advancing failed; the next one tries again", "advancing failed; a later one tries again"]);
  });

  it("start nothing more once stopped", async () => {
    jobs = [jobState("one")];
    advancing.stop();
    expect(await nudged()).toEqual([]);
    expect(advancing.stopped()).toBe(true);
  });
});
