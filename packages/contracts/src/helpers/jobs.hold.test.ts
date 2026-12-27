import { beforeEach, describe, expect, it, vi } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { createFakePersistence } from "../testing/fakePersistence.ts";
import { expectErr, expectOk } from "../testing/result.ts";
import { whileHeld, type HoldState } from "./jobs.hold.ts";

const JOBS = "jobs";
const NOTES = "notes";

describe("holding a job", () => {
  let db: ReturnType<typeof createFakePersistence>;
  let job: HoldState;
  let clock: number;
  const staysHeld = vi.fn();
  const options = { now: () => clock, stuckMs: 100, staysHeld };
  const held = () => ({ module: "acme/default", jobs: JOBS, job });
  const stored = async (): Promise<HoldState | null> => expectOk(await db.findOne<HoldState>(JOBS, { id: "one" }));

  beforeEach(async () => {
    clock = 1000;
    staysHeld.mockReset();
    db = createFakePersistence();
    expectOk(
      await db.ensureCollection(JOBS, { phase: "string", generation: "number", busyAt: "number", updatedAt: "number" }),
    );
    expectOk(await db.ensureCollection(NOTES, { text: "string" }));
    job = expectOk(
      await db.createOne<HoldState>(JOBS, { id: "one", phase: "running", generation: 1, busyAt: 0, updatedAt: 1 }),
    );
  });

  it("writes what the work answers and gives the job up", async () => {
    expect(
      expectOk(
        await whileHeld(db, held(), options, async () => {
          expect((await stored())?.busyAt).toBe(1000);
          return ok({ phase: "finished" });
        }),
      ),
    ).toBe(true);
    expect(await stored()).toMatchObject({ phase: "finished", busyAt: 0, updatedAt: 1000 });
  });

  it("is refused while another one holds the job, until that hold is not renewed for so long that it is stuck", async () => {
    const work = vi.fn(() => Promise.resolve(ok({})));
    expectOk(await db.updateOne<HoldState>(JOBS, "one", { busyAt: 950 }));
    expect(expectOk(await whileHeld(db, held(), options, work))).toBe(false);
    expect(work).not.toHaveBeenCalled();
    clock = 1051;
    expect(expectOk(await whileHeld(db, held(), options, work))).toBe(true);
  });

  it("writes nothing more once another one took the job", async () => {
    const answered = await whileHeld(db, held(), options, async (store) => {
      expectOk(await store.createOne(NOTES, { text: "before" }));
      expectOk(await db.updateOne<HoldState>(JOBS, "one", { busyAt: 5000 }));
      expect(expectErr(await store.createOne(NOTES, { text: "after" }), "CONFLICT").message).toBe(
        "acme/default: another process or a cancel took the job, so its entries were left as they are",
      );
      return ok({ phase: "finished" });
    });
    expect(expectOk(answered)).toBe(false);
    expect(expectOk(await db.count(NOTES, {}))).toBe(1);
    expect(await stored()).toMatchObject({ phase: "running", busyAt: 5000 });
  });

  it.each(["answers", "throws"] as const)("gives the job up when the work %s a failure", async (how) => {
    const work = () =>
      how === "throws" ? Promise.reject(new Error("broken")) : Promise.resolve(err(failure("TRANSIENT", "broken")));
    const said = await whileHeld(db, held(), options, work).then(
      (result) => expectErr(result, "TRANSIENT").message,
      (error: unknown) => (error instanceof Error ? error.message : ""),
    );
    expect(said).toBe("broken");
    expect((await stored())?.busyAt).toBe(0);
    expect(staysHeld).not.toHaveBeenCalled();
  });

  it("tells the cause when the store refuses to give the job up", async () => {
    const cause = failure("TRANSIENT", "the disk is full");
    expectErr(
      await whileHeld(
        {
          ...db,
          updateMany: async (...args) => ((await stored())?.busyAt === 0 ? db.updateMany(...args) : err(cause)),
        },
        held(),
        options,
        () => Promise.resolve(err(cause)),
      ),
      "TRANSIENT",
    );
    expect(staysHeld).toHaveBeenCalledWith(cause);
  });
});
