import { chmodSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createBlobstoreFilesystem } from "./impl.ts";
import { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

let umask = 0;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
});

const mode = (path: string): number => statSync(path).mode & 0o777;
const bytes = new Uint8Array([1]);

describe.skipIf(process.platform === "win32")("blobstore/filesystem private prefixes", () => {
  it("has none unless they are configured", async () => {
    expect(configSchema.parse({ root: "x" }).privatePrefixes).toEqual([]);
    const root = tempDir("kestrel-blobs-");
    expectOk(await createBlobstoreFilesystem({ root }).put("replica/a", bytes));
    expect(mode(join(root, "replica/a"))).toBe(0o644);
  });

  it("creates the files below them for the owner only, and no others", async () => {
    const root = tempDir("kestrel-blobs-");
    const store = createBlobstoreFilesystem({ root, privatePrefixes: ["replica/", "backup/"] });
    for (const key of ["replica/gen/a", "backup/db", "site/index.html"]) expectOk(await store.put(key, bytes));
    expect(mode(join(root, "replica/gen/a"))).toBe(0o600);
    expect(mode(join(root, "backup/db"))).toBe(0o600);
    expect(mode(join(root, "site/index.html"))).toBe(0o644);
    expect(mode(join(root, "replica"))).toBe(0o755);
  });

  it("keeps the group bits of the file it replaces and follows a group-writable directory for a new one", async () => {
    const root = tempDir("kestrel-blobs-");
    const store = createBlobstoreFilesystem({ root, privatePrefixes: ["backup/"] });
    expectOk(await store.put("backup/db", bytes));
    chmodSync(join(root, "backup/db"), 0o644);
    expectOk(await store.put("backup/db", bytes));
    expect(mode(join(root, "backup/db"))).toBe(0o640);
    mkdirSync(join(root, "backup/shared"));
    chmodSync(join(root, "backup/shared"), 0o770);
    expectOk(await store.put("backup/shared/db", bytes));
    expect(mode(join(root, "backup/shared/db"))).toBe(0o660);
  });
});
