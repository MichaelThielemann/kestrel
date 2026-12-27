import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { backupRestoreRoundTrip } from "./src/scenario.fixture.ts";
import { s3Store } from "./src/s3Store.ts";
import { serverClock } from "./src/serverTime.ts";
import { PreconditionFailed } from "./src/store.ts";
import { updateEndToEnd } from "./src/update/endToEnd.fixture.ts";

const endpoint = process.env.KESTREL_S3_ENDPOINT;
if (process.env.KESTREL_S3_REQUIRED === "1" && !endpoint)
  throw new Error("KESTREL_S3_REQUIRED=1 needs KESTREL_S3_ENDPOINT; pnpm test:s3 starts MinIO and sets it");

describe.skipIf(!endpoint)("kestrel-ops against MinIO", () => {
  const config = {
    bucket: process.env.KESTREL_S3_BUCKET ?? "kestrel-test",
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    accessKeyId: process.env.KESTREL_S3_ACCESS_KEY,
    secretAccessKey: process.env.KESTREL_S3_SECRET_KEY,
  };
  const fresh = () => s3Store({ ...config, prefix: `ops-e2e/${Date.now()}-${randomBytes(4).toString("hex")}/` });

  backupRestoreRoundTrip(async () => fresh());

  it("refuses a server-side copy and a conditional read whose source no longer has the listed ETag, reports unquoted ETags and keeps the Content-Type", async () => {
    const store = fresh();
    try {
      await store.put("a.txt", new TextEncoder().encode("first"));
      const listed = (await store.list("a.txt"))[0];
      expect(listed?.etag).toMatch(/^[0-9a-f]{32}$/);
      expect((await store.head("a.txt"))?.etag).toBe(listed?.etag);
      await store.put("a.txt", new TextEncoder().encode("second"));
      await expect(store.copy("a.txt", "b.txt", { ifMatch: listed?.etag ?? "" })).rejects.toBeInstanceOf(
        PreconditionFailed,
      );
      expect(await store.head("b.txt")).toBeNull();
      await store.copy("a.txt", "b.txt", { ifMatch: (await store.head("a.txt"))?.etag ?? "" });
      expect(new TextDecoder().decode((await store.get("b.txt")) ?? new Uint8Array())).toBe("second");
      await expect(store.read("a.txt", { ifMatch: listed?.etag ?? "" })).rejects.toBeInstanceOf(PreconditionFailed);
      await store.put("c.html", new TextEncoder().encode("<p>c</p>"), { contentType: "text/html" });
      expect(await store.read("c.html", { ifMatch: (await store.head("c.html"))?.etag ?? "" })).toMatchObject({
        contentType: "text/html",
      });
      await store.copy("c.html", "d.html");
      expect(await store.read("d.html")).toMatchObject({ contentType: "text/html" });
    } finally {
      store.close();
    }
  });

  it("reads the server clock from a probe's LastModified within a few seconds of this machine's and removes the probe", async () => {
    const store = fresh();
    try {
      const clock = await serverClock(store, "kestrel-backups/", "minio", Date.now, { delayMs: 50 });
      expect(Math.abs(clock.skewMs)).toBeLessThan(5000);
      expect(await store.list("kestrel-backups/")).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe.skipIf(!endpoint)("an update run of an app on the stub Cloud Foundry platform against MinIO", () => {
  updateEndToEnd(() => {
    const store = s3Store({
      bucket: process.env.KESTREL_S3_BUCKET ?? "kestrel-test",
      prefix: `ops-update-e2e/${Date.now()}-${randomBytes(4).toString("hex")}/`,
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      accessKeyId: process.env.KESTREL_S3_ACCESS_KEY,
      secretAccessKey: process.env.KESTREL_S3_SECRET_KEY,
    });
    return { store, close: () => store.close() };
  });
});
