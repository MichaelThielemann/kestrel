import { chmodSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type * as Fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { ok } from "@michaelthielemann/kestrel/result";
import { createReplicationSqlite, restoreFromBlobs, type Replication } from "./impl.ts";
import { moveInto } from "./lossNote.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});

let umask = 0;
beforeAll(() => {
  umask = process.umask(0o022);
});
afterAll(() => {
  process.umask(umask);
});
const open: Replication[] = [];
afterEach(() => {
  for (const r of open.splice(0)) r.close();
});

function memoryBlobs(): Blobstore {
  const blobs = new Map<string, Uint8Array>();
  return {
    put: async (key, data) => {
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    get: async (key) => ok(blobs.get(key) ?? null),
    remove: async (key) => {
      blobs.delete(key);
      return ok();
    },
    move: async (from, to) => {
      blobs.set(to, blobs.get(from) ?? new Uint8Array());
      blobs.delete(from);
      return ok();
    },
    list: async (prefix) =>
      ok([...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength }))),
  };
}

const mode = (path: string): number => statSync(path).mode & 0o777;

function replication(file: string, blobs: Blobstore): Replication {
  const config = {
    file,
    prefix: "replica/",
    checkpointBytes: 4 * 1024 * 1024,
    checkpointSeconds: 300,
    snapshotSeconds: 24 * 3600,
    retentionSeconds: 48 * 3600,
    restoreOnStart: true,
  };
  const repl = createReplicationSqlite(config, blobs, Date.now);
  open.push(repl);
  return repl;
}

describe.skipIf(process.platform === "win32")("permissions of the files replication writes", () => {
  it("creates the database of an empty replica for the owner only", () => {
    const dir = tempDir("kestrel-repl-modes-");
    const file = join(dir, "live.db");
    replication(file, memoryBlobs());
    expect(mode(file)).toBe(0o600);
    expect(mode(`${file}-wal`)).toBe(0o600);
  });

  it("writes a restored database for the owner only, also over a part file others can read", async () => {
    const dir = tempDir("kestrel-repl-modes-");
    const file = join(dir, "live.db");
    const blobs = memoryBlobs();
    const repl = replication(file, blobs);
    const app = new DatabaseSync(file);
    app.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    app.close();
    expectOk(await repl.sync());
    const out = join(dir, "out.db");
    writeFileSync(`${out}.part`, "left over");
    chmodSync(`${out}.part`, 0o644);
    expectOk(await restoreFromBlobs(blobs, "replica/", {}, out));
    expect(mode(out)).toBe(0o600);
    chmodSync(file, 0o640);
    const prepared = expectOk(await repl.prepareRestore({}));
    expect(mode(prepared.file)).toBe(0o640);
  });

  it("copies to another file system for the owner only", async () => {
    const actual = (await vi.importActual<typeof Fs>("node:fs")).renameSync;
    const dir = tempDir("kestrel-repl-modes-");
    const from = join(dir, "from.db");
    writeFileSync(from, "content");
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    });
    vi.mocked(renameSync).mockImplementationOnce(actual);
    moveInto(from, join(dir, "to.db"));
    expect(mode(join(dir, "to.db"))).toBe(0o600);
    rmSync(dir, { recursive: true, force: true });
  });
});
