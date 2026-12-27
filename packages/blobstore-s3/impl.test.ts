import { createHash } from "node:crypto";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { describe, it, expect, vi } from "vitest";
import type { BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { blobstoreContractTests } from "@michaelthielemann/kestrel-contracts/blobstore.contract.test";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { clientOptions, createBlobstoreS3, DEFAULT_MAX_ATTEMPTS, DEFAULT_TIMEOUT_MS, type S3Like } from "./impl.ts";

function fakeS3(): S3Like & { objects: Map<string, { data: Uint8Array; contentType: string }> } {
  const objects = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    objects,
    async send(command) {
      if (command instanceof PutObjectCommand) {
        objects.set(command.input.Key ?? "", {
          data: new Uint8Array(boundaryCast<Uint8Array>(command.input.Body, "host")),
          contentType: command.input.ContentType ?? "",
        });
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const obj = objects.get(command.input.Key ?? "");
        if (!obj) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
        return { Body: { transformToByteArray: async () => obj.data }, ContentType: obj.contentType };
      }
      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key ?? "");
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        return {
          Contents: [...objects]
            .filter(([k]) => k.startsWith(prefix))
            .map(([Key, v]) => ({ Key, Size: v.data.byteLength })),
        };
      }
      if (command instanceof CopyObjectCommand) {
        const [, path = ""] = (command.input.CopySource ?? "").split(/\/(.*)/s);
        const source = path
          .split("/")
          .map((segment) => decodeURIComponent(segment))
          .join("/");
        const obj = objects.get(source);
        if (!obj)
          throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
        objects.set(command.input.Key ?? "", { ...obj });
        return {};
      }
      throw new Error("unexpected command");
    },
  };
}

function failingS3(error: unknown): S3Like {
  return {
    async send() {
      throw error;
    },
  };
}

const withFake = async () => createBlobstoreS3({ bucket: "b", prefix: "site/" }, fakeS3());

const s3Error = (name: string, status: number): Error =>
  Object.assign(new Error("boom"), { name, $metadata: { httpStatusCode: status } });

blobstoreContractTests(withFake, async () =>
  createBlobstoreS3({ bucket: "b", prefix: "site/" }, failingS3(s3Error("AccessDenied", 403))),
);

describe("blobstore/s3", () => {
  it("prefixes every key", async () => {
    const s3 = fakeS3();
    const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, s3);
    expectOk(await store.put("img/a.png", new Uint8Array([1]), { contentType: "image/png" }));
    expect([...s3.objects.keys()]).toEqual(["site/img/a.png"]);
    expect(expectOk(await store.list("img/")).map((i) => i.key)).toEqual(["img/a.png"]);
  });

  it("builds CopySource as a path, encoding the segments but keeping the slashes", async () => {
    const s3 = fakeS3();
    const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, s3);
    let copySource = "";
    const original = s3.send.bind(s3);
    s3.send = async (command) => {
      if (command instanceof CopyObjectCommand) copySource = command.input.CopySource ?? "";
      return original(command);
    };
    expectOk(await store.put("media/2026/a b+c.png", new Uint8Array([1]), { contentType: "image/png" }));
    expectOk(await store.move("media/2026/a b+c.png", "media/2027/a b+c.png"));
    expect(copySource).toBe("b/site/media/2026/a%20b%2Bc.png");
    expect([...s3.objects.keys()]).toEqual(["site/media/2027/a b+c.png"]);
  });

  it("reports a copy that 404s as NOT_FOUND, however the SDK names it", async () => {
    const missing = createBlobstoreS3(
      { bucket: "b", prefix: "" },
      failingS3(Object.assign(new Error("boom"), { name: "NotFound", $metadata: { httpStatusCode: 404 } })),
    );
    expect(expectErr(await missing.move("a.png", "b.png"), "NOT_FOUND").message).toMatch(/not found/);
  });

  it.each([
    ["AccessDenied", 403, "storage-access-denied", "access denied"],
    ["InvalidAccessKeyId", 403, "storage-credentials-rejected", "credentials rejected"],
    ["NoSuchBucket", 404, "storage-missing", "bucket or folder missing"],
    ["QuotaExceeded", 403, "storage-full", "no space left"],
    ["InvalidRequest", 400, "storage-unknown", "cause unknown"],
    ["PermanentRedirect", 301, "storage-misconfigured", "wrong region, endpoint or TLS setup"],
    ["NotImplemented", 501, "storage-unsupported", "operation not supported by the storage"],
  ])(
    "answers %s as a TRANSIENT Err that is not retryable, with the reason in the text and the call in the cause",
    async (name, status, reason, text) => {
      const cause = s3Error(name, status);
      const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, failingS3(cause));
      const answers = [
        ["could not write the file", 'PutObject "site/k"', await store.put("k", new Uint8Array([1]))],
        ["could not read the file", 'GetObject "site/k"', await store.get("k")],
        ["could not remove the file", 'DeleteObject "site/k"', await store.remove("k")],
        ["could not move the file", 'CopyObject "site/k" to "site/to"', await store.move("k", "to")],
        ["could not list the files", 'ListObjectsV2 "site/k/"', await store.list("k/")],
      ] as const;
      for (const [what, call, answer] of answers) {
        const error = expectErr<unknown, BlobstoreError>(answer, "TRANSIENT");
        expect(error).toMatchObject({
          message: `blobstore/s3: ${what}: ${text}`,
          status: 503,
          retryable: false,
          details: { reason },
        });
        expect(error.cause).toMatchObject({ message: call, cause });
      }
    },
  );

  it("says that the copy stays when only the delete of a move is refused", async () => {
    const s3 = fakeS3();
    const store = createBlobstoreS3(
      { bucket: "b", prefix: "" },
      {
        send: (command) =>
          command instanceof DeleteObjectCommand ? Promise.reject(s3Error("AccessDenied", 403)) : s3.send(command),
      },
    );
    expectOk(await store.put("a", new Uint8Array([1])));
    expect(expectErr(await store.move("a", "b"), "TRANSIENT")).toMatchObject({
      message: "blobstore/s3: copied the file, could not remove the original: access denied",
      retryable: false,
      cause: { message: 'DeleteObject "a", copied to "b"' },
    });
  });

  it("rejects empty and absolute keys", async () => {
    const store = createBlobstoreS3({ bucket: "b", prefix: "" }, fakeS3());
    await expect(store.get("")).rejects.toThrow(/invalid key/);
    await expect(store.get("/x")).rejects.toThrow(/invalid key/);
    await expect(store.put("", new Uint8Array())).rejects.toThrow(/invalid key/);
    await expect(store.remove("/x")).rejects.toThrow(/invalid key/);
    await expect(store.move("a", "/x")).rejects.toThrow(/invalid key/);
  });

  it("sets a connect timeout, an idle socket timeout and a retry limit on the client", () => {
    expect(clientOptions({ bucket: "b", prefix: "", timeoutMs: 1234, maxAttempts: 7 })).toMatchObject({
      maxAttempts: 7,
      requestHandler: { connectionTimeout: 1234, socketTimeout: 1234 },
    });
    expect(clientOptions({ bucket: "b", prefix: "" }).requestHandler).not.toHaveProperty("requestTimeout");
    expect(clientOptions({ bucket: "b", prefix: "" })).toMatchObject({
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      requestHandler: { connectionTimeout: DEFAULT_TIMEOUT_MS, socketTimeout: DEFAULT_TIMEOUT_MS },
    });
  });

  it("leaves the SDK's request checksum behaviour alone unless asked", () => {
    expect(clientOptions({ bucket: "b", prefix: "" })).not.toHaveProperty("requestChecksumCalculation");
    expect(clientOptions({ bucket: "b", prefix: "", requestChecksumCalculation: "WHEN_REQUIRED" })).toMatchObject({
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    expect(clientOptions({ bucket: "b", prefix: "", requestChecksumCalculation: "WHEN_SUPPORTED" })).toMatchObject({
      requestChecksumCalculation: "WHEN_SUPPORTED",
    });
  });

  it("close() destroys a real S3Client, and is a no-op for a stub client", () => {
    const destroy = vi.spyOn(S3Client.prototype, "destroy");
    createBlobstoreS3({ bucket: "b", prefix: "" }).close();
    expect(destroy).toHaveBeenCalledTimes(1);
    destroy.mockRestore();
    expect(() => createBlobstoreS3({ bucket: "b", prefix: "" }, fakeS3()).close()).not.toThrow();
  });

  describe("TRANSIENT after the SDK's own retries", () => {
    const cases: Array<[string, unknown]> = [
      ["500 status", { $metadata: { httpStatusCode: 500 } }],
      ["429 status", { $metadata: { httpStatusCode: 429 } }],
      ["$retryable set", { $retryable: true }],
      ["TimeoutError name", { name: "TimeoutError" }],
      ["NetworkingError name", { name: "NetworkingError" }],
      ["AbortError name", { name: "AbortError" }],
      ["ECONNRESET code", { code: "ECONNRESET" }],
      ["ECONNREFUSED code", { code: "ECONNREFUSED" }],
      ["ETIMEDOUT code", { code: "ETIMEDOUT" }],
      ["EPIPE code", { code: "EPIPE" }],
      ["EAI_AGAIN code", { code: "EAI_AGAIN" }],
    ];

    for (const [label, shape] of cases) {
      it(`put/get/remove/list answer TRANSIENT on ${label}`, async () => {
        const store = createBlobstoreS3(
          { bucket: "b", prefix: "" },
          failingS3(Object.assign(new Error("boom"), shape)),
        );
        expect(
          expectErr(await store.put("k", new Uint8Array(), { contentType: "text/plain" }), "TRANSIENT").retryable,
        ).toBe(true);
        expectErr(await store.get("k"), "TRANSIENT");
        expectErr(await store.remove("k"), "TRANSIENT");
        expectErr(await store.list(""), "TRANSIENT");
      });
    }

    it("move answers TRANSIENT when the copy step fails transiently", async () => {
      const store = createBlobstoreS3(
        { bucket: "b", prefix: "" },
        failingS3(Object.assign(new Error("boom"), { $metadata: { httpStatusCode: 503 } })),
      );
      expectErr(await store.move("a", "b"), "TRANSIENT");
    });

    it("move answers TRANSIENT when the delete step (after a successful copy) fails transiently", async () => {
      const s3 = fakeS3();
      const store = createBlobstoreS3({ bucket: "b", prefix: "" }, s3);
      expectOk(await store.put("a", new Uint8Array([1]), { contentType: "text/plain" }));
      const original = s3.send.bind(s3);
      s3.send = async (command) => {
        if (command instanceof DeleteObjectCommand)
          throw Object.assign(new Error("boom"), { $metadata: { httpStatusCode: 500 } });
        return original(command);
      };
      expectErr(await store.move("a", "b"), "TRANSIENT");
    });
  });

  it("remove treats NoSuchKey as done, and a missing bucket as a failure", async () => {
    const answering = (name: string) =>
      createBlobstoreS3(
        { bucket: "b", prefix: "p/" },
        {
          send: async () =>
            Promise.reject(Object.assign(new Error(name), { name, $metadata: { httpStatusCode: 404 } })),
        },
      );
    expectOk(await answering("NoSuchKey").remove("a"));
    expect(expectErr(await answering("NoSuchBucket").remove("a"), "TRANSIENT").details).toEqual({
      reason: "storage-missing",
    });
  });

  it("get treats NoSuchKey as Ok(null) rather than TRANSIENT", async () => {
    const store = createBlobstoreS3(
      { bucket: "b", prefix: "" },
      failingS3(Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" })),
    );
    expect(expectOk(await store.get("missing"))).toBeNull();
  });
});

describe("blobstore/s3 upload of a large object", () => {
  it("hashes the body for the request signature in slices with the event loop running between them, and signs the request with that hash", async () => {
    const sent: Array<Record<string, string>> = [];
    let turns = 0;
    let turning = true;
    const turn = (): void => {
      if (!turning) return;
      turns += 1;
      setImmediate(turn);
    };
    const client = new S3Client({
      region: "us-east-1",
      endpoint: "http://127.0.0.1:9",
      forcePathStyle: true,
      credentials: { accessKeyId: "key", secretAccessKey: "secret" },
      requestHandler: {
        handle: async (request: { headers: Record<string, string> }) => {
          turning = false;
          sent.push({ ...request.headers });
          return { response: { statusCode: 200, headers: {}, body: new Uint8Array() } };
        },
        updateHttpClientConfig: () => {},
        httpHandlerConfigs: () => ({}),
      },
    });
    const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, client);
    const body = new Uint8Array(32 * 1024 * 1024);
    for (let i = 0; i < body.byteLength; i += 4096) body[i] = (i / 4096) & 0xff;
    setImmediate(turn);
    const started = performance.now();
    expectOk(await store.put("snapshot.db", body, { contentType: "application/vnd.sqlite3" }));
    const ms = performance.now() - started;
    client.destroy();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.["x-amz-content-sha256"]).toBe(createHash("sha256").update(body).digest("hex"));
    expect(sent[0]?.authorization).toMatch(/SignedHeaders=[^,]*x-amz-content-sha256/);
    expect(turns, `the event loop turned ${turns} times in ${Math.round(ms)} ms`).toBeGreaterThanOrEqual(16);
  });
});

describe("blobstore/s3: a key longer than S3 allows", () => {
  const limited = (s3 = fakeS3()): S3Like => ({
    async send(command) {
      const key = "Key" in command.input ? command.input.Key : undefined;
      if (typeof key === "string" && Buffer.byteLength(key) > 1024) throw s3Error("KeyTooLongError", 400);
      return s3.send(command);
    },
  });

  it("refuses the write for good and holds no such file afterwards, with the prefix counted", async () => {
    const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, limited());
    const key = `${"a".repeat(1010)}/index.html`;
    const refused = expectErr(await store.put(key, new Uint8Array([1])), "TRANSIENT");
    expect(refused).toMatchObject({ retryable: false, details: { reason: "storage-name-too-long" } });
    expect(refused.message).not.toContain("aaaa");
    expect(expectOk(await store.get(key))).toBeNull();
    expectOk(await store.remove(key));
  });
});

describe("blobstore/s3: a store that calls a too long part of a key an invalid name", () => {
  const refusing = (): S3Like => failingS3(s3Error("XMinioInvalidObjectName", 400));

  it("answers the reason of a too long name for a key with a part above 255 bytes", async () => {
    const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, refusing());
    const key = `${"a".repeat(256)}/index.html`;
    expect(expectErr(await store.put(key, new Uint8Array([1])), "TRANSIENT")).toMatchObject({
      retryable: false,
      details: { reason: "storage-name-too-long" },
    });
    expect(expectOk(await store.get(key))).toBeNull();
    expectOk(await store.remove(key));
  });

  it("does not call another invalid name too long", async () => {
    const store = createBlobstoreS3({ bucket: "b", prefix: "site/" }, refusing());
    const key = `${"a".repeat(255)}//index.html`;
    expect(expectErr(await store.put(key, new Uint8Array([1])), "TRANSIENT").details).toEqual({
      reason: "storage-unknown",
    });
    expectErr(await store.get(key), "TRANSIENT");
    expectErr(await store.remove(key), "TRANSIENT");
  });
});
