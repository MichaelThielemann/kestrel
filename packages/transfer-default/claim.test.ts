import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { err, ok } from "@michaelthielemann/kestrel/result";
import type { EventData } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";
import { ENTRIES, JOBS, UNCHECKED, UNSCHEDULED, type EntryRow, type JobRow } from "./store.ts";

const ANNA = "user-anna";
const START = Date.parse("2026-12-01T10:00:00.000Z");
const STUCK_MS = 60_000;
const JUDGED = { state: "settled", check: { status: "conflict", reason: "username" } } as const;

const BUSY = { code: "TRANSIENT", message: "the store is busy" };

type Write = "claim" | "hold" | "entries";

async function harness() {
  const db = createFakePersistence();
  const raised: EventData[] = [];
  const before: Partial<Record<Write | "first", () => Promise<unknown>>> = {};
  const after: Partial<Record<Write, () => Promise<unknown>>> = {};
  const refuse = new Set<Write>();
  const errors: Array<{ message: string; data: unknown }> = [];
  const logger: Logger = { ...silentLogger, error: (message, data) => void errors.push({ message, data }) };
  const miss = new Set<Write>();
  const wrapped: Persistence = {
    ...db,
    async updateMany(collection, filter, patch) {
      const write: Write | undefined =
        collection === ENTRIES
          ? "entries"
          : collection !== JOBS
            ? undefined
            : "phase" in patch
              ? "claim"
              : "busyAt" in patch
                ? "hold"
                : undefined;
      if (write !== undefined) {
        for (const when of ["first", write] as const) {
          const hook = before[when];
          delete before[when];
          await hook?.();
        }
        if (miss.has(write)) return ok(0);
        if (refuse.has(write))
          return err(failure("TRANSIENT", "the store is busy", { details: { reason: "storage-busy" } }));
      }
      const written = await db.updateMany(collection, filter, patch);
      const hook = write === undefined ? undefined : after[write];
      if (write !== undefined) delete after[write];
      await hook?.();
      return written;
    },
  };
  let clock = START;
  const config = configSchema.parse({
    routes: [
      { pipeline: "importUser", save: "createUser", kind: "user" },
      { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
      { pipeline: "importDeactivateUser", save: "deactivateUser", kind: "deactivateUser" },
    ],
    stuckAfterSeconds: STUCK_MS / 1000,
  });
  const events = { emit: async (_event: string, data: EventData) => void raised.push(data), on: () => () => undefined };
  const transfer = await createTransferDefault(config, {
    db: wrapped,
    blobs: createFakeBlobstore(),
    events,
    logger,
    now: () => clock,
  });
  const job = expectOk(
    await db.createOne<JobRow>(JOBS, {
      id: randomUUID(),
      userId: ANNA,
      size: 0,
      sha256: "",
      received: 0,
      parts: [],
      createdAt: START,
      updatedAt: START,
      expiresAt: START + 86_400_000,
      failure: null,
      manifest: null,
      phase: "checked",
      ...UNCHECKED,
      mode: "import",
      nonce: "first",
      generation: 1,
    }),
  );
  const entry = async (patch: Partial<EntryRow>): Promise<string> =>
    expectOk(
      await db.createOne<EntryRow>(ENTRIES, {
        id: randomUUID(),
        jobId: job.id,
        n: 0,
        area: "users",
        collection: null,
        locale: null,
        sourceId: randomUUID(),
        file: null,
        data: { username: "clara", roles: [], active: true },
        state: "staged",
        ...UNSCHEDULED,
        passes: [],
        updatedAt: START,
        ...patch,
      }),
    ).id;
  const set = async (patch: Partial<JobRow>): Promise<unknown> =>
    expectOk(await db.updateMany<JobRow>(JOBS, { id: job.id }, patch));
  const record = async (id: string, patch: Partial<EntryRow>): Promise<unknown> =>
    expectOk(await db.updateOne<EntryRow>(ENTRIES, id, patch));
  const jobRow = async (): Promise<JobRow | null> => expectOk(await db.findOne<JobRow>(JOBS, { id: job.id }));
  const entryRow = async (id: string): Promise<EntryRow | null> =>
    expectOk(await db.findOne<EntryRow>(ENTRIES, { id }));
  const rows = async (): Promise<EntryRow[]> =>
    expectOk(await db.findMany<EntryRow>(ENTRIES, { jobId: job.id }, { sort: { n: "asc" }, limit: 10 })).items;
  return {
    transfer,
    jobId: job.id,
    before,
    after,
    refuse,
    miss,
    raised,
    errors,
    rows,
    record,
    entry,
    set,
    jobRow,
    entryRow,
    wait: (ms: number) => (clock += ms),
  };
}

describe("a check that starts while the job changes", () => {
  it("leaves the entries as they are when another request took the job first", async () => {
    const h = await harness();
    const id = await h.entry(JUDGED);
    h.before.claim = () => h.set({ phase: "importing" });
    expect(expectErr(await h.transfer.check(h.jobId, ANNA, "import"), "CONFLICT").details).toEqual({
      reason: "phase",
      phase: "importing",
    });
    expect(await h.entryRow(id)).toMatchObject(JUDGED);
  });

  it("lets the import that was confirmed first write its entries", async () => {
    const h = await harness();
    const id = await h.entry({ state: "settled", check: { status: "new" } });
    h.before.first = async () => expectOk(await h.transfer.confirm(h.jobId, ANNA, "skip", false));
    expect(expectErr(await h.transfer.check(h.jobId, ANNA, "import"), "CONFLICT")).toMatchObject({
      message:
        "transfer/default: the job changed in the meantime and is now in phase importing, so this request started no check",
      details: { reason: "phase", phase: "importing" },
    });
    for (let pass = 0; pass < 2; pass++) expectOk(await h.transfer.scheduler.advance());
    expect(await h.entryRow(id)).toMatchObject({ state: "scheduled", pass: "import" });
    expect(h.raised).toHaveLength(1);
  });

  it("keeps what an import under way recorded, and the entry that will deactivate a user", async () => {
    const h = await harness();
    const id = await h.entry({
      state: "settled",
      check: { status: "changed", existingId: randomUUID() },
      data: { username: "clara", roles: [], active: false },
    });
    let planned: EntryRow[] = [];
    h.before.first = async () => {
      expectOk(await h.transfer.confirm(h.jobId, ANNA, "overwrite", false));
      expectOk(await h.transfer.scheduler.advance());
      await h.record(id, { state: "settled", outcome: "updated" });
      planned = await h.rows();
    };
    expectErr(await h.transfer.check(h.jobId, ANNA, "import"), "CONFLICT");
    expect(planned.map((row) => [row.area, row.outcome, row.state])).toEqual([
      ["users", "updated", "settled"],
      ["flag", null, "pending"],
    ]);
    expect(await h.rows()).toEqual(planned);
  });

  it("cannot be confirmed with entries whose earlier verdict is gone", async () => {
    const h = await harness();
    await h.entry(JUDGED);
    h.refuse.add("entries");
    await h.transfer.check(h.jobId, ANNA, "import");
    h.refuse.clear();
    expect(expectErr(await h.transfer.confirm(h.jobId, ANNA, "skip", false), "CONFLICT").details).toEqual({
      reason: "phase",
      phase: "checking",
    });
  });

  it("checks nothing with the earlier verdicts when it is cut off, and transfer.advance goes on with it", async () => {
    const h = await harness();
    const id = await h.entry(JUDGED);
    h.refuse.add("entries");
    expect(expectOk(await h.transfer.check(h.jobId, ANNA, "import")).phase).toBe("checking");
    expect(h.errors).toEqual([
      {
        message:
          "transfer/default: the check was started, and resetting its entries failed; transfer.advance resets them after stuckAfterSeconds",
        data: expect.objectContaining({ jobId: h.jobId, reason: "storage-busy" }) as unknown,
      },
    ]);
    h.refuse.clear();
    expectOk(await h.transfer.scheduler.advance());
    expect(h.raised).toEqual([]);
    expect(await h.jobRow()).toMatchObject({ phase: "checking" });

    h.wait(STUCK_MS + 1);
    expectOk(await h.transfer.scheduler.advance());
    expectOk(await h.transfer.scheduler.advance());
    expect(h.raised).toHaveLength(1);
    expect(await h.entryRow(id)).toMatchObject({ state: "scheduled", pass: "check", check: null });
  });

  it("raises the entries in the first pass of transfer.advance when nothing gets in its way", async () => {
    const h = await harness();
    const id = await h.entry(JUDGED);
    expectOk(await h.transfer.check(h.jobId, ANNA, "import"));
    expect(await h.entryRow(id)).toMatchObject({ state: "staged", check: null });
    expectOk(await h.transfer.scheduler.advance());
    expect(h.raised).toHaveLength(1);
  });

  it("leaves the entries alone when transfer.advance took the job over before it changed them", async () => {
    const h = await harness();
    const id = await h.entry(JUDGED);
    const judged = { state: "settled", pass: "check", check: { status: "new" } } as const;
    h.after.claim = async () => {
      h.wait(STUCK_MS + 1);
      for (let pass = 0; pass < 2; pass++) expectOk(await h.transfer.scheduler.advance());
      expect(h.raised).toHaveLength(1);
      await h.record(id, judged);
    };
    expect(expectOk(await h.transfer.check(h.jobId, ANNA, "import")).phase).toBe("checking");
    expect(await h.entryRow(id)).toMatchObject(judged);
  });

  it("is refused, with the verdicts kept, when the job is cancelled before it changed them", async () => {
    const h = await harness();
    const id = await h.entry(JUDGED);
    h.after.claim = async () => expectOk(await h.transfer.cancel(h.jobId));
    expect(expectErr(await h.transfer.check(h.jobId, ANNA, "import"), "CONFLICT")).toMatchObject({
      message:
        "transfer/default: the job changed in the meantime and is now in phase cancelled, so this request started no check",
      details: { reason: "phase", phase: "cancelled" },
    });
    expect(await h.entryRow(id)).toMatchObject(JUDGED);
    expect(h.errors).toEqual([]);
  });

  it("is not repeated by a transfer.advance that read the job before another one finished it", async () => {
    const h = await harness();
    const id = await h.entry(JUDGED);
    h.refuse.add("entries");
    await h.transfer.check(h.jobId, ANNA, "import");
    h.refuse.clear();
    h.wait(STUCK_MS + 1);
    const judged = { state: "settled", pass: "check", check: { status: "new" } } as const;
    h.before.hold = async () => {
      await h.set({ planned: true, busyAt: 0 });
      await h.record(id, judged);
    };
    expectOk(await h.transfer.scheduler.advance());
    expect(await h.entryRow(id)).toMatchObject(judged);
  });
});

describe("an event whose entry may have moved on", () => {
  const check = { pass: "check", generation: 1 } as const;
  const load = async (
    h: Awaited<ReturnType<typeof harness>>,
    event: { pass: string; generation: number; jobId?: string; nonce?: string; entry?: number },
  ) =>
    h.transfer.scheduler.load(
      "importUser",
      {
        kind: "event",
        name: event.pass === "check" ? "transfer.checkUser.scheduled" : "transfer.importUser.scheduled",
      },
      { jobId: h.jobId, nonce: "first", entry: 0, ...event },
      "run-late",
    );

  const moved = [
    {
      what: "a check, once the import has settled the entry",
      event: check,
      phase: "importing",
      row: { state: "settled", pass: "import", generation: 1, outcome: "skipped" },
      skipped: "settled",
    },
    {
      what: "a check, once the entry waits for its wave",
      event: check,
      phase: "importing",
      row: { state: "pending", pass: "import", route: "importUpdateUser", generation: 1 },
      skipped: "superseded",
    },
    {
      what: "a check, once the import has raised the entry",
      event: check,
      phase: "importing",
      row: { state: "scheduled", pass: "import", route: "importUpdateUser", generation: 2 },
      skipped: "superseded",
    },
    {
      what: "a check, once a second check waits to raise the entry",
      event: check,
      phase: "checking",
      row: { state: "staged", pass: null, route: null, generation: 1 },
      skipped: "superseded",
    },
    {
      what: "a check, once a second check has raised the entry",
      event: check,
      phase: "checking",
      row: { state: "scheduled", pass: "check", generation: 2 },
      skipped: "superseded",
    },
    {
      what: "an import, once the entry is out of attempts in a later run",
      event: { pass: "import", generation: 2 },
      phase: "importing",
      row: { state: "retrying", pass: "import", generation: 3, attempts: 99 },
      skipped: "superseded",
    },
    {
      what: "an import, once the relink pass has raised the entry",
      event: { pass: "import", generation: 2 },
      phase: "relinking",
      row: { state: "scheduled", pass: "relink", generation: 3 },
      skipped: "superseded",
    },
    {
      what: "a relink, once a retry has given the entry back to the relink pass that is still to start",
      event: { pass: "relink", generation: 3 },
      phase: "importing",
      row: { state: "pending", pass: "relink", generation: 3 },
      skipped: "superseded",
    },
  ] as const;

  it.each(moved.map((one) => [one.what, one] as const))(
    "leaves out %s, and changes nothing",
    async (_what, { event, phase, row, skipped }) => {
      const h = await harness();
      await h.set({ phase, planned: true });
      const before = await h.entryRow(await h.entry({ route: "importUser", ...row }));
      expect(expectOk(await load(h, event))).toEqual({ skipped });
      expect(await h.rows()).toEqual([before]);
    },
  );

  it.each(moved.map((one) => [one.what, one] as const))(
    "refuses %s, when the nonce is not the job's",
    async (_what, { event, phase, row }) => {
      const h = await harness();
      await h.set({ phase, planned: true });
      const before = await h.entryRow(await h.entry({ route: "importUser", ...row }));
      expectErr(await load(h, { ...event, nonce: "invented" }), "FORBIDDEN");
      expect(await h.rows()).toEqual([before]);
    },
  );

  it.each([
    ["another pass", { event: { pass: "import", generation: 1 }, phase: "checking", row: {} }],
    ["another pipeline", { event: check, phase: "checking", row: { route: "importUpdateUser" } }],
    ["an entry the job does not have", { event: { ...check, entry: 7 }, phase: "checking", row: {} }],
    ["a pass the job is not in", { event: check, phase: "finished", row: {} }],
  ] as const)("refuses an event for %s, though its nonce is the job's", async (_what, { event, phase, row }) => {
    const h = await harness();
    await h.set({ phase, planned: true });
    const before = await h.entryRow(
      await h.entry({ state: "scheduled", pass: "check", route: "importUser", generation: 1, ...row }),
    );
    expectErr(await load(h, event), "FORBIDDEN");
    expect(await h.rows()).toEqual([before]);
  });

  it("leaves out an event whose job is gone", async () => {
    const h = await harness();
    expect(expectOk(await load(h, { ...check, jobId: randomUUID() }))).toEqual({ skipped: "gone" });
  });

  it("refuses an event for the entry of an export", async () => {
    const h = await harness();
    await h.set({ kind: "export", phase: "exporting" });
    await h.entry({ state: "settled" });
    expectErr(await load(h, check), "FORBIDDEN");
  });

  it("knows the event of an earlier check by its generation, since a second check keeps the nonce", async () => {
    const h = await harness();
    await h.entry({ ...JUDGED, pass: "check", route: "importUser", generation: 1 });
    expectOk(await h.transfer.check(h.jobId, ANNA, "import"));
    expect(expectOk(await load(h, check))).toEqual({ skipped: "superseded" });
    expectOk(await h.transfer.scheduler.advance());
    expect(h.raised).toMatchObject([{ nonce: "first", pass: "check", generation: 2 }]);
    expect(expectOk(await load(h, check))).toEqual({ skipped: "superseded" });
    expect(expectOk(await load(h, { ...check, generation: 2 }))).toMatchObject({ actor: { userId: ANNA } });
  });
});

describe("a retry that starts while the job changes", () => {
  const FAILED = {
    state: "settled",
    pass: "import",
    route: "importUser",
    wave: 0,
    outcome: "failed",
    failure: BUSY,
  } as const;
  const UNLINKED = {
    state: "settled",
    pass: "import",
    wave: 0,
    outcome: "deferred",
    reason: "target-not-imported",
  } as const;

  it("keeps the causes and answers with the phase of the job when another request took it first", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const id = await h.entry(FAILED);
    h.before.first = () => h.set({ phase: "importing" });
    expect(expectErr(await h.transfer.retry(h.jobId, ANNA), "CONFLICT")).toMatchObject({
      message:
        "transfer/default: the job changed in the meantime and is now in phase importing, so this request changed nothing",
      details: { reason: "phase", phase: "importing" },
    });
    expect(await h.entryRow(id)).toMatchObject(FAILED);
  });

  it("is refused, with the causes kept, when its claim matches no job", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const id = await h.entry(FAILED);
    h.miss.add("claim");
    expect(expectErr(await h.transfer.retry(h.jobId, ANNA), "CONFLICT").details).toEqual({
      reason: "phase",
      phase: "finished",
    });
    expect(await h.entryRow(id)).toMatchObject(FAILED);
    h.miss.clear();
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
  });

  it.each([
    { what: "a failed entry", row: FAILED },
    { what: "an entry without its reference", row: UNLINKED },
  ])("can be repeated after the store refused the claim, with $what", async ({ row }) => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const id = await h.entry(row);
    h.refuse.add("claim");
    expectErr(await h.transfer.retry(h.jobId, ANNA), "TRANSIENT");
    expect(await h.entryRow(id)).toMatchObject(row);
    h.refuse.clear();
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
  });

  it("is finished by transfer.advance when it was cut off after the claim, and the job does not end before", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const id = await h.entry(FAILED);
    h.refuse.add("entries");
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
    expect(h.errors).toEqual([
      {
        message:
          "transfer/default: the retry was started, and scheduling its entries failed; transfer.advance schedules them after stuckAfterSeconds",
        data: expect.objectContaining({ jobId: h.jobId, reason: "storage-busy" }) as unknown,
      },
    ]);
    h.refuse.clear();
    expectOk(await h.transfer.scheduler.advance());
    expect(await h.jobRow()).toMatchObject({ phase: "importing" });
    expect(await h.entryRow(id)).toMatchObject(FAILED);

    h.wait(STUCK_MS + 1);
    for (let pass = 0; pass < 2; pass++) expectOk(await h.transfer.scheduler.advance());
    expect(await h.entryRow(id)).toMatchObject({ state: "scheduled", pass: "import", outcome: null, failure: null });
    expect(h.raised).toHaveLength(1);
  });

  it.each([
    { refused: "entries", fault: "answers an error", when: "transfer.advance tries again after stuckAfterSeconds" },
    { refused: "entries", fault: "throws", when: "transfer.advance tries again after stuckAfterSeconds" },
    { refused: "hold", fault: "answers an error", when: "the next transfer.advance tries again" },
    { refused: "hold", fault: "throws", when: "the next transfer.advance tries again" },
  ] as const)(
    "says when it is tried again when the store refuses the $refused of the job once more (it $fault)",
    async ({ refused, fault, when }) => {
      const h = await harness();
      await h.set({ phase: "finished", planned: true });
      await h.entry(FAILED);
      h.refuse.add("entries");
      expectOk(await h.transfer.retry(h.jobId, ANNA));
      await new Promise((resolve) => setImmediate(resolve));
      await h.transfer.scheduler.idle();
      h.refuse.clear();
      h.errors.length = 0;
      h.wait(STUCK_MS + 1);
      if (fault === "answers an error") h.refuse.add(refused);
      else h.before[refused] = () => Promise.reject(new Error("database or disk is full"));
      h.transfer.scheduler.nudge();
      await expect
        .poll(() => h.errors.map(({ message }) => message))
        .toEqual([`transfer/default: advancing the jobs failed; ${when}`]);
    },
  );

  it("leaves the entries alone when transfer.advance took the job over before it changed them", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const id = await h.entry(FAILED);
    const again = {
      state: "settled",
      outcome: "failed",
      failure: { code: "CONFLICT", message: "the username is taken" },
    } as const;
    h.after.claim = async () => {
      h.wait(STUCK_MS + 1);
      for (let pass = 0; pass < 2; pass++) expectOk(await h.transfer.scheduler.advance());
      expect(h.raised).toHaveLength(1);
      await h.record(id, again);
    };
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
    expect(await h.entryRow(id)).toMatchObject(again);
  });

  it("changes nothing more when transfer.advance took the job over between two of its changes", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    await h.entry(FAILED);
    const unlinked = await h.entry({ ...UNLINKED, n: 1, relink: true, reason: null });
    h.after.entries = async () => {
      h.wait(STUCK_MS + 1);
      expectOk(await h.transfer.scheduler.advance());
      await h.record(unlinked, UNLINKED);
    };
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
    expect(await h.entryRow(unlinked)).toMatchObject(UNLINKED);
  });

  it("does not release a job another one holds", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    await h.entry(FAILED);
    const taken = START + 5 * STUCK_MS;
    const takeOverAfter = (changes: number): void =>
      void (h.after.entries = async () => (changes > 1 ? takeOverAfter(changes - 1) : h.set({ busyAt: taken })));
    takeOverAfter(3);
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
    expect(await h.jobRow()).toMatchObject({ busyAt: taken });
  });

  it("is refused, with the causes kept, when the job is cancelled before it changed the entries", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const id = await h.entry(FAILED);
    h.after.claim = async () => expectOk(await h.transfer.cancel(h.jobId));
    expect(expectErr(await h.transfer.retry(h.jobId, ANNA), "CONFLICT")).toMatchObject({
      message:
        "transfer/default: the job changed in the meantime and is now in phase cancelled, so this request started no retry",
      details: { reason: "phase", phase: "cancelled" },
    });
    expect(await h.entryRow(id)).toMatchObject(FAILED);
    expect(await h.jobRow()).toMatchObject({ phase: "cancelled" });
    expect(h.errors).toEqual([]);
  });

  it("is refused, with no entry left waiting, when the job is cancelled between two of its changes", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    const failed = await h.entry(FAILED);
    const unlinked = await h.entry({ ...UNLINKED, n: 1 });
    h.after.entries = async () => expectOk(await h.transfer.cancel(h.jobId));
    expect(expectErr(await h.transfer.retry(h.jobId, ANNA), "CONFLICT").details).toEqual({
      reason: "phase",
      phase: "cancelled",
    });
    expect(await h.entryRow(failed)).toMatchObject({ state: "settled", outcome: "cancelled" });
    expect(await h.entryRow(unlinked)).toMatchObject(UNLINKED);
  });

  it.each([
    { what: "an entry", row: { state: "pending", pass: "import", wave: 0 } },
    { what: "a reference", row: { state: "settled", pass: "import", wave: 0, outcome: "deferred", relink: true } },
  ] as const)("takes up $what that a retry of an earlier release left waiting in a finished job", async ({ row }) => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    await h.entry(row);
    expect(expectOk(await h.transfer.retry(h.jobId, ANNA)).phase).toBe("importing");
  });

  it("still refuses a job that has nothing to try again", async () => {
    const h = await harness();
    await h.set({ phase: "finished", planned: true });
    await h.entry({ state: "settled", pass: "import", wave: 0, outcome: "created" });
    await h.entry({
      n: 1,
      state: "settled",
      pass: "relink",
      wave: 0,
      outcome: "deferred",
      relink: true,
      reason: "changed-since-check",
    });
    expect(expectErr(await h.transfer.retry(h.jobId, ANNA), "CONFLICT").details).toEqual({ reason: "none-failed" });
    expect(await h.jobRow()).toMatchObject({ phase: "finished" });
  });
});

describe("a cancel during the relink pass", () => {
  it.each(["changed-since-check", "version-not-noted"])(
    "keeps the reason %s of an entry the pass left alone",
    async (reason) => {
      const h = await harness();
      await h.set({ phase: "relinking", planned: true });
      const left = await h.entry({ state: "settled", pass: "relink", outcome: "deferred", relink: true, reason });
      const lost = await h.entry({
        n: 1,
        state: "settled",
        pass: "import",
        outcome: "deferred",
        relink: true,
        reason: "written-before-lost-outcome",
      });
      expectOk(await h.transfer.cancel(h.jobId));
      expect(await h.entryRow(left)).toMatchObject({ outcome: "deferred", reason });
      expect(await h.entryRow(lost)).toMatchObject({ outcome: "deferred", reason: "relink-not-run" });
    },
  );

  it("keeps the reason of an entry whose target the import did not write", async () => {
    const h = await harness();
    await h.set({ phase: "relinking", planned: true });
    const lacking = await h.entry({
      state: "settled",
      pass: "import",
      outcome: "deferred",
      reason: "target-not-imported",
      relink: false,
    });
    const waiting = await h.entry({ n: 1, state: "pending", pass: "relink", outcome: "deferred", relink: true });
    const written = await h.entry({ n: 2, state: "settled", pass: "import", outcome: "deferred", relink: true });
    expectOk(await h.transfer.cancel(h.jobId));
    expect(await h.entryRow(lacking)).toMatchObject({
      state: "settled",
      outcome: "deferred",
      reason: "target-not-imported",
    });
    for (const id of [waiting, written])
      expect(await h.entryRow(id)).toMatchObject({ state: "settled", outcome: "deferred", reason: "relink-not-run" });
  });
});
