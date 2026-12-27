import { createHash, randomUUID } from "node:crypto";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { RunEndEvent } from "@michaelthielemann/kestrel";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, type Result } from "@michaelthielemann/kestrel/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createArchiveWriter } from "./archive.ts";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";
import { ENTRIES, JOBS, UNCHECKED, UNSCHEDULED, type EntryRow, type JobRow } from "./store.ts";

const ANNA = "user-anna";
const DAY_MS = 86_400_000;
const START = Date.parse("2026-12-01T10:00:00.000Z");
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const USERS = [{ pipeline: "exportUsers", read: "listUsers", area: "users" }];
const ROUTES = [{ pipeline: "importUser", save: "createUser", kind: "user" }];

interface Line {
  message: string;
  data: Record<string, unknown>;
}

async function harness(
  config: Record<string, unknown> = {},
  emit: () => Promise<void> = async () => undefined,
  wrap: (db: Persistence) => Persistence = (db) => db,
) {
  const db = createFakePersistence();
  const blobs = createFakeBlobstore();
  const lines: Line[] = [];
  const write = (message: string, data?: Record<string, unknown>): void =>
    void lines.push({ message, data: data ?? {} });
  const logger: Logger = { info: () => undefined, step: () => undefined, warn: write, error: write };
  let clock = START;
  const transfer = await createTransferDefault(
    configSchema.parse({ exports: USERS, routes: ROUTES, stuckAfterSeconds: 60, ...config }),
    { db: wrap(db), blobs, events: { emit, on: () => () => undefined }, logger, now: () => clock },
  );
  const jobRow = async (patch: Partial<JobRow>): Promise<JobRow> =>
    expectOk(
      await db.createOne<JobRow>(JOBS, {
        id: randomUUID(),
        userId: ANNA,
        phase: "exporting",
        size: 0,
        sha256: "",
        received: 0,
        parts: [],
        createdAt: START,
        updatedAt: START,
        expiresAt: START + 30 * DAY_MS,
        failure: null,
        manifest: null,
        counts: null,
        ...UNCHECKED,
        nonce: "n",
        ...patch,
      }),
    );
  const entryRow = async (patch: Partial<EntryRow> & Pick<EntryRow, "jobId">): Promise<EntryRow> =>
    expectOk(
      await db.createOne<EntryRow>(ENTRIES, {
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
    );
  const upload = async (file: Uint8Array): Promise<string> => {
    const job = expectOk(await transfer.createUpload(ANNA, file.length, sha(file)));
    expectOk(await transfer.appendPart(job.id, ANNA, 0, file));
    return job.id;
  };
  const jobOf = async (id: string): Promise<JobRow | null> => expectOk(await db.findOne<JobRow>(JOBS, { id }));
  const entryOf = async (jobId: string): Promise<EntryRow | null> =>
    expectOk(await db.findOne<EntryRow>(ENTRIES, { jobId }));
  return {
    db,
    blobs,
    transfer,
    lines,
    jobRow,
    entryRow,
    upload,
    jobOf,
    entryOf,
    advance: (ms: number) => (clock += ms),
  };
}

const manifest = (users: number): Record<string, unknown> => ({
  format: "kestrel-transfer",
  formatVersion: 1,
  kestrelVersion: "6.1.0",
  createdAt: "2026-12-01T10:00:00.000Z",
  areas: { users: { count: users } },
});
const usersFile = (users: readonly unknown[]): Uint8Array =>
  encode(JSON.stringify({ manifest: manifest(users.length), users }));
const plan = (patch: Partial<NonNullable<JobRow["plan"]>> = {}): JobRow["plan"] => ({
  tasks: [{ pipeline: "exportUsers", area: "users", collection: null, locale: null }],
  task: 0,
  offset: 0,
  scheduledAt: null,
  rows: 0,
  ...patch,
});
const told = (
  result: Result<unknown, KestrelError>,
  code: KestrelError["code"],
): { message: string; details: Record<string, unknown> | undefined; hint: string | undefined } => {
  const { message, details, hint } = expectErr(result, code);
  return { message, details, hint };
};
const ended = (runId: string, patch: Partial<RunEndEvent> = {}): RunEndEvent => ({
  runId,
  requestId: "req-1",
  pipeline: "exportUsers",
  trigger: { kind: "event", name: "transfer.exportUsers.scheduled" },
  at: 1,
  ms: 1,
  status: 503,
  outcome: "fail",
  code: "TRANSIENT",
  retryable: true,
  ...patch,
});

describe("a request the phase of the job does not allow", () => {
  it("says of an upload that cannot be staged what holds it up", async () => {
    const { transfer, jobRow, upload } = await harness();
    const open = expectOk(await transfer.createUpload(ANNA, 10, sha(encode("x"))));
    expectOk(await transfer.appendPart(open.id, ANNA, 0, encode("1234")));
    expect(told(await transfer.stage(open.id, ANNA), "CONFLICT")).toEqual({
      message: "transfer/default: the upload is not complete, 4 of 10 bytes have arrived",
      details: { reason: "phase", phase: "uploading" },
    });
    const staged = await upload(usersFile([]));
    expectOk(await transfer.stage(staged, ANNA));
    expect(told(await transfer.stage(staged, ANNA), "CONFLICT")).toEqual({
      message: "transfer/default: the job is in phase staged, and only a complete upload can be staged",
      details: { reason: "phase", phase: "staged" },
    });
    const refused = await jobRow({
      kind: "import",
      phase: "failed",
      failure: { reason: "checksum", message: "the upload does not match the SHA-256 it was opened with" },
    });
    expect(told(await transfer.stage(refused.id, ANNA), "CONFLICT")).toEqual({
      message: "transfer/default: the file was refused (checksum), and its parts are removed",
      details: { reason: "phase", phase: "failed" },
    });
    const failedExport = await jobRow({
      kind: "export",
      phase: "failed",
      failure: { reason: "read", message: "reading users.jsonl failed" },
    });
    expect(told(await transfer.stage(failedExport.id, ANNA), "CONFLICT")).toEqual({
      message: "transfer/default: the job is in phase failed, and only a complete upload can be staged",
      details: { reason: "phase", phase: "failed" },
    });
  });

  it("names the phase of a job that takes no part and of one that cannot be cancelled", async () => {
    const { transfer, jobRow } = await harness();
    const job = await jobRow({ kind: "import", phase: "finished" });
    expect(told(await transfer.appendPart(job.id, ANNA, 0, encode("a")), "CONFLICT")).toEqual({
      message: "transfer/default: the job is in phase finished and takes no more parts",
      details: { reason: "phase", phase: "finished" },
    });
    expect(told(await transfer.cancel(job.id), "CONFLICT")).toEqual({
      message: "transfer/default: a job in phase finished cannot be cancelled",
      details: { reason: "phase", phase: "finished" },
    });
  });

  it("names the phase the job went to in the meantime", async () => {
    const moves: Partial<Record<string, JobRow["phase"]>> = {};
    const { transfer, jobRow, db } = await harness({}, undefined, (inner) => ({
      ...inner,
      async updateMany(collection, filter, patch) {
        const to = typeof filter.id === "string" ? moves[filter.id] : undefined;
        if (collection === JOBS && to !== undefined)
          expectOk(await inner.updateMany<JobRow>(JOBS, { id: filter.id }, { phase: to }));
        return inner.updateMany(collection, filter, patch);
      },
    }));
    const raced = async (from: JobRow["phase"], to: JobRow["phase"]): Promise<string> => {
      const job = await jobRow({ kind: "import", phase: from });
      moves[job.id] = to;
      return job.id;
    };
    const moved = (phase: string) => ({
      message: `transfer/default: the job changed in the meantime and is now in phase ${phase}, so this request changed nothing`,
      details: { reason: "phase", phase },
    });
    expect(told(await transfer.confirm(await raced("checked", "checking"), ANNA, "skip", false), "CONFLICT")).toEqual(
      moved("checking"),
    );
    expect(told(await transfer.cancel(await raced("importing", "finished")), "CONFLICT")).toEqual(moved("finished"));
    expect(told(await transfer.stage(await raced("uploaded", "staging"), ANNA), "CONFLICT")).toEqual(moved("staging"));
    const checked = await raced("checked", "importing");
    expect(told(await transfer.check(checked, ANNA, "import"), "CONFLICT")).toEqual({
      message:
        "transfer/default: the job changed in the meantime and is now in phase importing, so this request started no check",
      details: { reason: "phase", phase: "importing" },
    });
    expect(expectOk(await db.count(JOBS, {}))).toBe(4);
  });
});

describe("two causes that are not a file over a limit", () => {
  it("names too many open uploads", async () => {
    const { transfer, advance } = await harness({ maxOpenUploads: 2, uploadTtlSeconds: 60 });
    const first = expectOk(await transfer.createUpload(ANNA, 10, sha(encode("a"))));
    expectOk(await transfer.appendPart(first.id, ANNA, 0, encode("1234")));
    advance(1000);
    const second = expectOk(await transfer.createUpload(ANNA, 20, sha(encode("b"))));
    expect(told(await transfer.createUpload(ANNA, 10, sha(encode("x"))), "CONFLICT")).toEqual({
      message:
        "transfer/default: this account has 2 open uploads, and the site allows 2 at once, so no other was opened",
      details: {
        reason: "too-many-uploads",
        limit: "maxOpenUploads",
        uploads: [
          { id: first.id, size: 10, received: 4, createdAt: START, expiresAt: START + 60_000 },
          { id: second.id, size: 20, received: 0, createdAt: START + 1000, expiresAt: START + 61_000 },
        ],
      },
      hint: "finish an open upload by opening it again with the same size and SHA-256, cancel one, wait until transfer.sweep removes them after uploadTtlSeconds, or raise maxOpenUploads",
    });
  });

  it("names an export that is still running", async () => {
    const { transfer } = await harness();
    expectOk(await transfer.exporter.start(ANNA, { users: true }));
    expect(told(await transfer.exporter.start(ANNA, { users: true }), "CONFLICT")).toEqual({
      message: "transfer/default: an export of this account is still running, so no other was started",
      details: { reason: "export-running" },
      hint: "wait for the running export or cancel it",
    });
    await transfer.exporter.idle();
  });
});

describe("a cancelled upload whose parts cannot be removed", () => {
  it("is cancelled all the same, and the log says that the sweep removes them", async () => {
    const { transfer, blobs, upload, jobOf, lines } = await harness();
    const jobId = await upload(usersFile([]));
    const remove = blobs.remove.bind(blobs);
    Object.assign(blobs, { remove: async () => err(failure("TRANSIENT", "the store does not answer")) });
    expectOk(await transfer.cancel(jobId));
    expect((await jobOf(jobId))?.phase).toBe("cancelled");
    expect(lines).toEqual([
      {
        message:
          "transfer/default: the upload was cancelled, and removing its parts failed; the next transfer.sweep removes them",
        data: { jobId, code: "TRANSIENT", error: "the store does not answer" },
      },
    ]);
    Object.assign(blobs, { remove });
  });
});

describe("a file the blobstore has lost", () => {
  it("names the part of an upload and what it keeps from happening", async () => {
    const { transfer, blobs, upload, jobOf } = await harness();
    const file = usersFile([]);
    const jobId = await upload(file);
    const key = (await jobOf(jobId))?.parts[0]?.key ?? "";
    expectOk(await blobs.put(key, file.subarray(0, 5)));
    expect(told(await transfer.stage(jobId, ANNA), "TRANSIENT")).toEqual({
      message: `transfer/default: part 0 of the upload has 5 instead of ${file.length} bytes in the blobstore, so the file cannot be read`,
      details: { reason: "part-missing" },
      hint: "upload the file again",
    });
    expectOk(await blobs.remove(key));
    expect(told(await transfer.stage(jobId, ANNA), "TRANSIENT")).toEqual({
      message: "transfer/default: part 0 of the upload is missing from the blobstore, so the file cannot be read",
      details: { reason: "part-missing" },
      hint: "upload the file again",
    });

    const open = expectOk(await transfer.createUpload(ANNA, 8, sha(encode("12345678"))));
    expectOk(await transfer.appendPart(open.id, ANNA, 0, encode("1234")));
    expectOk(await blobs.remove((await jobOf(open.id))?.parts[0]?.key ?? ""));
    expect(told(await transfer.appendPart(open.id, ANNA, 1, encode("5678")), "TRANSIENT")).toEqual({
      message:
        "transfer/default: part 0 of the upload is missing from the blobstore, so the file cannot be compared with its SHA-256",
      details: { reason: "part-missing" },
      hint: "upload the file again",
    });
  });

  it("names the part of a finished export", async () => {
    const { transfer, jobRow, blobs } = await harness();
    const job = await jobRow({
      kind: "export",
      phase: "finished",
      plan: plan({ task: 1 }),
      parts: [
        { key: "transfer/uploads/x/0", size: 4 },
        { key: "transfer/uploads/x/1", size: 4 },
      ],
    });
    expect(told(await transfer.exporter.download(job.id, ANNA, 1), "TRANSIENT")).toEqual({
      message:
        "transfer/default: part 1 of the export is missing from the blobstore, so the file cannot be downloaded whole",
      details: { reason: "part-missing" },
      hint: "start the export again",
    });
    expectOk(await blobs.put("transfer/uploads/x/0", encode("ab")));
    expect(told(await transfer.exporter.download(job.id, ANNA, 0), "TRANSIENT").message).toBe(
      "transfer/default: part 0 of the export has 2 instead of 4 bytes in the blobstore, so the file cannot be downloaded whole",
    );
  });

  it("names the media item whose staged file is gone", async () => {
    const { transfer, jobRow, entryRow } = await harness({
      routes: [{ pipeline: "importMedia", save: "uploadMedia", kind: "upload" }],
    });
    const job = await jobRow({ kind: "import", phase: "importing", mode: "migration" });
    const row = await entryRow({
      jobId: job.id,
      area: "media",
      file: ["transfer/jobs/x/files/0/0"],
      state: "scheduled",
      pass: "import",
      route: "importMedia",
      generation: 1,
    });
    const loaded = await transfer.scheduler.load(
      "importMedia",
      { kind: "event", name: "transfer.importMedia.scheduled" },
      { jobId: job.id, nonce: "n", entry: 0, pass: "import", generation: 1 },
      "run-1",
    );
    expect(told(loaded, "TRANSIENT")).toEqual({
      message: `transfer/default: the staged file of media item ${row.sourceId} is missing from the blobstore, so the item cannot be imported`,
      details: { reason: "file-missing" },
      hint: "upload and stage the file again",
    });
  });
});

describe("a refusal whose fix is a setting", () => {
  it("names the setting in the hint, not in the message", async () => {
    const { transfer, upload } = await harness({ maxUncompressedBytes: 800, maxEntryBytes: 800 });
    const users = encode(
      Array.from(
        { length: 10 },
        (_, n) => `${JSON.stringify({ id: randomUUID(), username: `user-${n}`, roles: ["editor"], active: true })}\n`,
      ).join(""),
    );
    const members = { "users.jsonl": { sha256: sha(users), bytes: users.length } };
    const refused = told(
      await transfer.stage(
        await upload(
          zipSync({ "manifest.json": encode(JSON.stringify({ ...manifest(10), members })), "users.jsonl": users }),
        ),
        ANNA,
      ),
      "VALIDATION",
    );
    expect(refused).toMatchObject({
      message: "transfer/default: the archive unpacks to more than 800 bytes",
      details: { reason: "limit", limit: "maxUncompressedBytes" },
      hint: "raise maxUncompressedBytes, or export less at once",
    });
  });

  it("says that omitHiddenBlocks has nothing to leave out", async () => {
    const { transfer, upload } = await harness();
    const hint = "name the json fields that hold blocks as blockFields on the export route of the collection";
    const jobId = await upload(usersFile([]));
    expectOk(await transfer.stage(jobId, ANNA));
    expect(told(await transfer.check(jobId, ANNA, "import", true), "VALIDATION")).toEqual({
      message: "transfer/default: omitHiddenBlocks has nothing to leave out, because the file holds no collection",
      details: { reason: "omit-hidden-blocks" },
    });
    expect(told(await transfer.exporter.start(ANNA, { users: true, omitHiddenBlocks: true }), "VALIDATION")).toEqual({
      message: "transfer/default: omitHiddenBlocks has nothing to leave out, because no collection is chosen",
      details: { reason: "omit-hidden-blocks" },
    });
    const pages = {
      manifest: {
        ...manifest(0),
        areas: { content: { pages: { kind: "multi", locales: ["de"], fields: { body: "json" }, count: 0 } } },
      },
      content: { pages: [] },
    };
    const withPages = await upload(encode(JSON.stringify(pages)));
    expectOk(await transfer.stage(withPages, ANNA));
    expect(told(await transfer.check(withPages, ANNA, "import", true), "VALIDATION")).toEqual({
      message:
        'transfer/default: omitHiddenBlocks has nothing to leave out, because no export route names a block field the file has for "pages"',
      details: { reason: "omit-hidden-blocks" },
      hint,
    });
  });
});

describe("what a refused file leaves in the stored job", () => {
  it("names the place of an entry and no username or other content of the file", async () => {
    const { transfer, upload, jobOf } = await harness();
    const user = (username: string) => ({ id: randomUUID(), username, roles: [], active: true });
    const twice = await upload(usersFile([user("clara.meier"), user("clara.meier")]));
    expect(told(await transfer.stage(twice, ANNA), "VALIDATION").message).toBe(
      "transfer/default: a username occurs twice in users",
    );
    expect((await jobOf(twice))?.failure).toEqual({
      reason: "duplicate-id",
      message: "a username occurs twice in users",
      member: "users",
      line: 2,
    });
    const broken = await upload(encode('{"users": [{"username": "clara.meier" clara.meier}]}'));
    expectErr(await transfer.stage(broken, ANNA), "VALIDATION");
    const failure = JSON.stringify((await jobOf(broken))?.failure);
    expect(failure).toMatch(/not valid JSON/);
    expect(failure).not.toContain("clara");
  });
});

describe("an archive that cannot be written", () => {
  it("keeps the caught error out of the message and passes it on as the cause", async () => {
    const writer = createArchiveWriter(createFakeBlobstore(), "transfer/uploads/x/", 100);
    const member = writer.member(`files/${"x".repeat(70_000)}`, false);
    await member.push(encode("a"));
    await member.end();
    const error = expectErr(await writer.finish(), "INTERNAL");
    expect(error.message).toBe(
      "transfer/default: compressing the archive of an export failed, so its file was not written",
    );
    expect(error.cause).toBeInstanceOf(Error);
  });
});

describe("an export that is given up", () => {
  it("says attempts only when no run left a cause", async () => {
    const { transfer, jobRow, jobOf, lines } = await harness();
    const job = await jobRow({ kind: "export", plan: plan(), attempts: 3 });
    expectOk(await transfer.exporter.advance());
    expect((await jobOf(job.id))?.failure).toEqual({
      reason: "attempts",
      message: "reading users.jsonl was started 3 times without success, and no cause was recorded",
      member: "users.jsonl",
    });
    expect(lines).toEqual([
      {
        message:
          "transfer/default: the export failed and has no file: reading users.jsonl was started 3 times without success, and no cause was recorded",
        data: {
          jobId: job.id,
          reason: "attempts",
          hint: "look in the log for a restart of the server; when one read takes longer than stuckAfterSeconds, raise it",
        },
      },
    ]);
  });

  it("carries the cause an earlier run left when the last one reported nothing", async () => {
    const { db, transfer, jobRow, jobOf, advance } = await harness();
    const job = await jobRow({
      kind: "export",
      plan: plan({ scheduledAt: START }),
      attempts: 1,
      runId: "run-1",
      claimedAt: START,
    });
    transfer.exporter.runEnded(
      ended("run-1", {
        step: "authn.listUsers",
        message: "persistence/sqlite: reading users failed: storage busy",
        details: { reason: "storage-busy" },
      }),
    );
    await transfer.exporter.idle();
    expect((await jobOf(job.id))?.failure).toBeNull();
    expectOk(await db.updateMany<JobRow>(JOBS, { id: job.id }, { attempts: 3, runId: null }));
    advance(61_000);
    expectOk(await transfer.exporter.advance());
    expect((await jobOf(job.id))?.failure).toEqual({
      reason: "read",
      cause: "storage-busy",
      message:
        "reading users.jsonl was started 3 times without success; the last recorded failure was at authn.listUsers: persistence/sqlite: reading users failed: storage busy",
      member: "users.jsonl",
    });
  });

  it("names the reason of the failed read beside the reason of the job", async () => {
    const { transfer, jobRow, jobOf } = await harness();
    const job = await jobRow({
      kind: "export",
      plan: plan({ scheduledAt: START }),
      attempts: 1,
      runId: "run-1",
      claimedAt: START,
    });
    transfer.exporter.runEnded(
      ended("run-1", {
        retryable: false,
        step: "authn.listUsers",
        message: "persistence/sqlite: reading users failed: no space left",
        details: { reason: "storage-full" },
      }),
    );
    await transfer.exporter.idle();
    expect((await jobOf(job.id))?.failure).toEqual({
      reason: "read",
      cause: "storage-full",
      message: "reading users.jsonl failed at authn.listUsers: persistence/sqlite: reading users failed: no space left",
      member: "users.jsonl",
    });
  });

  it("forgets the cause of a read that went on, and records when it did", async () => {
    const { transfer, jobRow, jobOf } = await harness();
    const job = await jobRow({
      kind: "export",
      plan: plan({ scheduledAt: START, failed: { message: "reading failed: storage busy", cause: "storage-busy" } }),
      attempts: 2,
      runId: "run-1",
      claimedAt: START,
    });
    expectOk(await transfer.exporter.append("run-1", []));
    const after = (await jobOf(job.id))?.plan;
    expect(after).toMatchObject({ task: 1, progressAt: START, failed: null });
  });

  it("says how far an export was when its time was over, and since when nothing moved", async () => {
    const { transfer, jobRow, jobOf, advance, lines } = await harness();
    const stalled = await jobRow({ kind: "export", plan: plan() });
    const moving = await jobRow({
      kind: "export",
      userId: "user-ben",
      plan: plan({
        tasks: [...(plan()?.tasks ?? []), ...(plan()?.tasks ?? [])],
        task: 1,
        progressAt: START + 3_600_000,
      }),
    });
    const packing = await jobRow({
      kind: "export",
      userId: "user-carl",
      phase: "packing",
      plan: plan({ task: 1, progressAt: START }),
    });
    advance(31 * DAY_MS);
    expectOk(await transfer.sweep());
    expect((await jobOf(stalled.id))?.failure).toEqual({
      reason: "expired",
      message: "the export was not done after 30 days: 0 of 1 reads were finished",
    });
    expect((await jobOf(moving.id))?.failure).toEqual({
      reason: "expired",
      message:
        "the export was not done after 30 days: 1 of 2 reads were finished, the latest progress was at 2026-12-01T11:00:00.000Z",
      progressAt: START + 3_600_000,
    });
    expect((await jobOf(packing.id))?.failure).toEqual({
      reason: "expired",
      message:
        "the export was not done after 30 days: everything was read at 2026-12-01T10:00:00.000Z, and the file was not written",
      progressAt: START,
    });
    expect(lines.map((line) => line.data.hint)).toEqual(
      Array.from(
        { length: 3 },
        () =>
          "run transfer.advance every minute; when the export kept moving, export less at once or raise jobRetentionDays",
      ),
    );
  });
});

describe("an entry that is given up", () => {
  const importing = { kind: "import", mode: "migration", planned: true, wave: 0 } as const;

  it("keeps the failure its last run reported, as a failed check", async () => {
    const { transfer, jobRow, entryRow, entryOf, advance } = await harness();
    const job = await jobRow({ ...importing, phase: "checking" });
    const failure = {
      code: "TRANSIENT",
      reason: "storage-busy",
      step: "authn.planImport",
      message: "persistence/sqlite: reading users failed: storage busy",
    };
    await entryRow({ jobId: job.id, state: "retrying", pass: "check", route: "importUser", attempts: 1, failure });
    advance(61_000);
    expectOk(await transfer.scheduler.advance());
    expect(await entryOf(job.id)).toMatchObject({
      state: "settled",
      outcome: null,
      check: { status: "invalid", reason: "check-failed", failure },
      failure,
    });
  });

  it("says no-outcome when no run reported one, in the check and in the import", async () => {
    for (const [phase, pass, expected] of [
      [
        "checking",
        "check",
        {
          outcome: null,
          check: { status: "invalid", reason: "no-outcome" },
          failure: {
            code: "TRANSIENT",
            reason: "no-outcome",
            message: "the entry was started and no outcome was recorded (attempts: 3)",
          },
        },
      ],
      [
        "importing",
        "import",
        {
          outcome: "failed",
          failure: {
            code: "TRANSIENT",
            reason: "no-outcome",
            message:
              "the entry was started and no outcome was recorded (attempts: 3), so whether it was written is not known",
          },
        },
      ],
    ] as const) {
      const { transfer, jobRow, entryRow, entryOf, advance } = await harness();
      const job = await jobRow({ ...importing, phase });
      await entryRow({
        jobId: job.id,
        state: "running",
        pass,
        wave: 0,
        route: "importUser",
        attempts: 3,
        runId: "run-1",
      });
      advance(61_000);
      expectOk(await transfer.scheduler.advance());
      expect(await entryOf(job.id), phase).toMatchObject({ state: "settled", ...expected });
    }
  });

  it("carries the recorded failure when the attempts are used up before the next run", async () => {
    const { transfer, jobRow, entryRow, entryOf } = await harness({ maxAttempts: 1 });
    const failure = { code: "TRANSIENT", message: "persistence/sqlite: reading users failed: storage busy" };
    const job = await jobRow({ ...importing, phase: "checking" });
    await entryRow({
      jobId: job.id,
      state: "retrying",
      pass: "check",
      route: "importUser",
      attempts: 2,
      generation: 1,
      failure,
    });
    const event = { jobId: job.id, nonce: "n", entry: 0, pass: "check", generation: 1 };
    expect(
      expectOk(
        await transfer.scheduler.load(
          "importUser",
          { kind: "event", name: "transfer.checkUser.scheduled" },
          event,
          "run-2",
        ),
      ),
    ).toEqual({ skipped: "attempts" });
    expect((await entryOf(job.id))?.check).toEqual({ status: "invalid", reason: "check-failed", failure });
  });
});

describe("the log line of an event that was not raised", () => {
  it("carries the whole error", async () => {
    const cause = new Error("connect ECONNREFUSED");
    const { transfer, jobRow, entryRow, lines } = await harness({}, () =>
      Promise.reject(new Error("the event was not delivered", { cause })),
    );
    await jobRow({ kind: "export", plan: plan() });
    const job = await jobRow({
      kind: "import",
      phase: "checking",
      mode: "migration",
      planned: true,
      userId: "user-ben",
    });
    await entryRow({ jobId: job.id });
    expectOk(await transfer.exporter.advance());
    expectOk(await transfer.scheduler.advance());
    expect(lines).toHaveLength(2);
    for (const line of lines)
      expect(line.data).toMatchObject({
        error: "the event was not delivered",
        cause: "connect ECONNREFUSED",
        stack: expect.any(String) as unknown,
      });
  });
});
