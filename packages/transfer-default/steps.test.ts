import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { advanceInSteps, WAITS } from "./steps.ts";
import { JOBS, JOBS_SCHEMA, UNCHECKED, type JobRow } from "./store.ts";

it("takes two imports on in turn, one step each, also when one of them has more steps to go", async () => {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
  const names = new Map<string, string>();
  for (const [index, name] of ["first", "second"].entries()) {
    const job = expectOk(
      await db.createOne<JobRow>(JOBS, {
        id: randomUUID(),
        userId: "u",
        size: 0,
        sha256: "",
        received: 0,
        parts: [],
        createdAt: index,
        updatedAt: index,
        expiresAt: 10 ** 12,
        failure: null,
        manifest: null,
        counts: null,
        ...UNCHECKED,
        phase: "importing",
      }),
    );
    names.set(job.id, name);
  }
  const steps: string[] = [];
  const toGo = new Map([
    ["first", 4],
    ["second", 2],
  ]);
  const advanced = await advanceInSteps(
    db,
    100,
    () => false,
    (job) => {
      const name = names.get(job.id) ?? "";
      steps.push(name);
      const left = (toGo.get(name) ?? 0) - 1;
      toGo.set(name, left);
      return Promise.resolve(left > 0 ? { goesOn: true, took: 1 } : WAITS);
    },
  );
  expect(steps).toEqual(["first", "second", "first", "second", "first", "first"]);
  expect(expectOk(advanced)).toEqual({ jobs: 2, cut: false });
});
