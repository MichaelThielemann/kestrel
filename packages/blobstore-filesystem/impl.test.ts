import { chmod, lstat, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { afterAll, afterEach, describe, it, expect, vi } from "vitest";
import { blobstoreContractTests } from "@michaelthielemann/kestrel-contracts/blobstore.contract.test";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { assertKey, createBlobstoreFilesystem } from "./impl.ts";
import { quotaError, quotaMkdirError } from "../../test-fixtures/quotaError.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    mkdir: vi.fn(actual.mkdir),
    writeFile: vi.fn(actual.writeFile),
    readdir: vi.fn(actual.readdir),
    stat: vi.fn(actual.stat),
    lstat: vi.fn(actual.lstat),
  };
});

const roots: string[] = [];
const fresh = async () => {
  const root = tempDir("kestrel-blobs-");
  roots.push(root);
  return root;
};
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});
afterEach(() => {
  vi.mocked(writeFile).mockClear();
  vi.mocked(readdir).mockClear();
  vi.mocked(stat).mockClear();
  vi.mocked(lstat).mockClear();
});

blobstoreContractTests(
  async () => createBlobstoreFilesystem({ root: await fresh() }),
  async () => {
    const file = join(await fresh(), "plain");
    await writeFile(file, "x");
    return createBlobstoreFilesystem({ root: file });
  },
);

describe("blobstore/filesystem", () => {
  it("rejects keys that escape the root or look like a legacy sidecar", async () => {
    expect(() => assertKey("../x")).toThrow(/invalid key/);
    expect(() => assertKey("/abs")).toThrow(/invalid key/);
    expect(() => assertKey("a//b")).toThrow(/invalid key/);
    expect(() => assertKey("a/b.meta.json")).toThrow(/invalid key/);
    const store = createBlobstoreFilesystem({ root: await fresh() });
    await expect(store.get("../../etc/passwd")).rejects.toThrow(/invalid key/);
  });

  it("prunes directories emptied by move and remove, but never the root or a directory directly below it", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    const bytes = new Uint8Array([1]);
    expectOk(await store.put("a/b/x.txt", bytes, { contentType: "text/plain" }));
    expectOk(await store.move("a/b/x.txt", "c/x.txt"));
    await expect(readdir(join(root, "a"))).resolves.toEqual([]);

    expectOk(await store.put("c/d/y.txt", bytes));
    expectOk(await store.remove("c/d/y.txt"));
    await expect(readdir(join(root, "c"))).resolves.toEqual(["x.txt"]);
    expectOk(await store.remove("c/x.txt"));
    await expect(readdir(join(root, "c"))).resolves.toEqual([]);
    expect(expectOk(await store.list(""))).toEqual([]);

    expectOk(await store.put("top.txt", bytes));
    expectOk(await store.remove("top.txt"));
    expect((await readdir(root)).sort()).toEqual(["a", "c"]);
  });

  it("ignores legacy content-type sidecars in listings", async () => {
    const root = await fresh();
    for (const [file, content] of [
      ["a/x.txt", "x"],
      ["a/x.txt.meta.json", '{"contentType":"text/plain"}'],
      ["plain.meta.json", "{}"],
    ] as const) {
      await mkdir(dirname(join(root, file)), { recursive: true });
      await writeFile(join(root, file), content);
    }
    const store = createBlobstoreFilesystem({ root });
    expect(expectOk(await store.list(""))).toEqual([{ key: "a/x.txt", size: 1 }]);
    expect(new TextDecoder().decode(expectOk(await store.get("a/x.txt")) ?? new Uint8Array())).toBe("x");
    await expect(store.get("a/x.txt.meta.json")).rejects.toThrow(/invalid key/);
  });

  it("maps a transient IO error (EBUSY) to a retryable TRANSIENT Err instead of throwing", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    const busy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
    vi.mocked(writeFile).mockRejectedValueOnce(busy);
    const result = await store.put("a.txt", new Uint8Array([1]));
    const error = expectErr(result, "TRANSIENT");
    expect(error).toMatchObject({
      message: "blobstore/filesystem: could not write the file: storage busy",
      retryable: true,
      details: { reason: "storage-busy" },
    });
    expect(error.cause).toMatchObject({ message: 'write "a.txt"', cause: busy });
  });

  it.each([
    ["EACCES", "storage-access-denied", "access denied"],
    ["ENOSPC", "storage-full", "no space left"],
    ["EROFS", "storage-read-only", "storage is read-only"],
    ["EIO", "storage-io-failed", "read or write failed; the stored data may be intact"],
    ["ELOOP", "storage-unknown", "cause unknown"],
    ["ENAMETOOLONG", "storage-name-too-long", "name or path longer than the storage allows"],
  ])("answers %s as a TRANSIENT Err that is not retryable, with the reason %s", async (code, reason, text) => {
    const store = createBlobstoreFilesystem({ root: await fresh() });
    const cause = Object.assign(new Error("boom"), { code });
    vi.mocked(writeFile).mockRejectedValueOnce(cause);
    const error = expectErr(await store.put("a.txt", new Uint8Array([1])), "TRANSIENT");
    expect(error).toMatchObject({
      message: `blobstore/filesystem: could not write the file: ${text}`,
      retryable: false,
      details: { reason },
    });
    expect(error.cause).toMatchObject({ message: 'write "a.txt"', cause });
  });

  it.each(["UNKNOWN", "numbered"] as const)("answers an exhausted quota as a full storage (%s)", async (kind) => {
    const store = createBlobstoreFilesystem({ root: await fresh() });
    const cause = quotaError(kind);
    vi.mocked(writeFile).mockRejectedValueOnce(cause);
    const error = expectErr(await store.put("a.txt", new Uint8Array([1])), "TRANSIENT");
    expect(error).toMatchObject({
      message: "blobstore/filesystem: could not write the file: no space left",
      retryable: false,
      details: { reason: "storage-full" },
      hint: "free space or raise the quota",
    });
    expect(error.cause).toMatchObject({ message: 'write "a.txt"', cause });
  });

  it("answers an exhausted quota as a full storage when it keeps the folder of the file from being created", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    expectOk(await store.put("a.txt", new Uint8Array([1])));
    const real = vi.mocked(mkdir).getMockImplementation() ?? mkdir;
    vi.mocked(mkdir).mockImplementation(async (path, options) => {
      throw quotaMkdirError(String(path), options);
    });
    try {
      for (const [action, call] of [
        ["write", () => store.put("new/b.txt", new Uint8Array([1]))],
        ["move", () => store.move("a.txt", "new/a.txt")],
      ] as const) {
        expect(expectErr(await call(), "TRANSIENT"), action).toMatchObject({
          message: `blobstore/filesystem: could not ${action} the file: no space left`,
          retryable: false,
          details: { reason: "storage-full" },
          hint: "free space or raise the quota",
        });
      }
    } finally {
      vi.mocked(mkdir).mockImplementation(real);
    }
    expect(expectOk(await store.list("")).map((info) => info.key)).toEqual(["a.txt"]);
  });

  it("answers an error number nobody has a name for with the reason storage-unknown", async () => {
    const store = createBlobstoreFilesystem({ root: await fresh() });
    vi.mocked(writeFile).mockRejectedValueOnce(
      Object.assign(new Error("Unknown system error -9999"), {
        code: "Unknown system error -9999",
        errno: -9999,
        syscall: "write",
      }),
    );
    expect(expectErr(await store.put("a.txt", new Uint8Array([1])), "TRANSIENT").details).toEqual({
      reason: "storage-unknown",
    });
  });

  it("throws what is no error of the file system", async () => {
    const store = createBlobstoreFilesystem({ root: await fresh() });
    const bug = new TypeError("data is not iterable");
    vi.mocked(writeFile).mockRejectedValueOnce(bug);
    await expect(store.put("a.txt", new Uint8Array([1]))).rejects.toBe(bug);
    const invalid = Object.assign(new TypeError("must be a string"), { code: "ERR_INVALID_ARG_TYPE" });
    vi.mocked(writeFile).mockRejectedValueOnce(invalid);
    await expect(store.put("a.txt", new Uint8Array([1]))).rejects.toBe(invalid);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "fails without write permission and writes again once it is given",
    async () => {
      const root = await fresh();
      const store = createBlobstoreFilesystem({ root });
      expectOk(await store.put("a.txt", new Uint8Array([1])));
      await chmod(root, 0o500);
      try {
        expect(expectErr(await store.put("a.txt", new Uint8Array([2])), "TRANSIENT").details).toEqual({
          reason: "storage-access-denied",
        });
        expect(expectErr(await store.remove("a.txt"), "TRANSIENT").details).toEqual({
          reason: "storage-access-denied",
        });
        expect(expectErr(await store.move("a.txt", "b.txt"), "TRANSIENT").details).toEqual({
          reason: "storage-access-denied",
        });
        expect(Array.from(expectOk(await store.get("a.txt")) ?? [])).toEqual([1]);
      } finally {
        await chmod(root, 0o700);
      }
      expectOk(await store.put("a.txt", new Uint8Array([2])));
      expect(Array.from(expectOk(await store.get("a.txt")) ?? [])).toEqual([2]);
    },
  );

  const folderVanishes = async (path: string, times = 1) => {
    const made = await vi.importActual<typeof FsPromises>("node:fs/promises");
    for (let round = 0; round < times; round += 1) {
      vi.mocked(mkdir).mockImplementationOnce(async (dir, options) => {
        const first = await made.mkdir(dir, options);
        await rm(path, { recursive: true });
        return first;
      });
    }
  };

  it("writes and moves into a folder that the removal of its last file took away in between", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    await folderVanishes(join(root, "a"));
    expectOk(await store.put("a/b/x.txt", new Uint8Array([1])));
    await folderVanishes(join(root, "c"));
    expectOk(await store.move("a/b/x.txt", "c/x.txt"));
    expect(expectOk(await store.list("")).map((info) => info.key)).toEqual(["c/x.txt"]);
  });

  it("answers a permanent failure when the folder is gone again at the second attempt, and tries no third time", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    await folderVanishes(join(root, "a"), 2);
    expect(expectErr(await store.put("a/x.txt", new Uint8Array([1])), "TRANSIENT")).toMatchObject({
      retryable: false,
      details: { reason: "storage-missing" },
    });
    expectOk(await store.put("a/x.txt", new Uint8Array([1])));
  });

  it("answers NOT_FOUND when the source of a move vanishes on the way", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    expectOk(await store.put("a.txt", new Uint8Array([1])));
    vi.mocked(mkdir).mockImplementationOnce(async () => {
      await rm(join(root, "a.txt"));
      return undefined;
    });
    expect(expectErr(await store.move("a.txt", "b.txt"), "NOT_FOUND").message).toBe(
      "blobstore/filesystem: the file to move was not found",
    );
  });

  it("leaves a file out of the list that was removed while the list was read", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    for (const key of ["a.txt", "b.txt", "c.txt"]) expectOk(await store.put(key, new Uint8Array([1])));
    const real = await vi.importActual<typeof FsPromises>("node:fs/promises");
    vi.mocked(stat).mockImplementationOnce(async (path) => {
      await rm(path);
      return real.stat(path);
    });
    expect(expectOk(await store.list(""))).toHaveLength(2);
  });

  it("rejects a key ending in the temporary-file suffix", () => {
    expect(() => assertKey("a/b.kestrel-tmp")).toThrow(/invalid key/);
  });

  it("list ignores a planted .kestrel-tmp file", async () => {
    const root = await fresh();
    await mkdir(join(root, "a"), { recursive: true });
    await writeFile(join(root, "a", "x.txt"), "x");
    await writeFile(join(root, "a", "x.txt.deadbeef.kestrel-tmp"), "half-written");
    const store = createBlobstoreFilesystem({ root });
    expect(expectOk(await store.list(""))).toEqual([{ key: "a/x.txt", size: 1 }]);
  });

  it("replaces a file atomically: a reader never observes a partial write across repeated overwrites", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    const versionA = new Uint8Array(8 * 1024 * 1024).fill(1);
    const versionB = new Uint8Array(8 * 1024 * 1024).fill(2);
    expectOk(await store.put("big.bin", versionA));

    let stop = false;
    const seenSizes = new Set<number>();
    const reader = (async () => {
      while (!stop) {
        const data = expectOk(await store.get("big.bin"));
        if (data) {
          seenSizes.add(data.byteLength);
          expect(data.every((byte) => byte === data[0])).toBe(true);
        }
      }
    })();
    for (let i = 0; i < 20; i++) {
      expectOk(await store.put("big.bin", i % 2 === 0 ? versionB : versionA));
    }
    stop = true;
    await reader;
    expect([...seenSizes].every((size) => size === versionA.byteLength)).toBe(true);
    const entries = await readdir(root);
    expect(entries.filter((name) => name.includes("kestrel-tmp"))).toEqual([]);
  });

  it("writes a key whose last segment is close to the file system's name limit, since the temporary name does not grow with the key", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    const key = `a/${"n".repeat(250)}`;
    expectOk(await store.put(key, new Uint8Array([7])));
    expect(Array.from(expectOk(await store.get(key)) ?? [])).toEqual([7]);
    expect(expectOk(await store.list("a/"))).toEqual([{ key, size: 1 }]);
  });

  it("removes the temporary file when the rename fails, leaving the original untouched", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    expectOk(await store.put("a.txt", new Uint8Array([1])));
    const failure_ = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    const original = await import("node:fs/promises");
    const renameSpy = vi.spyOn(original, "rename").mockRejectedValueOnce(failure_);
    expect(expectErr(await store.put("a.txt", new Uint8Array([2])), "TRANSIENT").cause).toMatchObject({
      cause: failure_,
    });
    renameSpy.mockRestore();
    expect(Array.from(expectOk(await store.get("a.txt")) ?? [])).toEqual([1]);
    const entries = await readdir(root);
    expect(entries.filter((name) => name.includes("kestrel-tmp"))).toEqual([]);
  });
});

describe("blobstore/filesystem list(prefix)", () => {
  const KEYS = [
    "a/x.txt",
    "a/y.txt",
    "a/b/c.txt",
    "a/b/d/e.txt",
    "a/b2.txt",
    "a/B/upper.txt",
    "ab/z.txt",
    "abc.txt",
    "b/q.txt",
    "top.txt",
    ".dot/f.txt",
  ];

  const populated = async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    for (const [index, key] of KEYS.entries()) expectOk(await store.put(key, new Uint8Array(index + 1)));
    await writeFile(join(root, "a", "b", "c.txt.meta.json"), "{}");
    await writeFile(join(root, "a", "b", "c.txt.0123456789ab.kestrel-tmp"), "partial");
    await writeFile(join(root, "a", "x.txt.deadbeef.kestrel-tmp"), "partial");
    return { root, store };
  };

  const listed = async (store: ReturnType<typeof createBlobstoreFilesystem>, prefix: string) =>
    expectOk(await store.list(prefix));

  const prefixes = [
    "",
    "a",
    "a/",
    "a/b",
    "a/b/",
    "a/b/d",
    "a/b/d/",
    "a/b/d/e.txt",
    "a/b/d/e.txt/",
    "a/b/c",
    "a/b/c.txt.",
    "a/x.txt.dead",
    "a/B",
    "a/b2",
    "a/b2.txt/",
    "ab",
    "abc",
    "abc.txt",
    "abcd",
    "b",
    "b/",
    "b/q",
    "top",
    "top.txt/",
    ".",
    ".d",
    ".dot/",
    "missing",
    "missing/",
    "a/missing/",
    "a/b/missing",
    "/",
    "/a",
    "a//",
    "a//b",
    "a/./",
    "a/../",
    "../",
    "a/.",
  ];

  it.each(prefixes)("returns exactly the keys that start with %j, sorted by key", async (prefix) => {
    const { store } = await populated();
    const everything = await listed(store, "");
    const expected = everything.filter((info) => info.key.startsWith(prefix));
    expect(await listed(store, prefix)).toEqual(expected);
  });

  it("lists every key under the empty prefix and hides sidecars and temporary files", async () => {
    const { store } = await populated();
    const keys = (await listed(store, "")).map((info) => info.key);
    expect(keys).toEqual([...KEYS].sort((a, b) => a.localeCompare(b)));
  });

  it("returns sizes and ordering for nested and partial prefixes", async () => {
    const { store } = await populated();
    expect(await listed(store, "a/b/")).toEqual([
      { key: "a/b/c.txt", size: 3 },
      { key: "a/b/d/e.txt", size: 4 },
    ]);
    expect(await listed(store, "a/b")).toEqual([
      { key: "a/b/c.txt", size: 3 },
      { key: "a/b/d/e.txt", size: 4 },
      { key: "a/b2.txt", size: 5 },
    ]);
    expect(await listed(store, "ab")).toEqual([
      { key: "ab/z.txt", size: 7 },
      { key: "abc.txt", size: 8 },
    ]);
  });

  it("returns nothing when the directory part of the prefix is a file", async () => {
    const { store } = await populated();
    expect(await listed(store, "a/x.txt/")).toEqual([]);
    expect(await listed(store, "a/x.txt/y")).toEqual([]);
  });

  it("returns nothing for a prefix whose directory does not exist", async () => {
    const { store } = await populated();
    expect(await listed(store, "nope/deeper/")).toEqual([]);
  });

  it("returns nothing for a prefix that cannot match any key, without touching the disk", async () => {
    const { store } = await populated();
    vi.mocked(readdir).mockClear();
    vi.mocked(stat).mockClear();
    for (const prefix of ["/", "/a", "a//", "../", "a/../", "a/./b", "../x", "a\u0000/", "a/\u0000/b", "\u0000/"]) {
      expect(await listed(store, prefix)).toEqual([]);
    }
    expect(vi.mocked(readdir)).not.toHaveBeenCalled();
    expect(vi.mocked(stat)).not.toHaveBeenCalled();
    expect(vi.mocked(lstat)).not.toHaveBeenCalled();
  });

  it("reads only the directory named by the prefix and stats only the files below it", async () => {
    const { root, store } = await populated();
    vi.mocked(readdir).mockClear();
    vi.mocked(stat).mockClear();
    expect((await listed(store, "a/b/")).map((info) => info.key)).toEqual(["a/b/c.txt", "a/b/d/e.txt"]);
    const read = vi
      .mocked(readdir)
      .mock.calls.map(([path]) => String(path))
      .sort();
    expect(read).toEqual([join(root, "a", "b"), join(root, "a", "b", "d")]);
    const statted = vi
      .mocked(stat)
      .mock.calls.map(([path]) => String(path))
      .sort();
    expect(statted).toEqual([join(root, "a", "b", "c.txt"), join(root, "a", "b", "d", "e.txt")]);
  });

  it("descends only into entries that match the partial last segment", async () => {
    const { root, store } = await populated();
    vi.mocked(readdir).mockClear();
    vi.mocked(stat).mockClear();
    expect((await listed(store, "a/b")).map((info) => info.key)).toEqual(["a/b/c.txt", "a/b/d/e.txt", "a/b2.txt"]);
    const read = vi
      .mocked(readdir)
      .mock.calls.map(([path]) => String(path))
      .sort();
    expect(read).toEqual([join(root, "a"), join(root, "a", "b"), join(root, "a", "b", "d")].sort());
    const statted = vi
      .mocked(stat)
      .mock.calls.map(([path]) => String(path))
      .sort();
    expect(statted).toEqual(
      [join(root, "a", "b", "c.txt"), join(root, "a", "b", "d", "e.txt"), join(root, "a", "b2.txt")].sort(),
    );
  });

  it("never reads or stats anything outside the subtree that can hold the prefix", async () => {
    const { root, store } = await populated();
    for (const prefix of ["a/", "a/x", "ab/", "b/q", "a/b/d/"]) {
      vi.mocked(readdir).mockClear();
      vi.mocked(stat).mockClear();
      vi.mocked(lstat).mockClear();
      await listed(store, prefix);
      const dir = prefix.endsWith("/")
        ? prefix.slice(0, -1)
        : prefix.includes("/")
          ? prefix.slice(0, prefix.lastIndexOf("/"))
          : "";
      const base = join(root, ...dir.split("/").filter(Boolean));
      const touched = [...vi.mocked(readdir).mock.calls, ...vi.mocked(stat).mock.calls].map(([path]) => String(path));
      expect(touched.length).toBeGreaterThan(0);
      for (const path of touched) expect(path === base || path.startsWith(base + sep)).toBe(true);
      for (const [path] of vi.mocked(lstat).mock.calls)
        expect(base === String(path) || base.startsWith(String(path) + sep)).toBe(true);
    }
  });

  it("treats a symlink in the directory part of the prefix like the full listing does", async () => {
    const { root, store } = await populated();
    const outside = await fresh();
    await mkdir(join(outside, "secret"), { recursive: true });
    await writeFile(join(outside, "secret", "s.txt"), "s");
    await symlink(join(root, "a"), join(root, "link"));
    await symlink(outside, join(root, "out"));
    await symlink(join(root, "a", "x.txt"), join(root, "flink"));
    const everything = await listed(store, "");
    expect(everything.map((info) => info.key)).toEqual(expect.arrayContaining(["link", "out", "flink"]));
    for (const prefix of [
      "link",
      "link/",
      "link/x",
      "link/b/",
      "out",
      "out/",
      "out/secret/",
      "out/secret/s",
      "flink",
      "flink/",
      "fl",
      "o",
    ]) {
      expect(await listed(store, prefix), prefix).toEqual(everything.filter((info) => info.key.startsWith(prefix)));
    }
    expect(await listed(store, "link/")).toEqual([]);
    expect(await listed(store, "out/secret/")).toEqual([]);
  });

  it("does not follow a symlinked directory that stands in for the last prefix segment", async () => {
    const { root, store } = await populated();
    await symlink(join(root, "a"), join(root, "a-link"));
    expect((await listed(store, "a-")).map((info) => info.key)).toEqual(["a-link"]);
  });

  it("is not failed by a dangling symlink outside the subtree it lists, and still fails on one inside it", async () => {
    const { root, store } = await populated();
    await symlink(join(root, "gone"), join(root, "b", "dangling"));
    await symlink(join(root, "gone"), join(root, "a", "dangling"));
    expect((await listed(store, "ab/")).map((info) => info.key)).toEqual(["ab/z.txt"]);
    expect((await listed(store, "top")).map((info) => info.key)).toEqual(["top.txt"]);
    for (const prefix of ["a/", "b/", ""]) {
      expect(expectErr(await store.list(prefix), "TRANSIENT"), prefix).toMatchObject({
        retryable: false,
        details: { reason: "storage-missing" },
        cause: { message: `list ${JSON.stringify(prefix)}`, cause: { code: "ENOENT" } },
      });
    }
  });

  it("fails on a root that is a file, whatever the prefix", async () => {
    const root = await fresh();
    const file = join(root, "plain");
    await writeFile(file, "x");
    const store = createBlobstoreFilesystem({ root: file });
    for (const prefix of ["", "a", "a/", "a/b/"]) {
      expect(expectErr(await store.list(prefix), "TRANSIENT"), prefix).toMatchObject({
        retryable: false,
        details: { reason: "storage-missing" },
        cause: { message: `list ${JSON.stringify(prefix)}`, cause: { code: "ENOTDIR" } },
      });
    }
  });

  it("returns nothing for a missing root", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root: join(root, "missing") });
    for (const prefix of ["", "a/", "a/b/c"]) expect(await listed(store, prefix)).toEqual([]);
  });

  it.skipIf(typeof process.getuid === "function" && process.getuid() === 0)(
    "lists a prefix while a sibling directory is unreadable",
    async () => {
      const { root, store } = await populated();
      const sibling = join(root, "b");
      await chmod(sibling, 0o000);
      try {
        expect(await listed(store, "a/b/")).toEqual([
          { key: "a/b/c.txt", size: 3 },
          { key: "a/b/d/e.txt", size: 4 },
        ]);
        expect((await listed(store, "ab")).map((info) => info.key)).toEqual(["ab/z.txt", "abc.txt"]);
      } finally {
        await chmod(sibling, 0o755);
      }
    },
  );
});

describe("blobstore/filesystem: a name longer than the file system allows", () => {
  const long = "a".repeat(300);
  const keys: Array<[name: string, key: string]> = [
    ["one part", `pages/${long}/index.html`],
    ["the whole path", `${Array.from({ length: 20 }, () => "b".repeat(250)).join("/")}/index.html`],
  ];

  it.each(keys)("refuses the write for good and holds no such file afterwards: %s", async (_name, key) => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    const refused = expectErr(await store.put(key, new Uint8Array([1])), "TRANSIENT");
    expect(refused).toMatchObject({ retryable: false, details: { reason: "storage-name-too-long" } });
    expect(refused.message).not.toContain(key.slice(0, 40));
    expect(expectOk(await store.get(key))).toBeNull();
    expectOk(await store.remove(key));
    expect(expectOk(await store.list(`${key.slice(0, key.lastIndexOf("/"))}/`))).toEqual([]);
  });

  it.each([
    ["a folder above the file", `eltern/kind/${long}/index.html`],
    ["the file itself", `eltern/kind/${long}`],
    ["the whole path", `eltern/kind/${Array.from({ length: 20 }, () => "b".repeat(250)).join("/")}/index.html`],
  ])("leaves no folder behind for a refused write: %s", async (_name, key) => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    expectOk(await store.put("eltern/daneben.txt", new Uint8Array([1])));
    expectErr(await store.put(key, new Uint8Array([1])), "TRANSIENT");
    expect(await readdir(root, { recursive: true })).toEqual(["eltern", join("eltern", "daneben.txt")]);
  });

  it("leaves no folder behind for a refused move", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    expectOk(await store.put("a.txt", new Uint8Array([1])));
    expectErr(await store.move("a.txt", `site/eltern/kind/${long}`), "TRANSIENT");
    expect(await readdir(root, { recursive: true })).toEqual(["a.txt", "site"]);
  });

  it("takes the empty folders above a too long name away on remove", async () => {
    const root = await fresh();
    const store = createBlobstoreFilesystem({ root });
    await mkdir(join(root, "site", "eltern", "kind"), { recursive: true });
    expectOk(await store.remove(`site/eltern/kind/${long}/index.html`));
    expect(await readdir(root, { recursive: true })).toEqual(["site"]);
  });
});
