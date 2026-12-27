import * as fs from "node:fs";
import * as promises from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDirectory, createDirectorySync } from "./directory.ts";
import { storageReasonOf } from "./storage-reason.ts";
import { QUOTA_ERRNO, quotaMkdirError } from "../../../../test-fixtures/quotaError.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof promises>();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});

const realSync = (await vi.importActual<typeof fs>("node:fs")).mkdirSync;
const real = (await vi.importActual<typeof promises>("node:fs/promises")).mkdir;

let dir: string;
beforeEach(() => {
  dir = tempDir("kestrel-folder-");
  vi.mocked(fs.mkdirSync).mockReset().mockImplementation(realSync);
  vi.mocked(promises.mkdir).mockReset().mockImplementation(real);
});

type Mkdir = (path: string, options: unknown) => string | undefined;

function answering(answer: Mkdir): void {
  vi.mocked(fs.mkdirSync).mockImplementation((path, options) => answer(String(path), options));
  vi.mocked(promises.mkdir).mockImplementation(async (path, options) => answer(String(path), options));
}

const WAYS = [
  ["createDirectory", createDirectory],
  ["createDirectorySync", async (path: string, options?: { mode?: number }) => createDirectorySync(path, options)],
] as const;

describe.each(WAYS)("%s", (_name, create) => {
  it("creates every missing folder with the mode and answers the first one it created", async () => {
    expect(await create(join(dir, "a", "b", "c"), { mode: 0o700 })).toBe(join(dir, "a"));
    for (const path of ["a", "a/b", "a/b/c"]) expect(fs.statSync(join(dir, path)).mode & 0o777, path).toBe(0o700);
    expect(await create(join(dir, "a", "b", "c"))).toBeUndefined();
  });

  it("reports why the first missing folder cannot be created, where a recursive call says that it does not exist", async () => {
    answering((path, options) => {
      throw quotaMkdirError(path, options);
    });
    const refused = create(join(dir, "a", "b", "c"));
    await expect(refused).rejects.toMatchObject({ errno: QUOTA_ERRNO });
    await expect(refused).rejects.toThrow(`mkdir '${join(dir, "a")}'`);
  });

  it("reports the folder at which the cause occurs when the ones above it can be created", async () => {
    answering((path, options) => {
      if (path.endsWith("c")) throw quotaMkdirError(path, options);
      realSync(path);
      return undefined;
    });
    await expect(create(join(dir, "a", "b", "c"))).rejects.toThrow(`mkdir '${join(dir, "a", "b", "c")}'`);
  });

  it("goes on when another call creates the folder in between", async () => {
    let calls = 0;
    answering((path, options) => {
      calls += 1;
      realSync(join(dir, "a"), { recursive: true });
      if (calls === 1) throw quotaMkdirError(path, options);
      realSync(path);
      return undefined;
    });
    await create(join(dir, "a", "b"));
    expect(fs.existsSync(join(dir, "a", "b"))).toBe(true);
  });

  it.each([
    ["the first folder", ["a"], "a/b"],
    ["the folder in the middle", ["a", "a/b"], "a/b/c"],
    ["every folder", ["a", "a/b", "a/b/c"], undefined],
    ["none", [], "a"],
  ])(
    "answers only a folder it created itself when another process creates %s in between",
    async (_which, theirs, first) => {
      answering((path, options) => {
        if (path === join(dir, "a", "b", "c") && !fs.existsSync(join(dir, "a"))) throw quotaMkdirError(path, options);
        if (theirs.some((folder) => path === join(dir, folder))) realSync(path);
        realSync(path);
        return undefined;
      });
      expect(await create(join(dir, "a", "b", "c"))).toBe(first === undefined ? undefined : join(dir, first));
      expect(fs.existsSync(join(dir, "a", "b", "c"))).toBe(true);
    },
  );

  it("says that the folder is missing where a link in the path leads nowhere", async () => {
    fs.symlinkSync(join(dir, "unmounted"), join(dir, "data"));
    for (const path of ["data", "data/a", "data/a/b"])
      expect(storageReasonOf(await create(join(dir, path)).catch((cause: unknown) => cause)), path).toBe(
        "storage-missing",
      );
  });

  it("keeps an error that names its cause, and makes no second attempt", async () => {
    fs.writeFileSync(join(dir, "file"), "");
    await expect(create(join(dir, "file", "a"))).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(vi.mocked(fs.mkdirSync).mock.calls.length + vi.mocked(promises.mkdir).mock.calls.length).toBe(1);
  });
});
