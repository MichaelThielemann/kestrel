import { beforeEach, describe, expect, it } from "vitest";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectOk } from "../testing/result.ts";
import { advanceInSteps, moveJob, WAITS, type JobState } from "./jobs.steps.ts";

const JOBS = "jobs";
const SCHEMA = { phase: "string", generation: "number", busyAt: "number", updatedAt: "number" } as const;

describe("the steps of jobs", () => {
  let db: ReturnType<typeof createFakePersistence>;

  beforeEach(async () => {
    db = createFakePersistence();
    expectOk(await db.ensureCollection(JOBS, SCHEMA));
  });

  const job = async (id: string, more: Partial<JobState> = {}): Promise<JobState> => expectOk(await db.createOne<JobState>(JOBS, { id, phase: "running", generation: 1, busyAt: 0, updatedAt: 1, ...more }));
  const under = (limit = 100) => ({ jobs: JOBS, phases: ["running"], limit, stopped: () => false });

  it("are taken in turn, one step of each job, also when one job has more steps to go", async () => {
    await job("first", { updatedAt: 1 });
    await job("second", { updatedAt: 2 });
    await job("ended", { phase: "finished" });
    const toGo = new Map([["first", 3], ["second", 2]]);
    const steps: string[] = [];
    const advanced = await advanceInSteps(db, under(), ({ id }) => {
      steps.push(id);
      const left = (toGo.get(id) ?? 0) - 1;
      toGo.set(id, left);
      return Promise.resolve(left > 0 ? { goesOn: true, took: 1 } : WAITS);
    });
    expect(steps).toEqual(["first", "second", "first", "second", "first"]);
    expect(expectOk(advanced)).toEqual({ jobs: 2, cut: false });
  });

  it("end for a job that took its limit of entries, and say so", async () => {
    await job("long");
    const limits: number[] = [];
    const advanced = await advanceInSteps(db, under(5), (_, limit) => {
      limits.push(limit);
      return Promise.resolve({ goesOn: true, took: 2 });
    });
    expect(limits).toEqual([5, 3, 1]);
    expect(expectOk(advanced)).toEqual({ jobs: 1, cut: true });
  });

  it("change a job only in the phase and generation it was read in", async () => {
    const read = await job("one");
    expect(expectOk(await moveJob(db, JOBS, read, { phase: "finished" }, { busyAt: 7 }))).toBe(false);
    expect(expectOk(await moveJob(db, JOBS, read, { generation: 2 }))).toBe(true);
    expect(expectOk(await moveJob(db, JOBS, read, { phase: "finished" }))).toBe(false);
    expect(expectOk(await db.findOne<JobState>(JOBS, { id: "one" }))).toMatchObject({ phase: "running", generation: 2 });
  });
});
