import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyPrivateFile, createDatabaseFile, createPrivateFile } from "./private-file.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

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
});
