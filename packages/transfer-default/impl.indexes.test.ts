import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createPersistenceSqlite } from "../persistence-sqlite/impl.ts";
import { configSchema } from "./config.ts";
import { createTransferDefault } from "./impl.ts";
import type { Schema } from "@michaelthielemann/kestrel-contracts/persistence2";
import { ENTRIES, ENTRIES_SCHEMA } from "./store.ts";

const ANNA = "user-anna";
const index = (...fields: string[]): string => declaredIndexName(ENTRIES, fields);
const DECLARED = [
  index("jobId", "state", "pass", "wave", "n"),
  index("jobId", "n"),
  index("jobId", "state", "updatedAt"),
  index("runId"),
  index("jobId", "collection", "sourceId"),
  index("jobId", "outcome", "n"),
].sort();
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

function usersArchive(): Uint8Array {
  const users = encode(`${JSON.stringify({ id: randomUUID(), username: "clara", roles: ["editor"], active: true })}\n`);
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

let probe: PlanProbe | undefined;
afterEach(() => {
  probe?.stop();
  probe = undefined;
});

async function stagedJob() {
  const plans = probePlans();
  probe = plans;
  const transfer = await createTransferDefault(configSchema.parse({}), {
    db: plans.db,
    blobs: createFakeBlobstore(),
    events: { emit: async () => {}, on: () => () => {} },
    now: () => 1_000_000,
  });
  const file = usersArchive();
  const job = expectOk(await transfer.createUpload(ANNA, file.length, sha(file)));
  expectOk(await transfer.appendPart(job.id, ANNA, 0, file));
  expectOk(await transfer.stage(job.id, ANNA));
  plans.reset();
  return { transfer, jobId: job.id, plans };
}

describe("transfer/default indexes", () => {
  it("counts a job's settled entries through an index on the job and state", async () => {
    const { transfer, jobId, plans } = await stagedJob();
    expect(expectOk(await transfer.job(jobId))?.progress).toEqual({ total: 1, settled: 0 });
    for (const statement of plans.serving(ENTRIES, '"jobId" = ?', '"state" = ?'))
      expect(statement.indexes).toContain(index("jobId", "state", "updatedAt"));
  });

  it("takes the next batch of staged entries for the check pass through the pass index", async () => {
    const { transfer, jobId, plans } = await stagedJob();
    expectOk(await transfer.check(jobId, ANNA, "migration"));
    expectOk(await transfer.scheduler.advance());
    transfer.scheduler.stop();
    for (const statement of plans.serving(ENTRIES, '"jobId" = ?', '"state" = ?', "ORDER BY"))
      expect(statement.indexes).toContain(index("jobId", "state", "pass", "wave", "n"));
  });
});

describe("transfer/default indexes of a stored database", () => {
  const released: Schema = Object.fromEntries(
    Object.entries(ENTRIES_SCHEMA).filter(([field]) => field !== "overwrite" && field !== "storedAt"),
  );

  it.each([
    { from: "a database of 6.1.0, which has no secondary index on the entries", indexes: undefined },
    {
      from: "a database with an index on the job and state alone",
      indexes: [["jobId", "state"], ["runId"], ["jobId", "collection", "sourceId"]],
    },
  ])("leaves exactly the declared indexes on $from, and keeps its rows", async ({ indexes }) => {
    const file = join(tempDir("transfer-indexes-"), "db.sqlite");
    const stored = createPersistenceSqlite({ file });
    expectOk(await stored.ensureCollection(ENTRIES, released, indexes === undefined ? undefined : { indexes }));
    expectOk(await stored.createOne(ENTRIES, { jobId: "job", n: 0, state: "settled" }));
    stored.close();
    const db = createPersistenceSqlite({ file });
    await createTransferDefault(configSchema.parse({}), {
      db,
      blobs: createFakeBlobstore(),
      events: { emit: async () => {}, on: () => () => {} },
    });
    expect(expectOk(await db.count(ENTRIES, { jobId: "job" }))).toBe(1);
    db.close();
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        raw
          .prepare(`PRAGMA index_list(${ENTRIES})`)
          .all()
          .map((row) => String(row["name"]))
          .filter((name) => !name.startsWith("sqlite_autoindex_"))
          .sort(),
      ).toEqual(DECLARED);
    } finally {
      raw.close();
    }
  });
});
