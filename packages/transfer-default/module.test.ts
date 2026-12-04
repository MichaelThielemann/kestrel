import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { Step } from "@michaelthielemann/kestrel/context";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createTransferDefault } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const USER_ID = "f3b0c2a4-5d6e-4f70-8a9b-0c1d2e3f4a5b";

function transferFile(): Uint8Array {
  const users = encode(`${JSON.stringify({ id: USER_ID, username: "clara", roles: ["editor"], active: true })}\n`);
  const manifest = { format: "kestrel-transfer", formatVersion: 1, kestrelVersion: "6.1.0", createdAt: "2026-12-01T10:00:00.000Z", areas: { users: { count: 1 } }, members: { "users.jsonl": { sha256: sha(users), bytes: users.length } } };
  return zipSync({ "manifest.json": encode(JSON.stringify(manifest)), "users.jsonl": users });
}

async function boot() {
  const instance = await createTransferDefault(configSchema.parse({}), { db: createFakePersistence(), blobs: createFakeBlobstore(), events: { emit: async () => {}, on: () => () => {} } });
  const signIn = (id: string): Step => async (ctx) => ok({ ...ctx, identity: { id, claims: {} } });
  const run = (step: string, input: Parameters<typeof runPipeline>[1], user = "user-anna") =>
    runPipeline(definePipeline({ name: "transfer", steps: ["test.signIn", step] }), input, { modules: [{ module, instance }], steps: { "test.signIn": signIn(user) }, writes: { "test.signIn": ["identity"] } });
  return { run };
}

describe("transfer/default steps", () => {
  it("open an upload, take its parts and stage it", async () => {
    const { run } = await boot();
    const file = transferFile();
    const opened = await run("transfer.createUpload", { body: { size: file.length, sha256: sha(file) } });
    expect(opened.status).toBe(200);
    const id = boundaryCast<{ id: string }>(opened.result, "host").id;
    const half = Math.ceil(file.length / 2);
    for (const [part, data] of [file.subarray(0, half), file.subarray(half)].entries()) {
      const sent = await run("transfer.uploadPart", { params: { id }, payload: { part: String(part) }, files: [{ field: "file", filename: "part", contentType: "application/octet-stream", data }] });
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
    expect((await run("transfer.createUpload", { body: { size: 10, sha256: sha(encode("x")), name: "a.zip" } })).status).toBe(400);
    const opened = await run("transfer.createUpload", { body: { size: 1, sha256: sha(encode("x")) } });
    const id = boundaryCast<{ id: string }>(opened.result, "host").id;
    const missing = await run("transfer.uploadPart", { params: { id }, files: [{ field: "file", filename: "part", contentType: "application/octet-stream", data: encode("x") }] });
    expect(missing.status).toBe(400);
  });

  it("answer the refusal of a staged file with its reason", async () => {
    const { run } = await boot();
    const file = encode(JSON.stringify({ manifest: { format: "kestrel-transfer", formatVersion: 7 } }));
    const opened = await run("transfer.createUpload", { body: { size: file.length, sha256: sha(file) } });
    const id = boundaryCast<{ id: string }>(opened.result, "host").id;
    await run("transfer.uploadPart", { params: { id }, payload: { part: "0" }, files: [{ field: "file", filename: "part", contentType: "application/json", data: file }] });
    const staged = await run("transfer.stage", { params: { id } });
    expect(staged.status).toBe(400);
    expect(staged.details).toMatchObject({ reason: "format-version" });
  });
});
