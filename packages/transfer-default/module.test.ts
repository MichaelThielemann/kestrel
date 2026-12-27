import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Step } from "@michaelthielemann/kestrel/context";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure, KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { err, isErr, ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";
import { createTransferDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { JOBS, type JobRow } from "./store.ts";

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const USER_ID = "f3b0c2a4-5d6e-4f70-8a9b-0c1d2e3f4a5b";

function transferFile(): Uint8Array {
  const users = encode(`${JSON.stringify({ id: USER_ID, username: "clara", roles: ["editor"], active: true })}\n`);
  const manifest = {
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-12-01T10:00:00.000Z",
    areas: { users: { count: 1 } },
    members: { "users.jsonl": { sha256: sha(users), bytes: users.length } },
  };
  return zipSync({ "manifest.json": encode(JSON.stringify(manifest)), "users.jsonl": users });
}

async function boot() {
  const db = createFakePersistence();
  const instance = await createTransferDefault(
    configSchema.parse({ exports: [{ pipeline: "exportUsers", read: "listUsers", area: "users" }] }),
    { db, blobs: createFakeBlobstore(), events: { emit: async () => {}, on: () => () => {} } },
  );
  const signIn =
    (id: string): Step =>
    async (ctx) =>
      ok({ ...ctx, identity: { id, claims: {} } });
  const run = (step: string, input: Parameters<typeof runPipeline>[1], user = "user-anna") =>
    runPipeline(definePipeline({ name: "transfer", steps: ["test.signIn", step] }), input, {
      modules: [{ module, instance }],
      steps: { "test.signIn": signIn(user) },
      writes: { "test.signIn": ["identity"] },
    });
  return { run, instance, db };
}

async function stagedImport(run: Awaited<ReturnType<typeof boot>>["run"]): Promise<string> {
  const file = transferFile();
  const opened = await run("transfer.createUpload", { body: { size: file.length, sha256: sha(file) } });
  const id = boundaryCast<{ id: string }>(opened.result, "host").id;
  await run("transfer.uploadPart", {
    params: { id },
    payload: { part: "0" },
    files: [{ field: "file", filename: "part", contentType: "application/octet-stream", data: file }],
  });
  expect((await run("transfer.stage", { params: { id } })).status).toBe(200);
  return id;
}

async function runningExport(instance: Awaited<ReturnType<typeof boot>>["instance"]): Promise<string> {
  const started = await instance.exporter.start("user-anna", { users: true });
  instance.exporter.stop();
  if (!started.ok) throw new Error(started.error.message);
  return started.value.id;
}

const phaseOf = async (
  instance: Awaited<ReturnType<typeof boot>>["instance"],
  id: string,
): Promise<string | undefined> => {
  const found = await instance.job(id);
  return isErr(found) ? undefined : found.value?.phase;
};

const refusal = (answer: { status: number; code?: string; error?: string }) => ({
  status: answer.status,
  code: answer.code,
  error: answer.error,
});

const UNKNOWN_ID = "0b6f1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";

describe("transfer/default steps", () => {
  it("open an upload, take its parts and stage it", async () => {
    const { run } = await boot();
    const file = transferFile();
    const opened = await run("transfer.createUpload", { body: { size: file.length, sha256: sha(file) } });
    expect(opened.status).toBe(200);
    const id = boundaryCast<{ id: string }>(opened.result, "host").id;
    const half = Math.ceil(file.length / 2);
    for (const [part, data] of [file.subarray(0, half), file.subarray(half)].entries()) {
      const sent = await run("transfer.uploadPart", {
        params: { id },
        payload: { part: String(part) },
        files: [{ field: "file", filename: "part", contentType: "application/octet-stream", data }],
      });
      expect(sent.status).toBe(200);
    }
    const staged = await run("transfer.stage", { params: { id } });
    expect(staged.status).toBe(200);
    expect(staged.result).toMatchObject({ phase: "staged", counts: { users: 1 } });
    const read = await run("transfer.job", { params: { id } }, "user-ben");
    expect(read.result).toMatchObject({ id, phase: "staged" });
  });

  it("refuse a part without a part number and a body beyond size and sha256", async () => {
    const { run } = await boot();
    expect(
      (await run("transfer.createUpload", { body: { size: 10, sha256: sha(encode("x")), name: "a.zip" } })).status,
    ).toBe(400);
    const opened = await run("transfer.createUpload", { body: { size: 1, sha256: sha(encode("x")) } });
    const id = boundaryCast<{ id: string }>(opened.result, "host").id;
    const missing = await run("transfer.uploadPart", {
      params: { id },
      files: [{ field: "file", filename: "part", contentType: "application/octet-stream", data: encode("x") }],
    });
    expect(missing.status).toBe(400);
  });

  it("answer the refusal of a staged file with its reason", async () => {
    const { run } = await boot();
    const file = encode(JSON.stringify({ manifest: { format: "kestrel-transfer", formatVersion: 7 } }));
    const opened = await run("transfer.createUpload", { body: { size: file.length, sha256: sha(file) } });
    const id = boundaryCast<{ id: string }>(opened.result, "host").id;
    await run("transfer.uploadPart", {
      params: { id },
      payload: { part: "0" },
      files: [{ field: "file", filename: "part", contentType: "application/json", data: file }],
    });
    const staged = await run("transfer.stage", { params: { id } });
    expect(staged.status).toBe(400);
    expect(staged.details).toMatchObject({ reason: "format-version" });
  });
});

describe("transfer.advance", () => {
  it.each(["answers an error", "throws"] as const)(
    "moves the exports on, one that failed before included, although an import cannot be planned (the store %s)",
    async (fault) => {
      const { run, instance, db } = await boot();
      const id = await stagedImport(run);
      expectOk(await db.updateMany<JobRow>(JOBS, { id }, { phase: "importing", conflictMode: "skip" }));
      const exported = expectOk(await instance.exporter.start("user-anna", { users: true }));
      const chunk = async (): Promise<JobRow | null> => expectOk(await db.findOne<JobRow>(JOBS, { id: exported.id }));
      await expect.poll(async () => (await chunk())?.generation).toBe(1);
      const raised = await chunk();
      if (raised?.plan === null || raised === null) throw new Error("the export has no plan");
      expectOk(await db.updateMany<JobRow>(JOBS, { id: exported.id }, { plan: { ...raised.plan, scheduledAt: null } }));
      const whole = { ...db };
      db.updateMany = () => Promise.reject(new Error("database or disk is full"));
      instance.exporter.nudge();
      await new Promise((resolve) => setImmediate(resolve));
      await instance.exporter.idle();
      Object.assign(db, whole);
      db.deleteMany = () =>
        fault === "throws"
          ? Promise.reject(new Error("database or disk is full"))
          : Promise.resolve(err(failure("TRANSIENT", "the store is busy")));
      expect((await run("transfer.advance", {})).status).toBe(fault === "throws" ? 500 : 503);
      Object.assign(db, whole);
      await expect.poll(async () => (await chunk())?.generation).toBe(2);
    },
  );
});

describe("transfer/default kind-scoped steps", () => {
  it("answer a job of the other kind exactly as an unknown id", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    for (const step of ["readJob", "cancelJob", "readReport"]) {
      const unknown = refusal(await run(`transfer.${step}:import`, { params: { id: UNKNOWN_ID } }));
      expect(unknown).toMatchObject({ status: 404, code: "NOT_FOUND" });
      expect(refusal(await run(`transfer.${step}:import`, { params: { id: exported } }))).toEqual(unknown);
      expect(refusal(await run(`transfer.${step}:export`, { params: { id: imported } }))).toEqual(unknown);
    }
  });

  it("answer the report of an export only to the user who started it, and of an import to anyone the route admits", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    for (const step of ["transfer.readReport:export", "transfer.report"]) {
      expect((await run(step, { params: { id: exported } })).status).toBe(200);
      const refused = await run(step, { params: { id: exported } }, "user-ben");
      expect(refused).toMatchObject({ status: 403, code: "FORBIDDEN", details: { reason: "creator" } });
      expect(refused.result).toBeUndefined();
    }
    for (const step of ["transfer.readReport:import", "transfer.report"])
      expect((await run(step, { params: { id: imported } }, "user-ben")).status).toBe(200);
    provesObjectBinding("transfer/default", "report");
    provesObjectBinding("transfer/default", "readReport");
  });

  it("leave a job of the other kind in its phase when cancelling is refused", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    expect((await run("transfer.cancelJob:export", { params: { id: imported } })).status).toBe(404);
    expect((await run("transfer.cancelJob:import", { params: { id: exported } })).status).toBe(404);
    expect(await phaseOf(instance, imported)).toBe("staged");
    expect(await phaseOf(instance, exported)).toBe("exporting");
  });

  it("read, report and cancel a job of their own kind", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    expect((await run("transfer.readJob:import", { params: { id: imported } }, "user-ben")).result).toMatchObject({
      id: imported,
      kind: "import",
      phase: "staged",
    });
    expect((await run("transfer.readJob:export", { params: { id: exported } }, "user-ben")).result).toMatchObject({
      id: exported,
      kind: "export",
      phase: "exporting",
    });
    expect(
      (await run("transfer.readReport:import", { params: { id: imported }, query: { limit: "10" } })).result,
    ).toMatchObject({ total: 1, items: [{ area: "users", label: "clara" }] });
    expect((await run("transfer.readReport:export", { params: { id: exported } })).result).toEqual({
      items: [],
      total: 0,
    });
    expect((await run("transfer.readReport:import", { params: { id: imported }, query: { limit: "0" } })).status).toBe(
      400,
    );
    expect((await run("transfer.cancelJob:import", { params: { id: imported } }, "user-ben")).result).toMatchObject({
      id: imported,
      phase: "cancelled",
    });
    expect((await run("transfer.cancelJob:export", { params: { id: exported } }, "user-ben")).result).toMatchObject({
      id: exported,
      phase: "cancelled",
    });
  });

  it("cancel an open upload of another user, as a staged job", async () => {
    const { run, instance } = await boot();
    const data = encode("0123456789");
    const upload = expectOk(await instance.createUpload("user-anna", data.length, sha(data)));
    expectOk(await instance.appendPart(upload.id, "user-anna", 0, data.subarray(0, 4)));
    expect((await run("transfer.cancelJob:import", { params: { id: upload.id } }, "user-ben")).result).toMatchObject({
      id: upload.id,
      phase: "cancelled",
      parts: 0,
    });
    expect(await phaseOf(instance, upload.id)).toBe("cancelled");
    expect(
      expectErr(await instance.appendPart(upload.id, "user-anna", 1, data.subarray(4)), "CONFLICT").details,
    ).toMatchObject({ reason: "phase", phase: "cancelled" });
  });

  it("refuse to boot without a kind or with any other argument", async () => {
    const { run } = await boot();
    for (const step of ["readJob", "cancelJob", "readReport", "readRunning"]) {
      expect(() => run(`transfer.${step}`, {})).toThrow(KestrelBootError);
      expect(() => run(`transfer.${step}`, {})).toThrow(`step "transfer.${step}" requires an argument`);
      for (const kind of ["Import", "exports", "upload", "import,export"]) {
        expect(() => run(`transfer.${step}:${kind}`, {})).toThrow(KestrelBootError);
        expect(() => run(`transfer.${step}:${kind}`, {})).toThrow(
          `transfer.${step}: the kind must be import or export, not "${kind}"`,
        );
      }
    }
  });

  it("leave transfer.job, transfer.report and transfer.cancel serving jobs of either kind", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    expect((await run("transfer.job", { params: { id: imported } })).result).toMatchObject({ kind: "import" });
    expect((await run("transfer.job", { params: { id: exported } })).result).toMatchObject({ kind: "export" });
    expect((await run("transfer.report", { params: { id: imported } })).result).toMatchObject({ total: 1 });
    expect((await run("transfer.report", { params: { id: exported } })).result).toEqual({ items: [], total: 0 });
    expect(refusal(await run("transfer.job", { params: { id: UNKNOWN_ID } }))).toEqual(
      refusal(await run("transfer.readJob:import", { params: { id: UNKNOWN_ID } })),
    );
    expect((await run("transfer.cancel", { params: { id: imported } })).result).toMatchObject({ phase: "cancelled" });
    expect((await run("transfer.cancel", { params: { id: exported } })).result).toMatchObject({ phase: "cancelled" });
  });
});

describe("transfer/default running jobs", () => {
  it("list the jobs that have not ended to every caller, without their creator, with `mine` for the caller, and per kind", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    const created = async (id: string): Promise<number | undefined> => {
      const found = await instance.job(id);
      return isErr(found) ? undefined : found.value?.createdAt;
    };
    const all = await run("transfer.running", {}, "user-ben");
    expect(all.status).toBe(200);
    expect(all.result).toEqual({
      items: [
        { id: imported, kind: "import", phase: "staged", createdAt: await created(imported), mine: false },
        { id: exported, kind: "export", phase: "exporting", createdAt: await created(exported), mine: false },
      ],
      total: 2,
    });
    const own = await run("transfer.running", {});
    expect(own.result).toMatchObject({
      items: [
        { id: imported, mine: true },
        { id: exported, mine: true },
      ],
    });
    expect(JSON.stringify(own.result)).not.toContain("userId");
    expect((await run("transfer.readRunning:import", {}, "user-ben")).result).toMatchObject({
      items: [{ id: imported }],
      total: 1,
    });
    expect((await run("transfer.readRunning:export", {}, "user-ben")).result).toMatchObject({
      items: [{ id: exported }],
      total: 1,
    });
  });

  it("leave out a job once it is cancelled", async () => {
    const { run, instance } = await boot();
    const imported = await stagedImport(run);
    const exported = await runningExport(instance);
    expect((await run("transfer.cancel", { params: { id: exported } })).status).toBe(200);
    expect((await run("transfer.running", {})).result).toMatchObject({ items: [{ id: imported }], total: 1 });
    expect((await run("transfer.readRunning:export", {})).result).toEqual({ items: [], total: 0 });
  });
});
