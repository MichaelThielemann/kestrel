import { beforeEach, describe, expect, it } from "vitest";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectOk } from "../testing/result.ts";
import { advanceInSteps, moveJob, WAITS, type JobState } from "./jobs.steps.ts";

const JOBS = "jobs";
const SCHEMA = { phase: "string", generation: "number", updatedAt: "number" } as const;

describe("the steps of jobs", () => {
  let db: ReturnType<typeof createFakePersistence>;

  beforeEach(async () => {
    db = createFakePersistence();
    expectOk(await db.ensureCollection(JOBS, SCHEMA));
  });

  const job = async (id: string, more: Partial<JobState> = {}): Promise<JobState> =>
    expectOk(await db.createOne<JobState>(JOBS, { id, phase: "running", generation: 1, updatedAt: 1, ...more }));
  const under = (limit = 100) => ({
    jobs: JOBS,
    phases: ["running"],
    limit,
    atOnce: 20,
    reach: "every" as const,
    stopped: () => false,
  });

  it("are taken in turn, one step of each job, also when one job has more steps to go", async () => {
    await job("first", { updatedAt: 1 });
    await job("second", { updatedAt: 2 });
    await job("ended", { phase: "finished" });
    const toGo = new Map([
      ["first", 3],
      ["second", 2],
    ]);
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

  it("reach every job in one pass, also when more are under way than take turns at once and all of them wait", async () => {
    for (let n = 0; n < 7; n++) await job(`job-${n}`, { updatedAt: 7 - n });
    const steps: string[] = [];
    const advanced = await advanceInSteps(db, { ...under(), atOnce: 3 }, ({ id }) => {
      steps.push(id);
      return Promise.resolve(steps.filter((other) => other === id).length < 2 ? { goesOn: true, took: 1 } : WAITS);
    });
    expect(expectOk(advanced)).toEqual({ jobs: 7, cut: false });
    expect(steps.slice(0, 6)).toEqual(["job-0", "job-1", "job-2", "job-0", "job-1", "job-2"]);
    expect(new Set(steps).size).toBe(7);
  });

  it("start no further group of jobs once the module stopped", async () => {
    for (let n = 0; n < 5; n++) await job(`job-${n}`);
    const steps: string[] = [];
    const advanced = await advanceInSteps(db, { ...under(), atOnce: 2, stopped: () => steps.length >= 2 }, ({ id }) => {
      steps.push(id);
      return Promise.resolve(WAITS);
    });
    expect(steps).toEqual(["job-0", "job-1"]);
    expect(expectOk(advanced)).toEqual({ jobs: 2, cut: false });
  });

  it("take only the jobs changed longest ago for a module that asks for no more", async () => {
    for (let n = 0; n < 5; n++) await job(`job-${n}`, { updatedAt: 5 - n });
    const steps: string[] = [];
    const advanced = await advanceInSteps(db, { ...under(), atOnce: 2, reach: "oldest" }, ({ id }) => {
      steps.push(id);
      return Promise.resolve(WAITS);
    });
    expect(steps).toEqual(["job-4", "job-3"]);
    expect(expectOk(advanced)).toEqual({ jobs: 2, cut: false });
  });

  it("change a job only in the phase and generation it was read in", async () => {
    const read = await job("one");
    expect(expectOk(await moveJob(db, JOBS, read, { phase: "finished" }, { updatedAt: 7 }))).toBe(false);
    expect(expectOk(await moveJob(db, JOBS, read, { generation: 2 }))).toBe(true);
    expect(expectOk(await moveJob(db, JOBS, read, { phase: "finished" }))).toBe(false);
    expect(expectOk(await db.findOne<JobState>(JOBS, { id: "one" }))).toMatchObject({
      phase: "running",
      generation: 2,
    });
  });
});
