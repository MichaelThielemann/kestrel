import { randomUUID } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence, PersistenceError } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { configSchema } from "./config.ts";
import { createExporter } from "./exports.ts";
import { createTransferDefault } from "./impl.ts";
import { stagedPrefix } from "./staging.ts";
import {
  ENTRIES,
  ENTRIES_SCHEMA,
  JOBS,
  JOBS_SCHEMA,
  UNCHECKED,
  UNSCHEDULED,
  type ExportTask,
  type JobRow,
} from "./store.ts";

const config = configSchema.parse({
  exports: [{ pipeline: "exportUsers", read: "listUsers", area: "users" }],
  stuckAfterSeconds: 60,
});
const USERS: ExportTask = { pipeline: "exportUsers", area: "users", collection: null, locale: null };
const events: Events = { emit: async () => undefined, on: () => () => undefined };
const info = { chunkOf: () => null, kestrelVersion: () => "0.0.0" };

async function store(): Promise<Persistence> {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
  expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
  return db;
}

async function job(db: Persistence, patch: Partial<JobRow>): Promise<JobRow> {
  return expectOk(
    await db.createOne<JobRow>(JOBS, {
      id: randomUUID(),
      userId: "u",
      phase: "exporting",
      size: 0,
      sha256: "",
      received: 0,
      parts: [],
      createdAt: 0,
      updatedAt: 0,
      expiresAt: 10 ** 12,
      failure: null,
      manifest: null,
      counts: null,
      ...UNCHECKED,
      kind: "export",
      nonce: "n",
      plan: { tasks: [USERS], task: 0, offset: 0, scheduledAt: null, rows: 0 },
      ...patch,
    }),
  );
}

describe("transfer/default export races", () => {
  it("keeps the archive of the packer that holds the export and removes only its own parts when it loses the hold", async () => {
    const db = await store();
    const blobs = createFakeBlobstore();
    let clock = 1_000_000;
    const now = () => clock;
    const exported = await job(db, {
      phase: "packing",
      plan: { tasks: [USERS], task: 1, offset: 0, scheduledAt: null, rows: 1 },
    });
    expectOk(
      await db.createOne(ENTRIES, {
        jobId: exported.id,
        n: 0,
        area: "users",
        collection: null,
        locale: null,
        sourceId: "0a0a0a0a-0000-4000-8000-00000000000a",
        file: null,
        data: { id: "0a0a0a0a-0000-4000-8000-00000000000a", username: "ada", roles: ["admin"], active: true },
        state: "settled",
        ...UNSCHEDULED,
        passes: [],
        updatedAt: 0,
      }),
    );
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: Blobstore = {
      ...blobs,
      async put(key, data) {
        await held;
        return blobs.put(key, data);
      },
    };
    const first = createExporter(config, { db, blobs: slow, events, now }, info);
    const second = createExporter(config, { db, blobs, events, now }, info);
    const stalled = first.advance();
    await new Promise((resolve) => setTimeout(resolve, 5));
    clock += 61_000;
    expectOk(await second.advance());
    const finished = expectOk(await db.findOne<JobRow>(JOBS, { id: exported.id }));
    expect(finished?.phase).toBe("finished");
    release();
    expectOk(await stalled);
    const after = expectOk(await db.findOne<JobRow>(JOBS, { id: exported.id }));
    expect(after?.parts).toEqual(finished?.parts);
    const stored = expectOk(await blobs.list(`${config.prefix}uploads/${exported.id}/`)).map((blob) => blob.key);
    expect(stored.sort()).toEqual((finished?.parts ?? []).map((part) => part.key).sort());
    const bytes = expectOk(await second.download(exported.id, "u", 0)).data;
    expect(Object.keys(unzipSync(bytes)).sort()).toEqual(["manifest.json", "users.jsonl"]);
  });

  it("removes what a chunk wrote when the export was cancelled while the chunk was being added", async () => {
    const base = await store();
    const blobs = createFakeBlobstore();
    const exported = await job(base, { runId: "run-1", claimedAt: 0 });
    const db: Persistence = {
      ...base,
      async createOne(collection, data) {
        const created = await base.createOne(collection, data);
        if (collection === ENTRIES)
          expectOk(await base.updateMany<JobRow>(JOBS, { id: exported.id }, { phase: "cancelled", runId: null }));
        return created;
      },
    };
    const exporter = createExporter(config, { db, blobs, events, now: Date.now }, info);
    const appended = await exporter.append("run-1", [
      { id: "0b0b0b0b-0000-4000-8000-00000000000b", username: "bo", roles: [], active: true },
    ]);
    expect(appended).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(expectOk(await base.count(ENTRIES, { jobId: exported.id }))).toBe(0);
  });

  it("fails an export whose file would not be read back, says so and removes what it read and wrote but the entry it names", async () => {
    const on = await packing();
    const { id } = await on.add(1);
    expectOk(await on.db.updateMany(ENTRIES, { jobId: id, area: "media" }, { data: { id: "no uuid" } }));
    await on.exporter().nudged();
    expect(await on.row(id)).toMatchObject({
      phase: "failed",
      busyAt: 0,
      exportLock: null,
      parts: [],
      failure: { reason: "invalid-entry", member: "media.jsonl" },
    });
    expect(on.failed).toEqual([expect.objectContaining({ jobId: id, reason: "invalid-entry" })]);
    expect(expectOk(await on.blobs.list(inParts.prefix))).toEqual([]);
    expect(expectOk(await on.db.findMany(ENTRIES, { jobId: id })).items).toMatchObject([
      { area: "media", outcome: "failed", failure: { reason: "invalid-entry" } },
    ]);
    expect(on.errors).toEqual([]);
  });

  it("lets a user start one export at a time, whatever the clocks of the instances that start them say", async () => {
    const db = await store();
    const blobs = createFakeBlobstore();
    const early = createExporter(config, { db, blobs, events, now: () => 1_000_000 }, info);
    const late = createExporter(config, { db, blobs, events, now: () => 9_000_000 }, info);
    const [a, b] = await Promise.all([late.start("u", { users: true }), early.start("u", { users: true })]);
    const answers = [a, b];
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.find((answer) => !answer.ok)).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", details: { reason: "export-running" } },
    });
    expect(expectOk(await db.count(JOBS, { userId: "u" }))).toBe(1);
    expectOk(await early.start("v", { users: true }));
    const running = expectOk(await db.findOne<JobRow>(JOBS, { userId: "u" }));
    expectOk(await db.updateMany<JobRow>(JOBS, { id: running?.id ?? "" }, { phase: "cancelled", exportLock: null }));
    expect(expectOk(await late.start("u", { users: true })).exportLock).toBe("u");
  });
});

const STUCK_MS = 60_000;
const MEDIA: ExportTask = { pipeline: "exportMedia", area: "media", collection: null, locale: null };
const inParts = configSchema.parse({
  exports: [
    { pipeline: "exportUsers", read: "listUsers", area: "users" },
    { pipeline: "exportMedia", read: "listMedia", area: "media" },
  ],
  stuckAfterSeconds: STUCK_MS / 1000,
  exportPartBytes: 200,
});
const EXPORTS_FAILED = "transfer/default: advancing the exports failed;";

type Fault = "answers an error" | "throws";
type Before = (operation: number) => Promise<void> | void;

async function packing() {
  const db = await store();
  const blobs = createFakeBlobstore();
  const errors: string[] = [];
  const finished: unknown[] = [];
  const logger: Logger = { ...silentLogger, error: (message) => void errors.push(message) };
  const failed: unknown[] = [];
  const raising: Events = {
    emit: async (name, data) => void (name === "transfer.finished" ? finished.push(data.jobId) : failed.push(data)),
    on: () => () => undefined,
  };
  let clock = 1_000_000;
  const add = async (n: number): Promise<JobRow> => {
    const id = (kind: string): string => `0${n}0a0a0a-0000-4000-8000-0000000000${kind}`;
    const added = await job(db, {
      userId: `u${n}`,
      phase: "packing",
      updatedAt: n,
      plan: { tasks: [USERS, MEDIA], task: 2, offset: 0, scheduledAt: null, rows: 2 },
    });
    const file = `${stagedPrefix(inParts.prefix, added.id)}export/${randomUUID()}`;
    expectOk(await blobs.put(file, new Uint8Array(500).fill(n)));
    expectOk(
      await db.createOne(ENTRIES, {
        jobId: added.id,
        n: 0,
        area: "users",
        collection: null,
        locale: null,
        sourceId: id("0a"),
        file: null,
        data: { id: id("0a"), username: "ada", roles: ["admin"], active: true },
        state: "settled",
        ...UNSCHEDULED,
        passes: [],
        updatedAt: 0,
      }),
    );
    expectOk(
      await db.createOne(ENTRIES, {
        jobId: added.id,
        n: 1,
        area: "media",
        collection: null,
        locale: null,
        sourceId: id("0b"),
        file: [file],
        data: {
          id: id("0b"),
          filename: "a.png",
          folder: "",
          contentType: "image/png",
          checksum: "0".repeat(64),
          provenance: null,
          locales: {},
        },
        state: "settled",
        ...UNSCHEDULED,
        passes: [],
        updatedAt: 0,
      }),
    );
    return added;
  };
  const leave = async (id: string, names: readonly string[]): Promise<void> => {
    for (const name of names) expectOk(await blobs.put(`${inParts.prefix}uploads/${id}/${name}`, new Uint8Array(1)));
  };
  const row = async (id: string): Promise<JobRow> => {
    const found = expectOk(await db.findOne<JobRow>(JOBS, { id }));
    if (found === null) throw new Error("the export is gone");
    return found;
  };
  const stored = async (id: string): Promise<string[]> =>
    expectOk(await blobs.list(`${inParts.prefix}uploads/${id}/`)).map((blob) => blob.key);
  const exporter = ({ before, fault }: { before?: Before; fault?: (operation: number) => Fault | null } = {}) => {
    let count = 0;
    const operation = async <T, E extends PersistenceError | BlobstoreError>(
      work: () => Promise<Result<T, E>>,
    ): Promise<Result<T, E>> => {
      const own = count++;
      await before?.(own);
      clock += STUCK_MS / 20;
      const failed = fault?.(own) ?? null;
      if (failed === "throws") throw new Error("database or disk is full");
      return failed === null ? work() : err(boundaryCast<E>(failure("TRANSIENT", "the store is busy"), "host"));
    };
    const slowDb: Persistence = {
      ...db,
      findMany: boundaryCast<Persistence["findMany"]>(
        (...args: Parameters<Persistence["findMany"]>) => operation(() => db.findMany(...args)),
        "host",
      ),
      updateMany: (...args) => operation(() => db.updateMany(...args)),
      deleteMany: (...args) => operation(() => db.deleteMany(...args)),
    };
    const slowBlobs: Blobstore = {
      ...blobs,
      put: (...args) => operation(() => blobs.put(...args)),
      get: (...args) => operation(() => blobs.get(...args)),
      list: (...args) => operation(() => blobs.list(...args)),
      remove: (...args) => operation(() => blobs.remove(...args)),
    };
    const created = createExporter(
      inParts,
      { db: slowDb, blobs: slowBlobs, events: raising, logger, now: () => clock },
      info,
    );
    const quiet = async (): Promise<void> => {
      for (let round = 0; round < 3; round++) {
        await new Promise((resolve) => setImmediate(resolve));
        await created.idle();
      }
    };
    const nudged = async (): Promise<void> => {
      created.nudge();
      await quiet();
    };
    return { ...created, quiet, nudged };
  };
  return {
    db,
    blobs,
    errors,
    finished,
    failed,
    add,
    leave,
    row,
    stored,
    exporter,
    wait: (ms: number) => (clock += ms),
  };
}

async function heldOperations(leftBefore: string[] = []): Promise<number[]> {
  const on = await packing();
  const { id } = await on.add(1);
  await on.leave(id, leftBefore);
  const held: number[] = [];
  const holds = new Set<number>();
  const exporter = on.exporter({
    before: async (operation) => {
      const { phase, busyAt } = await on.row(id);
      if (phase !== "packing" || busyAt === 0) return;
      held.push(operation);
      holds.add(busyAt);
    },
  });
  await exporter.nudged();
  expect(await on.row(id)).toMatchObject({ phase: "finished", busyAt: 0 });
  expect(holds.size).toBeGreaterThan(1);
  return held;
}

const complete = async (on: Awaited<ReturnType<typeof packing>>, id: string): Promise<void> => {
  const { phase, parts, busyAt } = await on.row(id);
  expect({ phase, busyAt }).toEqual({ phase: "finished", busyAt: 0 });
  expect((await on.stored(id)).sort()).toEqual(parts.map((part) => part.key).sort());
  expect(on.finished.filter((finished) => finished === id)).toHaveLength(1);
};

describe("a store that fails while an export is packed", () => {
  it.each(["answers an error", "throws"] as const)(
    "is asked again by the next transfer.advance, whichever call it was (it %s)",
    async (fault) => {
      const held = await heldOperations();
      for (const failing of [(held[0] ?? 0) - 1, ...held]) {
        const on = await packing();
        const { id } = await on.add(1);
        const exporter = on.exporter({ fault: (operation) => (operation === failing ? fault : null) });
        await exporter.nudged();
        expect(on.errors, `at operation ${failing}`).toEqual([
          `${EXPORTS_FAILED} the next transfer.advance tries again`,
        ]);
        expect(await on.row(id), `at operation ${failing}`).toMatchObject({ phase: "packing", busyAt: 0 });
        expectOk(await exporter.advance());
        await complete(on, id);
      }
    },
  );

  it.each(["answers an error", "throws"] as const)(
    "is asked again after stuckAfterSeconds, as the log says, when it refuses the release of the export as well (it %s)",
    async (fault) => {
      for (const failing of await heldOperations()) {
        const on = await packing();
        const { id } = await on.add(1);
        let full = true;
        const exporter = on.exporter({ fault: (operation) => (full && operation >= failing ? fault : null) });
        await exporter.nudged();
        expect(on.errors, `at operation ${failing}`).toEqual([
          `${EXPORTS_FAILED} transfer.advance tries again after stuckAfterSeconds`,
        ]);
        full = false;
        const left = await on.row(id);
        expectOk(await exporter.advance());
        expect(await on.row(id)).toEqual(left);
        on.wait(STUCK_MS + 1);
        expectOk(await exporter.advance());
        await complete(on, id);
      }
    },
  );

  it("does not release the export for another process that holds it by then", async () => {
    for (const failing of await heldOperations()) {
      const on = await packing();
      const { id } = await on.add(1);
      const taken = 5_000_000;
      const exporter = on.exporter({
        before: async (operation) => {
          if (operation === failing) expectOk(await on.db.updateMany<JobRow>(JOBS, { id }, { busyAt: taken }));
        },
        fault: (operation) => (operation === failing ? "answers an error" : null),
      });
      await exporter.nudged();
      expect(await on.row(id), `at operation ${failing}`).toMatchObject({ phase: "packing", busyAt: taken });
    }
  });

  it("holds the parts of one attempt at most, however often packing fails", async () => {
    const held = await heldOperations();
    const last = (held.at(-1) ?? 0) - (held[0] ?? 0);
    const on = await packing();
    const { id } = await on.add(1);
    let attempts = 0;
    for (; attempts < 4; attempts++) {
      const exporter = on.exporter({ fault: (operation) => (operation === last ? "answers an error" : null) });
      await exporter.nudged();
      const prefixes = new Set((await on.stored(id)).map((key) => key.slice(0, key.lastIndexOf("/"))));
      expect(prefixes.size, `after attempt ${attempts + 1}`).toBe(1);
    }
    expect(on.errors).toHaveLength(attempts);
    expectOk(await on.exporter().advance());
    await complete(on, id);
  });

  it("holds up no other export, and leaves a line for each that failed", async () => {
    const on = await packing();
    const [first, second, third] = [await on.add(1), await on.add(2), await on.add(3)];
    for (const { id } of [first, third])
      expectOk(await on.db.updateMany(ENTRIES, { jobId: id, area: "media" }, { file: ["../outside"] }));
    const whole: Blobstore = { ...on.blobs };
    on.blobs.get = (key) =>
      key === "../outside" ? Promise.reject(new Error("database or disk is full")) : whole.get(key);
    await on.exporter().nudged();
    await complete(on, second.id);
    expect(on.errors).toEqual(
      Array.from({ length: 2 }, () => `${EXPORTS_FAILED} the next transfer.advance tries again`),
    );
  });

  it("is asked once until transfer.advance runs, however often the end of another run moves the exports on", async () => {
    const on = await packing();
    await on.add(1);
    let packs = 0;
    const whole: Blobstore = { ...on.blobs };
    on.blobs.put = (key, data) => {
      if (!key.startsWith(`${inParts.prefix}uploads/`)) return whole.put(key, data);
      packs++;
      return Promise.reject(new Error("database or disk is full"));
    };
    const exporter = on.exporter();
    for (let round = 0; round < 5; round++) await exporter.nudged();
    expect(packs).toBe(1);
    expect(on.errors).toEqual([`${EXPORTS_FAILED} the next transfer.advance tries again`]);
    await expect(exporter.advance()).rejects.toThrow("database or disk is full");
    expect(packs).toBe(2);
  });

  it.each(["answers an error", "throws"] as const)(
    "is asked again at once when an advance was asked for while it failed (it %s)",
    async (fault) => {
      const failing = (await heldOperations())[1] ?? Number.NaN;
      const on = await packing();
      const { id } = await on.add(1);
      const asked: { answer?: Promise<unknown> } = {};
      const exporter: ReturnType<typeof on.exporter> = on.exporter({
        before: (operation) => {
          if (operation === failing) asked.answer = exporter.advance().catch(() => undefined);
        },
        fault: (operation) => (operation === failing ? fault : null),
      });
      await exporter.nudged();
      await asked.answer;
      expect(on.errors).toHaveLength(1);
      await complete(on, id);
    },
  );
});

it("leaves the parts of the process that took an export over alone, whichever call the first one stalled in", async () => {
  const leftBefore = ["earlier/0", "earlier/1"];
  const stalling = await heldOperations(leftBefore);
  expect(stalling.length).toBeGreaterThan(8);
  for (const at of stalling) {
    const on = await packing();
    const { id } = await on.add(1);
    await on.leave(id, leftBefore);
    const other = on.exporter();
    let tookOver = false;
    const stalled = on.exporter({
      before: async (operation) => {
        if (operation !== at) return;
        on.wait(STUCK_MS + 1);
        expectOk(await other.advance());
        tookOver = (await on.row(id)).phase === "finished";
      },
    });
    await stalled.nudged();
    expect(tookOver, `at operation ${at}`).toBe(true);
    const parts = (await on.row(id)).parts.map((part) => part.key);
    expect(parts.length).toBeGreaterThan(1);
    expect((await on.stored(id)).sort(), `at operation ${at}`).toEqual(parts.sort());
    await complete(on, id);
  }
});

it.each(["answers an error", "throws"] as const)(
  "ends every export whose time is over when removing what they left behind fails, and removes it with a later sweep (the store %s)",
  async (fault) => {
    const on = await packing();
    const exports = [await on.add(1), await on.add(2)];
    for (const { id } of exports) await on.leave(id, ["earlier/0"]);
    const lines: Array<{ message: string; jobId: unknown; error: unknown }> = [];
    const logger: Logger = {
      ...silentLogger,
      error: (message, data) => void lines.push({ message, jobId: data?.jobId, error: data?.error }),
    };
    const transfer = await createTransferDefault(inParts, {
      db: on.db,
      blobs: on.blobs,
      events,
      logger,
      now: () => on.wait(0),
    });
    const whole: Blobstore = { ...on.blobs };
    on.blobs.remove = () =>
      fault === "throws"
        ? Promise.reject(new Error("the disk is gone"))
        : Promise.resolve(err(boundaryCast<BlobstoreError>(failure("TRANSIENT", "the disk is gone"), "host")));
    on.wait(10 ** 12);
    expect(expectOk(await transfer.sweep())).toEqual({ removed: 0 });
    for (const { id } of exports)
      expect(await on.row(id)).toMatchObject({
        phase: "failed",
        busyAt: 0,
        exportLock: null,
        failure: { reason: "expired" },
      });
    expect(lines).toEqual(
      exports.map(({ id }) => ({
        message:
          "transfer/default: the export failed, and removing what it left behind failed; transfer.sweep removes it after exportTtlSeconds",
        jobId: id,
        error: expect.stringContaining("the disk is gone") as unknown,
      })),
    );
    Object.assign(on.blobs, whole);
    on.wait(inParts.exportTtlSeconds * 1000 + 1);
    expect(expectOk(await transfer.sweep())).toEqual({ removed: 2 });
    expect(expectOk(await on.blobs.list(inParts.prefix))).toEqual([]);
    expect(expectOk(await on.db.count(ENTRIES, {}))).toBe(0);
  },
);

const ENDS = [
  { phase: "finished", refuse: async () => undefined },
  {
    phase: "failed",
    refuse: async (on: Awaited<ReturnType<typeof packing>>, id: string) =>
      expectOk(await on.db.updateMany(ENTRIES, { jobId: id, area: "media" }, { data: { id: "no uuid" } })),
  },
] as const;

describe.each(ENDS)("an export that $phase", ({ phase, refuse }) => {
  const ending = async (faultOf: (operation: number) => Fault | null) => {
    const on = await packing();
    const { id } = await on.add(1);
    await refuse(on, id);
    const cleaning: number[] = [];
    const exporter = on.exporter({
      before: async (operation) => {
        if ((await on.row(id)).phase === phase) cleaning.push(operation);
      },
      fault: faultOf,
    });
    await exporter.nudged();
    return { on, id, exporter, cleaning };
  };

  it.each(["answers an error", "throws"] as const)(
    "is reported once when removing what it left behind fails, and transfer.sweep removes it (the store %s)",
    async (fault) => {
      const { cleaning } = await ending(() => null);
      expect(cleaning.length).toBeGreaterThan(2);
      for (const failing of cleaning) {
        const { on, id, exporter } = await ending((operation) => (operation === failing ? fault : null));
        expect([on.finished.length, on.failed.length], `at operation ${failing}`).toEqual(
          phase === "finished" ? [1, 0] : [0, 1],
        );
        expect(on.errors, `at operation ${failing}`).toEqual([
          `transfer/default: the export ${phase}, and removing what it left behind failed; transfer.sweep removes it after exportTtlSeconds`,
        ]);
        expectOk(await exporter.advance());
        expect(on.finished.length + on.failed.length).toBe(1);
        expect(await on.row(id)).toMatchObject({ phase, busyAt: 0 });
        on.wait(inParts.exportTtlSeconds * 1000 + STUCK_MS);
        const transfer = await createTransferDefault(inParts, {
          db: on.db,
          blobs: on.blobs,
          events,
          now: () => on.wait(0),
        });
        expect(expectOk(await transfer.sweep())).toEqual({ removed: 1 });
        expect(expectOk(await on.blobs.list(inParts.prefix)), `at operation ${failing}`).toEqual([]);
        expect(expectOk(await on.db.count(ENTRIES, { jobId: id }))).toBe(0);
      }
    },
  );
});

it("fails an export whose read was refused, and does not promise another try when removing what it read fails", async () => {
  const on = await packing();
  const { id } = await on.add(1);
  expectOk(await on.db.updateMany<JobRow>(JOBS, { id }, { phase: "exporting", runId: "run-1", claimedAt: 0 }));
  const exporter = on.exporter({ fault: (operation) => (operation === 1 ? "answers an error" : null) });
  exporter.runEnded({
    runId: "run-1",
    pipeline: "exportMedia",
    trigger: { kind: "event", name: "transfer.exportMedia.scheduled" },
    at: 0,
    ms: 1,
    status: 403,
    outcome: "fail",
    code: "FORBIDDEN",
  });
  await exporter.quiet();
  expect(await on.row(id)).toMatchObject({ phase: "failed", failure: { reason: "forbidden" } });
  expect(on.errors).toEqual([
    "transfer/default: the export failed, and removing what it left behind failed; transfer.sweep removes it after exportTtlSeconds",
  ]);
  expect(on.failed).toHaveLength(1);
});

describe("the event of a chunk that runs again", () => {
  const ADA = { id: "0a0a0a0a-0000-4000-8000-00000000000a", username: "ada", roles: ["admin"], active: true };
  const inChunks = { ...info, chunkOf: () => 1 };
  const event = (jobId: string, patch: { nonce?: string; generation?: number } = {}) =>
    [
      "exportUsers",
      { kind: "event", name: "transfer.exportUsers.scheduled" },
      { jobId, nonce: "n", generation: 1, ...patch },
    ] as const;
  const raised = { generation: 1, plan: { tasks: [USERS], task: 0, offset: 0, scheduledAt: 0, rows: 0 } };
  const rowOf = async (db: Persistence, id: string): Promise<JobRow | null> =>
    expectOk(await db.findOne<JobRow>(JOBS, { id }));

  it.each([
    ["the next one belongs to another pipeline", [USERS, MEDIA], 1],
    ["the next one belongs to the same pipeline", [USERS], 2],
    ["there is no next one", [USERS], 1],
  ])("is left out once the chunk is read and %s", async (_next, tasks, total) => {
    const db = await store();
    const { id } = await job(db, { ...raised, plan: { ...raised.plan, tasks } });
    const exporter = createExporter(inParts, { db, blobs: createFakeBlobstore(), events, now: Date.now }, inChunks);
    expect(expectOk(await exporter.load(...event(id), "run-1"))).toMatchObject({ query: { offset: "0" } });
    expectOk(await exporter.append("run-1", { items: [ADA], total }));
    const read = await rowOf(db, id);
    expect(read?.plan).toMatchObject(total === 2 ? { task: 0, offset: 1 } : { task: 1, offset: 0 });
    expect(expectOk(await exporter.load(...event(id), "run-again"))).toEqual({ skipped: "superseded" });
    expectErr(await exporter.load(...event(id, { nonce: "invented" }), "run-again"), "FORBIDDEN");
    expect(await rowOf(db, id)).toEqual(read);
  });

  it("does not take the next chunk for its own when both deliveries read the job before one of them read the chunk", async () => {
    const db = await store();
    const { id } = await job(db, raised);
    const first = createExporter(inParts, { db, blobs: createFakeBlobstore(), events, now: Date.now }, inChunks);
    let read: JobRow | null = null;
    const slow: Persistence = {
      ...db,
      async updateMany(...args) {
        expectOk(await first.load(...event(id), "run-1"));
        expectOk(await first.append("run-1", { items: [ADA], total: 2 }));
        read = await rowOf(db, id);
        return db.updateMany(...args);
      },
    };
    const second = createExporter(inParts, { db: slow, blobs: createFakeBlobstore(), events, now: Date.now }, inChunks);
    expect(expectOk(await second.load(...event(id), "run-2"))).toEqual({ skipped: "claimed by another run" });
    expect(await rowOf(db, id)).toEqual(read);
  });

  it("is refused while a chunk of another pipeline is raised", async () => {
    const db = await store();
    const { id } = await job(db, { ...raised, plan: { ...raised.plan, tasks: [USERS, MEDIA], task: 1 } });
    const exporter = createExporter(inParts, { db, blobs: createFakeBlobstore(), events, now: Date.now }, info);
    expectErr(await exporter.load(...event(id), "run-1"), "FORBIDDEN");
  });

  it("is refused for a job that is no export, and left out for one that is gone", async () => {
    const db = await store();
    const { id } = await job(db, { ...raised, kind: "import", phase: "checking" });
    const exporter = createExporter(inParts, { db, blobs: createFakeBlobstore(), events, now: Date.now }, info);
    expectErr(await exporter.load(...event(id), "run-1"), "FORBIDDEN");
    expect(expectOk(await exporter.load(...event(randomUUID()), "run-1"))).toEqual({ skipped: "gone" });
  });

  it("is not raised again by an advance that read the export before its chunk was read and packed another one in the meantime", async () => {
    const on = await packing();
    await on.add(1);
    const { id } = await job(on.db, { ...raised, updatedAt: 2, plan: { ...raised.plan, scheduledAt: on.wait(0) } });
    const reader = createExporter(inParts, { db: on.db, blobs: on.blobs, events, now: () => on.wait(0) }, inChunks);
    let read: JobRow | null = null;
    const advancing = on.exporter({
      before: async (operation) => {
        if (operation !== 1) return;
        expectOk(await reader.load(...event(id), "run-1"));
        expectOk(await reader.append("run-1", { items: [ADA], total: 2 }));
        read = await rowOf(on.db, id);
        on.wait(STUCK_MS + 1);
      },
    });
    expectOk(await advancing.advance());
    expect(on.finished).toHaveLength(1);
    expect(read).toMatchObject({ plan: { offset: 1, rows: 1 } });
    expect(await rowOf(on.db, id)).toEqual(read);
  });
});

it("packs the users of a chunk that was read again after the store was busy in the middle of it, as they were read last", async () => {
  const db = await store();
  const [ada, bo] = [
    { id: "0a0a0a0a-0000-4000-8000-00000000000a", username: "ada", roles: ["admin"], active: true },
    { id: "0b0b0b0b-0000-4000-8000-00000000000b", username: "bo", roles: [], active: true },
  ];
  const { id } = await job(db, {
    generation: 1,
    plan: { tasks: [USERS], task: 0, offset: 0, scheduledAt: Date.now(), rows: 0 },
  });
  const trigger = { kind: "event", name: "transfer.exportUsers.scheduled" } as const;
  let creates = 0;
  const busy: Persistence = {
    ...db,
    createOne: async (collection, data) =>
      ++creates === 2 ? err(failure("TRANSIENT", "the store is busy")) : db.createOne(collection, data),
  };
  const exporter = createExporter(config, { db: busy, blobs: createFakeBlobstore(), events, now: Date.now }, info);
  expectOk(await exporter.load("exportUsers", trigger, { jobId: id, nonce: "n", generation: 1 }, "run-1"));
  expectErr(await exporter.append("run-1", [ada, bo]), "TRANSIENT");
  exporter.runEnded({
    runId: "run-1",
    pipeline: "exportUsers",
    trigger,
    at: 0,
    ms: 1,
    status: 503,
    outcome: "fail",
    code: "TRANSIENT",
    retryable: true,
  });
  await expect.poll(async () => expectOk(await db.findOne<JobRow>(JOBS, { id }))?.generation).toBe(2);
  await exporter.idle();
  expectOk(await exporter.load("exportUsers", trigger, { jobId: id, nonce: "n", generation: 2 }, "run-2"));
  expectOk(await exporter.append("run-2", [{ ...ada, active: false }, bo]));
  expectOk(await exporter.advance());
  expect(expectOk(await db.findOne<JobRow>(JOBS, { id }))).toMatchObject({
    phase: "finished",
    failure: null,
    counts: { users: 2 },
  });
  const members = unzipSync(expectOk(await exporter.download(id, "u", 0)).data);
  expect(
    strFromU8(members["users.jsonl"] ?? new Uint8Array())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown),
  ).toEqual([{ ...ada, active: false }, bo]);
});
