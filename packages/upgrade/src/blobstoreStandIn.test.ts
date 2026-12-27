import { mkdir, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Deps } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { isErr } from "@michaelthielemann/kestrel/result";
import blobstoreS3 from "@michaelthielemann/kestrel-blobstore-s3";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { blobstoreStandIn, providesBlobstore } from "./blobstoreStandIn.ts";
import { quotaError, quotaMkdirError } from "../../../test-fixtures/quotaError.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), writeFile: vi.fn(actual.writeFile) };
});

const FAKE_DEPS = boundaryCast<Deps>({}, "host");
const VALID_S3_CONFIG = { bucket: "prod", region: "eu-west-1", accessKeyId: "x", secretAccessKey: "y" };

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-blobstore-standin-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("blobstoreStandIn", () => {
  it("provides blobstore@1 under the given name", () => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    expect(mod.name).toBe("blobstore/s3");
    expect(mod.provides).toEqual([BLOBSTORE]);
    expect(mod.requires).toEqual([]);
  });

  it("keeps the replaced module's own configSchema, so an invalid config is still rejected", () => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    expect(mod.configSchema.safeParse(VALID_S3_CONFIG).success).toBe(true);
    expect(mod.configSchema.safeParse({}).success).toBe(false);
    expect(mod.configSchema.safeParse({ bucket: "prod", extra: "not in the real schema" }).success).toBe(false);
  });

  it("put/get/list/remove/move round-trip against the scratch directory", async () => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    const blobstore = boundaryCast<Blobstore>(await mod.setup(VALID_S3_CONFIG, FAKE_DEPS), "host");

    const putResult = await blobstore.put("media/a.png", new Uint8Array([1, 2, 3]));
    expect(isErr(putResult)).toBe(false);

    const getResult = await blobstore.get("media/a.png");
    expect(isErr(getResult)).toBe(false);
    expect(!isErr(getResult) && Array.from(getResult.value ?? [])).toEqual([1, 2, 3]);

    const listResult = await blobstore.list("media/");
    expect(!isErr(listResult) && listResult.value.map((i) => i.key)).toEqual(["media/a.png"]);

    const moveResult = await blobstore.move("media/a.png", "media/b.png");
    expect(isErr(moveResult)).toBe(false);
    const afterMove = await blobstore.get("media/a.png");
    expect(!isErr(afterMove) && afterMove.value).toBeNull();

    const removeResult = await blobstore.remove("media/b.png");
    expect(isErr(removeResult)).toBe(false);
    const afterRemove = await blobstore.get("media/b.png");
    expect(!isErr(afterRemove) && afterRemove.value).toBeNull();
  });

  it("names the key and the cause when a file cannot be read or moved", async () => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    const store = boundaryCast<Blobstore>(await mod.setup(VALID_S3_CONFIG, FAKE_DEPS), "host");
    await store.put("media/a.png/part", new Uint8Array([1]));
    const read = await store.get("media/a.png");
    expect(isErr(read) && read.error.message).toBe(
      'blobstore stand-in: could not read "media/a.png": cause unknown (EISDIR)',
    );
    const long = "x".repeat(300);
    const moved = await store.move(long, "b");
    expect(isErr(moved) && moved.error.message).toBe(
      `blobstore stand-in: could not move "${long}": name or path longer than the storage allows (ENAMETOOLONG)`,
    );
  });

  it.each(["UNKNOWN", "numbered"] as const)("names an exhausted quota as the system does (%s)", async (kind) => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    const store = boundaryCast<Blobstore>(await mod.setup(VALID_S3_CONFIG, FAKE_DEPS), "host");
    vi.mocked(writeFile).mockRejectedValueOnce(quotaError(kind));
    const written = await store.put("media/a.png", new Uint8Array([1]));
    expect(isErr(written) && written.error.message).toBe(
      'blobstore stand-in: could not write "media/a.png": no space left (EDQUOT)',
    );
  });

  it("names an exhausted quota that keeps the folder of a file from being created", async () => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    const store = boundaryCast<Blobstore>(await mod.setup(VALID_S3_CONFIG, FAKE_DEPS), "host");
    const refused = async (path: Parameters<typeof mkdir>[0], options: Parameters<typeof mkdir>[1]): Promise<never> => {
      throw quotaMkdirError(String(path), options);
    };
    vi.mocked(mkdir).mockImplementationOnce(refused).mockImplementationOnce(refused);
    const written = await store.put("media/a.png", new Uint8Array([1]));
    expect(isErr(written) && written.error.message).toBe(
      'blobstore stand-in: could not write "media/a.png": no space left (EDQUOT)',
    );
  });

  it("writes under the scratch directory, never the project's own storage", async () => {
    const mod = blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema);
    const store = boundaryCast<Blobstore>(await mod.setup(VALID_S3_CONFIG, FAKE_DEPS), "host");
    await store.put("x.bin", new Uint8Array([9]));
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(join(dir, "sandbox", "blobstore-standin"));
    expect(entries).toContain("x.bin");
  });
});

describe("providesBlobstore", () => {
  it("is true for a module providing blobstore@1", () => {
    expect(providesBlobstore(blobstoreStandIn("blobstore/s3", dir, blobstoreS3.configSchema))).toBe(true);
  });

  it("is false for a module providing something else", () => {
    expect(
      providesBlobstore({
        name: "persistence/sqlite",
        provides: [],
        requires: [],
        configSchema: z.any(),
        async setup() {
          return {};
        },
      }),
    ).toBe(false);
  });
});
