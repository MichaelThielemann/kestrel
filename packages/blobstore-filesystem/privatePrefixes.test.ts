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

  it("refuses a prefix that no key can start with, naming cause and fix", () => {
    for (const prefix of ["/replica/", "./replica/", "replica//", "replica\\", "a/../replica/", "a/./b"]) {
      expect(() => configSchema.parse({ root: "x", privatePrefixes: [prefix] }), prefix).toThrow(
        /no key starts with .*write it like/,
      );
    }
    for (const prefix of ["replica/", "backups/kestrel.db", "a/.hidden", "a/."])
      expect(configSchema.parse({ root: "x", privatePrefixes: [prefix] }).privatePrefixes).toEqual([prefix]);
  });

  it("creates the files below them for the owner only, and no others", async () => {
    const root = tempDir("kestrel-blobs-");
    const store = createBlobstoreFilesystem({ root, privatePrefixes: ["replica/", "backup/"] });
    for (const key of ["replica/gen/a", "backup/db", "site/index.html"]) expectOk(await store.put(key, bytes));
    expect(mode(join(root, "replica/gen/a"))).toBe(0o600);
    expect(mode(join(root, "backup/db"))).toBe(0o600);
    expect(mode(join(root, "site/index.html"))).toBe(0o644);
  });

  it("creates the directories at and below them for the owner only, and no directory beside or above them", async () => {
    const root = tempDir("kestrel-blobs-");
    const store = createBlobstoreFilesystem({ root, privatePrefixes: ["backup/", "shared/replica/"] });
    for (const key of ["backup/a/b/db", "backup-x/a/db", "shared/replica/gen/db", "shared/site/index.html"])
      expectOk(await store.put(key, bytes));
    for (const made of ["backup", "backup/a", "backup/a/b", "shared/replica", "shared/replica/gen"])
      expect(mode(join(root, made)), made).toBe(0o700);
    for (const left of ["backup-x", "backup-x/a", "shared", "shared/site"])
      expect(mode(join(root, left)), left).toBe(0o755);
    expect(mode(join(root, "backup-x/a/db"))).toBe(0o644);
  });

  it("leaves existing directories as they are and creates those of a move the same way", async () => {
    const root = tempDir("kestrel-blobs-");
    mkdirSync(join(root, "backup"));
    chmodSync(join(root, "backup"), 0o755);
    const store = createBlobstoreFilesystem({ root, privatePrefixes: ["backup/"] });
    expectOk(await store.put("site/x", bytes));
    expectOk(await store.move("site/x", "backup/moved/x"));
    expect(mode(join(root, "backup"))).toBe(0o755);
    expect(mode(join(root, "backup/moved"))).toBe(0o700);
  });

  it("keeps the permissions somebody set on a directory directly below the root when its last file goes", async () => {
    const root = tempDir("kestrel-blobs-");
    const store = createBlobstoreFilesystem({ root });
    for (const [dir, set] of [
      ["media", 0o700],
      ["variants", 0o710],
    ] as const) {
      mkdirSync(join(root, dir));
      chmodSync(join(root, dir), set);
    }
    expectOk(await store.put("media/1/a.png", bytes));
    expectOk(await store.remove("media/1/a.png"));
    expectOk(await store.put("variants/1/a.webp", bytes));
    expectOk(await store.move("variants/1/a.webp", "site/a.webp"));
    for (const key of ["media/2/b.png", "variants/2/b.webp"]) expectOk(await store.put(key, bytes));
    expect(mode(join(root, "media"))).toBe(0o700);
    expect(mode(join(root, "variants"))).toBe(0o710);
    expect(mode(join(root, "media/2"))).toBe(0o755);
  });

  it("lets the group into a new directory where the one above lets it write", async () => {
    const root = tempDir("kestrel-blobs-");
    mkdirSync(join(root, "backup"));
    chmodSync(join(root, "backup"), 0o2770);
    const store = createBlobstoreFilesystem({ root, privatePrefixes: ["backup/"] });
    expectOk(await store.put("backup/shared/db", bytes));
    expect(statSync(join(root, "backup/shared")).mode & 0o7777).toBe(0o2770);
    expect(mode(join(root, "backup/shared/db"))).toBe(0o660);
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
