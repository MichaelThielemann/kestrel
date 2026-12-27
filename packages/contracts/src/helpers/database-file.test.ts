import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabaseFile, type DatabaseFileReader } from "./database-file.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function databaseFile(content: string): string {
  const dir = tempDir("kestrel-database-file-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  writeFileSync(file, content);
  return file;
}

async function opened(file: string): Promise<DatabaseFileReader> {
  const reader = await openDatabaseFile(file);
  if (reader === null) throw new Error(`${file} is missing`);
  return reader;
}

async function textOf(reader: DatabaseFileReader): Promise<string> {
  const bytes = new Uint8Array(16);
  const { bytesRead } = await reader.handle.read(bytes, 0, bytes.byteLength, 0);
  return new TextDecoder().decode(bytes.subarray(0, bytesRead));
}

describe("openDatabaseFile", () => {
  it("answers null for a missing file", async () => {
    expect(await openDatabaseFile(`${databaseFile("x")}-missing`)).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "keeps one open handle per file, however often it is read and released",
    async () => {
      const file = databaseFile("first");
      const readers = await Promise.all([opened(file), opened(file), opened(file)]);
      const fds = new Set(readers.map((reader) => reader.handle.fd));
      for (const reader of readers) await reader.release();
      const later = await opened(file);
      fds.add(later.handle.fd);
      expect(fds.size).toBe(1);
      expect(await textOf(later)).toBe("first");
    },
  );

  it.skipIf(process.platform === "win32")(
    "closes the handle of an unlinked file on the next call and keeps the one of a renamed file",
    async () => {
      const replaced = databaseFile("old");
      const kept = databaseFile("moved");
      const old = await opened(replaced);
      const moved = await opened(kept);
      renameSync(kept, `${kept}.aside`);
      writeFileSync(`${replaced}.next`, "new");
      renameSync(`${replaced}.next`, replaced);
      await old.release();
      expect(await textOf(await opened(replaced))).toBe("new");
      expect(old.handle.fd).toBe(-1);
      expect(moved.handle.fd).toBeGreaterThan(0);
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps the handle of an unlinked file until every reader gave it back",
    async () => {
      const file = databaseFile("gone");
      const [first, second] = [await opened(file), await opened(file)];
      rmSync(file);
      await first.release();
      await first.release();
      await openDatabaseFile(file);
      expect(await textOf(second)).toBe("gone");
      await second.release();
      await openDatabaseFile(file);
      expect(second.handle.fd).toBe(-1);
    },
  );

  it("closes the handle on release where closing drops no locks", async () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const reader = await opened(databaseFile("first"));
      await reader.release();
      expect(reader.handle.fd).toBe(-1);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });
});
