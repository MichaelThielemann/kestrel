import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { advanceInSteps } from "./steps.ts";
import { JOBS, JOBS_SCHEMA, UNCHECKED, type JobRow } from "./store.ts";

describe("transfer/default steps", () => {
  it("take the other jobs on when the step of one failed, and name every failure", async () => {
    const db = createFakePersistence();
    expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
    const names = new Map<string, string>();
    for (const [index, name] of ["full", "first", "busy", "second"].entries()) {
      const job = expectOk(await db.createOne<JobRow>(JOBS, { id: randomUUID(), userId: "u", size: 0, sha256: "", received: 0, parts: [], createdAt: index, updatedAt: index, expiresAt: 10 ** 12, failure: null, manifest: null, counts: null, ...UNCHECKED, phase: "importing" }));
      names.set(job.id, name);
    }
    const steps: string[] = [];
    const advanced = await advanceInSteps(db, 5, () => false, async (job, limit) => {
      const name = names.get(job.id) ?? "";
      steps.push(name);
      if (name === "full") return err(failure("TRANSIENT", name));
      if (name === "busy") throw new Error(name);
      return ok({ goesOn: limit > 1, took: 2 });
    });
    expect(steps).toEqual(["full", "first", "busy", "second", "first", "second", "first", "second"]);
    expect(expectOk(advanced)).toMatchObject({ jobs: 4, cut: false, failures: [{ message: "full" }, { message: "busy" }] });
  });
});
