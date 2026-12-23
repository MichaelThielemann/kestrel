import { randomUUID } from "node:crypto";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { configSchema } from "./config.ts";
import { createExporter } from "./exports.ts";
import { ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, UNCHECKED, UNSCHEDULED, type ExportTask, type JobRow } from "./store.ts";

const config = configSchema.parse({ exports: [{ pipeline: "exportUsers", read: "listUsers", area: "users" }], stuckAfterSeconds: 60 });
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
  return expectOk(await db.createOne<JobRow>(JOBS, { id: randomUUID(), userId: "u", phase: "exporting", size: 0, sha256: "", received: 0, parts: [], createdAt: 0, updatedAt: 0, expiresAt: 10 ** 12, failure: null, manifest: null, counts: null, ...UNCHECKED, kind: "export", nonce: "n", plan: { tasks: [USERS], task: 0, offset: 0, scheduledAt: null, rows: 0 }, ...patch }));
}

describe("transfer/default export races", () => {
  it("keeps the archive of the packer that holds the export and removes only its own parts when it loses the hold", async () => {
    const db = await store();
    const blobs = createFakeBlobstore();
    let clock = 1_000_000;
    const now = () => clock;
    const exported = await job(db, { phase: "packing", plan: { tasks: [USERS], task: 1, offset: 0, scheduledAt: null, rows: 1 } });
    expectOk(await db.createOne(ENTRIES, { jobId: exported.id, n: 0, area: "users", collection: null, locale: null, sourceId: "0a0a0a0a-0000-4000-8000-00000000000a", file: null, data: { id: "0a0a0a0a-0000-4000-8000-00000000000a", username: "ada", roles: ["admin"], active: true }, state: "settled", ...UNSCHEDULED, passes: [], updatedAt: 0 }));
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
        if (collection === ENTRIES) expectOk(await base.updateMany<JobRow>(JOBS, { id: exported.id }, { phase: "cancelled", runId: null }));
        return created;
      },
    };
    const exporter = createExporter(config, { db, blobs, events, now: Date.now }, info);
    const appended = await exporter.append("run-1", [{ id: "0b0b0b0b-0000-4000-8000-00000000000b", username: "bo", roles: [], active: true }]);
    expect(appended).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(expectOk(await base.count(ENTRIES, { jobId: exported.id }))).toBe(0);
  });

  it("lets a user start one export at a time, whatever the clocks of the instances that start them say", async () => {
    const db = await store();
    const blobs = createFakeBlobstore();
    const early = createExporter(config, { db, blobs, events, now: () => 1_000_000 }, info);
    const late = createExporter(config, { db, blobs, events, now: () => 9_000_000 }, info);
    const [a, b] = await Promise.all([late.start("u", { users: true }), early.start("u", { users: true })]);
    const answers = [a, b];
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.find((answer) => !answer.ok)).toMatchObject({ ok: false, error: { code: "CONFLICT", details: { reason: "export-running" } } });
    expect(expectOk(await db.count(JOBS, { userId: "u" }))).toBe(1);
    expectOk(await early.start("v", { users: true }));
    const running = expectOk(await db.findOne<JobRow>(JOBS, { userId: "u" }));
    expectOk(await db.updateMany<JobRow>(JOBS, { id: running?.id ?? "" }, { phase: "cancelled", exportLock: null }));
    expect(expectOk(await late.start("u", { users: true })).exportLock).toBe("u");
  });
});
