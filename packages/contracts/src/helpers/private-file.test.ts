import { chmodSync, closeSync, existsSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type * as Fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyPrivateFile, createDatabaseFile, createPrivateFile } from "./private-file.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return { ...actual, closeSync: vi.fn(actual.closeSync), writeSync: vi.fn(actual.writeSync) };
});

let umask = 0;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
});

const mode = (path: string): number => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")("files for their owner only", () => {
  it("copies with its own permissions, not those of the source, and keeps the group bits of the replaced file", () => {
    const dir = tempDir("kestrel-private-");
    const from = join(dir, "from");
    const to = join(dir, "to");
    const content = "x".repeat(3 * 1024 * 1024);
    writeFileSync(from, content);
    chmodSync(from, 0o644);
    copyPrivateFile(from, to);
    expect(mode(to)).toBe(0o600);
    expect(readFileSync(to, "utf8")).toBe(content);
    chmodSync(to, 0o660);
    copyPrivateFile(from, to);
    expect(mode(to)).toBe(0o660);
  });

  it("leaves no part of a copy that fails", () => {
    const dir = tempDir("kestrel-private-");
    const from = join(dir, "from");
    writeFileSync(from, "content");
    vi.mocked(writeSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    });
    expect(() => copyPrivateFile(from, join(dir, "to"))).toThrow("ENOSPC");
    expect(existsSync(join(dir, "to"))).toBe(false);
  });

  it("neither opens nor changes a file that exists and does not throw where it cannot create one", () => {
    const dir = tempDir("kestrel-private-");
    const file = join(dir, "kept");
    writeFileSync(file, "kept");
    chmodSync(file, 0o644);
    createPrivateFile(file);
    createPrivateFile(join(dir, "missing", "file"));
    expect(mode(file)).toBe(0o644);
    expect(readFileSync(file, "utf8")).toBe("kept");
  });

  it("creates no database for a URI that must not create one", () => {
    const file = join(tempDir("kestrel-private-"), "absent.db");
    createDatabaseFile(`file:${file}?mode=ro`);
    createDatabaseFile(`file:${file}?mode=rw`);
    createDatabaseFile(":memory:");
    expect(existsSync(file)).toBe(false);
  });

  it("leaves no copy behind where closing it fails", async () => {
    const dir = tempDir("kestrel-private-");
    const from = join(dir, "from");
    const to = join(dir, "to");
    writeFileSync(from, "content");
    const actual = (await vi.importActual<typeof Fs>("node:fs")).closeSync;
    vi.mocked(closeSync).mockImplementationOnce((fd) => {
      actual(fd);
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    expect(() => copyPrivateFile(from, to)).toThrow("EIO");
    expect(existsSync(to)).toBe(false);
  });
});
