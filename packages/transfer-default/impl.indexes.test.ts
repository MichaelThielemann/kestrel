import { createHash, randomUUID } from "node:crypto";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";
import { ENTRIES } from "./store.ts";

const ANNA = "user-anna";
const ENTRIES_INDEX = declaredIndexName(ENTRIES, ["jobId", "state"]);
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

function usersArchive(): Uint8Array {
  const users = encode(`${JSON.stringify({ id: randomUUID(), username: "clara", roles: ["editor"], active: true })}\n`);
  const manifest = { format: "kestrel-transfer", formatVersion: 1, kestrelVersion: "6.1.0", createdAt: "2026-12-01T10:00:00.000Z", areas: { users: { count: 1 } }, members: { "users.jsonl": { sha256: sha(users), bytes: users.length } } };
  return zipSync({ "manifest.json": encode(JSON.stringify(manifest)), "users.jsonl": users });
}

let probe: PlanProbe;
afterEach(() => probe.stop());

async function stagedJob() {
  probe = probePlans();
  const transfer = await createTransferDefault(configSchema.parse({}), { db: probe.db, blobs: createFakeBlobstore(), events: { emit: async () => {}, on: () => () => {} }, now: () => 1_000_000 });
  const file = usersArchive();
  const job = expectOk(await transfer.createUpload(ANNA, file.length, sha(file)));
  expectOk(await transfer.appendPart(job.id, ANNA, 0, file));
  expectOk(await transfer.stage(job.id, ANNA));
  probe.reset();
  return { transfer, jobId: job.id };
}

describe("transfer/default indexes", () => {
  it("counts a job's settled entries through the job and state index", async () => {
    const { transfer, jobId } = await stagedJob();
    expect(expectOk(await transfer.job(jobId))?.progress).toEqual({ total: 1, settled: 0 });
    for (const statement of probe.serving(ENTRIES, '"jobId" = ?', '"state" = ?')) expect(statement.indexes).toContain(ENTRIES_INDEX);
  });

  it("takes the next batch of staged entries for the check pass through the same index", async () => {
    const { transfer, jobId } = await stagedJob();
    expectOk(await transfer.check(jobId, ANNA, "migration"));
    expectOk(await transfer.scheduler.advance());
    transfer.scheduler.stop();
    for (const statement of probe.serving(ENTRIES, '"jobId" = ?', '"state" = ?', "ORDER BY")) expect(statement.indexes).toContain(ENTRIES_INDEX);
  });
});
