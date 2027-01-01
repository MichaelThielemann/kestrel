import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createBlobstoreS3 } from "@michaelthielemann/kestrel-blobstore-s3/impl";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createReplicationSqlite, restoreFromBlobs } from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { s3Server } from "./fakeS3Server.fixture.ts";
import { MemoryBucket } from "./memoryStore.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function losingServer(bucket: MemoryBucket, refusal: { code: string; status: number }) {
  const inner = s3Server(bucket, bucket.name);
  const state = { losing: false, snapshotPuts: 0 };
  const server = createServer((request, response) => {
    const key = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname).slice(
      bucket.name.length + 2,
    );
    if (!state.losing || request.method !== "PUT" || !key.endsWith("/snapshot.db")) {
      inner.emit("request", request, response);
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      state.snapshotPuts += 1;
      if (state.snapshotPuts === 1) {
        bucket.write(key, new Uint8Array(Buffer.concat(chunks)), "put");
        request.socket.destroy();
        return;
      }
      response.writeHead(refusal.status, { "content-type": "application/xml" });
      response.end(
        `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${refusal.code}</Code><Message>${refusal.code}</Message></Error>`,
      );
    });
  });
  return { server, state };
}

async function portOf(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  return address.port;
}

describe("a snapshot whose first upload was stored and lost its answer", () => {
  it.each([
    { code: "AccessDenied", status: 403 },
    { code: "NoSuchBucket", status: 404 },
    { code: "InvalidAccessKeyId", status: 403 },
    { code: "ExpiredToken", status: 400 },
  ])(
    "does not become the replica when the repeated upload is refused with $code: a restore has every row",
    async (refusal) => {
      const bucket = new MemoryBucket("replica");
      const { server, state } = losingServer(bucket, refusal);
      const store = createBlobstoreS3({
        bucket: bucket.name,
        prefix: "",
        region: "us-east-1",
        endpoint: `http://127.0.0.1:${await portOf(server)}`,
        forcePathStyle: true,
        accessKeyId: "test",
        secretAccessKey: "test",
      });
      cleanups.push(() => store.close());
      const dir = tempDir("kestrel-lost-answer-");
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, "live.db");
      const app = new DatabaseSync(file);
      cleanups.push(() => app.close());
      app.exec(
        "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)",
      );
      const insert = (rows: number) =>
        app.exec(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO t (v) SELECT 'row ' || i FROM n`,
        );
      let passed = 0;
      const replication = createReplicationSqlite(
        {
          file,
          prefix: "",
          checkpointBytes: 1024 * 1024 * 1024,
          checkpointSeconds: 100_000,
          snapshotSeconds: 86_400,
          retentionSeconds: 172_800,
          restoreOnStart: true,
        },
        store,
        () => Date.now() + passed,
      );
      cleanups.push(() => replication.close());
      insert(50);
      expectOk(await replication.sync());

      state.losing = true;
      expectErr(await replication.snapshot(), "TRANSIENT");
      expect(state.snapshotPuts).toBe(2);
      state.losing = false;
      passed = 60_000;
      insert(500);
      expectOk(await replication.sync());

      const out = join(dir, "restored.db");
      expectOk(await restoreFromBlobs(store, "", {}, out));
      const restored = new DatabaseSync(out);
      cleanups.push(() => restored.close());
      expect(
        boundaryCast<{ rows: number }>(restored.prepare("SELECT count(*) AS rows FROM t").get(), "host").rows,
      ).toBe(550);
    },
  );
});
