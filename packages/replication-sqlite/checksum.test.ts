import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { checksumDocument, checksumKey, createReplicationSqlite, restoreFromBlobs, type Replication } from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

function store(): Blobstore & { blobs: Map<string, Uint8Array>; failPut(match: (key: string) => boolean): void } {
  const blobs = new Map<string, Uint8Array>();
  let failing: ((key: string) => boolean) | null = null;
  return {
    blobs,
    failPut(match) {
      failing = match;
    },
    async put(key, data) {
      if (failing?.(key)) {
        failing = null;
        return err(failure("TRANSIENT", `injected failure of put ${key}`));
      }
      blobs.set(key, new Uint8Array(data));
      return ok();
    },
    async get(key) {
      const blob = blobs.get(key);
      return ok(blob ? new Uint8Array(blob) : null);
    },
    async remove(key) {
      blobs.delete(key);
      return ok();
    },
    async move() {
      return err(failure("TRANSIENT", "not needed"));
    },
    async list(prefix) {
      return ok(
        [...blobs].filter(([key]) => key.startsWith(prefix)).map(([key, data]) => ({ key, size: data.byteLength })),
      );
    },
  };
}

const dirs: string[] = [];
const open: Replication[] = [];
afterEach(() => {
  for (const replication of open.splice(0)) replication.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(): string {
  const dir = tempDir("kestrel-repl-checksum-");
  dirs.push(dir);
  return dir;
}

function live(
  blobs = store(),
  clock = { at: Date.UTC(2026, 0, 1) },
  retention: { snapshotSeconds: number; retentionSeconds: number } = {
    snapshotSeconds: 24 * 3600,
    retentionSeconds: 48 * 3600,
  },
) {
  const dir = freshDir();
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const repl = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      restoreOnStart: false,
      ...retention,
    },
    blobs,
    () => clock.at,
  );
  open.push(repl);
  const insert = (n: number): void => {
    for (let i = 0; i < n; i++) app.prepare("INSERT INTO t (v) VALUES (?)").run(`row-${i}`);
  };
  return { dir, app, blobs, repl, insert, clock };
}

const isObject = (key: string): boolean => /\/(snapshot\.db|wal\/[^/]+\.wal)$/.test(key);
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const readJson = (data: Uint8Array | undefined): unknown =>
  data === undefined ? undefined : JSON.parse(new TextDecoder().decode(data));

function rows(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
  } finally {
    db.close();
  }
}

async function replicaWithSegments() {
  const l = live();
  l.insert(3);
  expectOk(await l.repl.sync());
  l.clock.at += 30_000;
  l.insert(2);
  expectOk(await l.repl.sync());
  const keys = [...l.blobs.blobs.keys()].filter(isObject).sort();
  return {
    ...l,
    snapshot: keys.find((key) => key.endsWith("/snapshot.db")) ?? "",
    segments: keys.filter((key) => key.endsWith(".wal")),
  };
}

describe("replication/sqlite checksums", () => {
  it("writes a checksum next to every snapshot and WAL segment it ships, which the listing does not read as a point", async () => {
    const l = await replicaWithSegments();
    expect(l.segments.length).toBeGreaterThan(0);
    for (const key of [l.snapshot, ...l.segments]) {
      const data = l.blobs.blobs.get(key) ?? new Uint8Array();
      expect(readJson(l.blobs.blobs.get(checksumKey(key))), key).toEqual({
        sha256: sha256(data),
        size: data.byteLength,
      });
    }
    expect(
      expectOk(await l.repl.points())
        .map((point) => point.key)
        .sort(),
    ).toEqual([l.snapshot, ...l.segments].sort());
  });

  it("restores a replica this release wrote, checking every object", async () => {
    const l = await replicaWithSegments();
    const out = join(l.dir, "restored.db");
    const restored = expectOk(await restoreFromBlobs(l.blobs, "replica/", {}, out));
    expect(restored.unverified).toEqual([]);
    expect(rows(out)).toBe(5);
  });

  it("refuses a snapshot that does not match its checksum and writes no file", async () => {
    const l = await replicaWithSegments();
    const data = l.blobs.blobs.get(l.snapshot) ?? new Uint8Array();
    l.blobs.blobs.set(l.snapshot, data.subarray(0, data.byteLength - 1));
    const out = join(l.dir, "restored.db");
    const error = expectErr(await restoreFromBlobs(l.blobs, "replica/", {}, out), "CONFLICT");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(`${l.snapshot} does not match its checksum ${l.snapshot}.sha256`);
    expect(error.details).toEqual({ key: l.snapshot, checksumKey: checksumKey(l.snapshot) });
    expect(readdirSync(l.dir).filter((name) => name.startsWith("restored"))).toEqual([]);
  });

  it("refuses a WAL segment that does not match its checksum and writes no file", async () => {
    const l = await replicaWithSegments();
    const segment = l.segments.at(-1) ?? "";
    const data = new Uint8Array(l.blobs.blobs.get(segment) ?? new Uint8Array());
    data[data.byteLength - 1] = (data[data.byteLength - 1] ?? 0) ^ 0xff;
    l.blobs.blobs.set(segment, data);
    const out = join(l.dir, "restored.db");
    expect(expectErr(await restoreFromBlobs(l.blobs, "replica/", {}, out), "CONFLICT").message).toContain(
      `${segment} does not match its checksum`,
    );
    expect(existsSync(out)).toBe(false);
    expect(existsSync(`${out}.part`)).toBe(false);
  });

  it("refuses a checksum it cannot read", async () => {
    const l = await replicaWithSegments();
    l.blobs.blobs.set(checksumKey(l.snapshot), new TextEncoder().encode("{"));
    expect(
      expectErr(await restoreFromBlobs(l.blobs, "replica/", {}, join(l.dir, "restored.db")), "CONFLICT").message,
    ).toContain(`${l.snapshot}.sha256, the checksum of ${l.snapshot}, cannot be read`);
  });

  it("answers TRANSIENT, and writes no file, when the snapshot read first does not match but the snapshot and checksum read again do", async () => {
    const l = await replicaWithSegments();
    let reads = 0;
    const racing: Blobstore = {
      ...l.blobs,
      get: async (key) => (key === l.snapshot && reads++ === 0 ? ok(new Uint8Array([1, 2, 3])) : l.blobs.get(key)),
    };
    const out = join(l.dir, "restored.db");
    expect(expectErr(await restoreFromBlobs(racing, "replica/", {}, out), "TRANSIENT").message).toContain(
      "changed while it was read",
    );
    expect(reads).toBe(2);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a snapshot without a checksum, as a release before 6.1 wrote it, and writes no file", async () => {
    const l = await replicaWithSegments();
    for (const key of [...l.blobs.blobs.keys()]) if (key.endsWith(".sha256")) l.blobs.blobs.delete(key);
    const out = join(l.dir, "restored.db");
    const error = expectErr(await restoreFromBlobs(l.blobs, "replica/", {}, out), "CONFLICT");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain(`${l.snapshot} has no checksum ${l.snapshot}.sha256, so it is not restored`);
    expect(error.details).toEqual({ key: l.snapshot, checksumKey: checksumKey(l.snapshot), missing: true });
    expect(readdirSync(l.dir).filter((name) => name.startsWith("restored"))).toEqual([]);
  });

  it("restores objects without a checksum, as an older release wrote them, with acceptMissingChecksums and names them", async () => {
    const l = await replicaWithSegments();
    for (const key of [...l.blobs.blobs.keys()]) if (key.endsWith(".sha256")) l.blobs.blobs.delete(key);
    const out = join(l.dir, "restored.db");
    const restored = expectOk(
      await restoreFromBlobs(l.blobs, "replica/", {}, out, undefined, undefined, { acceptMissingChecksums: true }),
    );
    expect(restored.unverified).toEqual([l.snapshot, ...l.segments].sort());
    expect(rows(out)).toBe(5);
  });

  it("refuses a WAL segment without a checksum and names the remedy for the last segment of a generation", async () => {
    const l = await replicaWithSegments();
    const segment = l.segments.at(-1) ?? "";
    l.blobs.blobs.delete(checksumKey(segment));
    const out = join(l.dir, "restored.db");
    const error = expectErr(await restoreFromBlobs(l.blobs, "replica/", {}, out), "CONFLICT");
    expect(error.message).toContain(`${segment} has no checksum`);
    expect(error.message).toContain(
      `when ${segment} is the last segment of its generation, moving it out of the replica restores the generation without it`,
    );
    expect(error.message).toContain("drops the transactions that segment committed");
    expect(error.message).toContain("kestrel restore --at");
    expect(existsSync(out)).toBe(false);
    l.blobs.blobs.delete(segment);
    expectOk(await restoreFromBlobs(l.blobs, "replica/", {}, out));
    expect(existsSync(out)).toBe(true);
  });

  it("restores an object whose checksum appears between its first and second read", async () => {
    const l = await replicaWithSegments();
    const sum = l.blobs.blobs.get(checksumKey(l.snapshot)) ?? new Uint8Array();
    l.blobs.blobs.delete(checksumKey(l.snapshot));
    const sums: string[] = [];
    const late: Blobstore = {
      ...l.blobs,
      get: async (key) => {
        if (key === checksumKey(l.snapshot) && sums.push(key) === 2) l.blobs.blobs.set(key, sum);
        return l.blobs.get(key);
      },
    };
    const out = join(l.dir, "restored.db");
    expectOk(await restoreFromBlobs(late, "replica/", {}, out));
    expect(sums).toHaveLength(2);
    expect(rows(out)).toBe(5);
  });

  it("ships no segment whose checksum upload failed, and ships it with its checksum at the next sync", async () => {
    const l = live();
    l.insert(3);
    expectOk(await l.repl.sync());
    l.clock.at += 30_000;
    l.insert(2);
    l.blobs.failPut((key) => key.endsWith(".wal.sha256"));
    const segments = (): string[] => [...l.blobs.blobs.keys()].filter((key) => key.endsWith(".wal")).sort();
    const before = segments();
    expectErr(await l.repl.sync(), "TRANSIENT");
    expect(segments()).toEqual(before);
    l.clock.at += 30_000;
    expectOk(await l.repl.sync());
    const segment = segments().at(-1) ?? "";
    expect(before).not.toContain(segment);
    expectOk(await restoreFromBlobs(l.blobs, "replica/", {}, join(l.dir, "restored.db")));
    expect(rows(join(l.dir, "restored.db"))).toBe(5);
    const data = l.blobs.blobs.get(segment) ?? new Uint8Array();
    expect(readJson(l.blobs.blobs.get(checksumKey(segment)))).toEqual({ sha256: sha256(data), size: data.byteLength });
  });

  it("removes the checksums of the generations it prunes", async () => {
    const l = live(store(), { at: Date.UTC(2026, 0, 1) }, { snapshotSeconds: 3600, retentionSeconds: 7200 });
    l.insert(1);
    const first = expectOk(await l.repl.sync()).generation;
    l.clock.at += 3600_000 + 1;
    l.insert(1);
    expectOk(await l.repl.sync());
    l.clock.at += 4 * 3600_000;
    l.insert(1);
    expect(expectOk(await l.repl.sync()).pruned).toBeGreaterThan(0);
    expect([...l.blobs.blobs.keys()].filter((key) => key.includes(`/${first}/`))).toEqual([]);
    for (const key of [...l.blobs.blobs.keys()].filter((name) => name.endsWith(".sha256")))
      expect(l.blobs.blobs.has(key.slice(0, -".sha256".length)), key).toBe(true);
  });
});

const stamp = (ms: number): string =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
const orderKey = (ms: number): string => ms.toString(16).padStart(12, "0");

function image(rowCount: number): Uint8Array {
  const file = join(freshDir(), "image.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  for (let i = 0; i < rowCount; i++) db.prepare("INSERT INTO t (v) VALUES (?)").run(`placed-${i}`);
  db.close();
  return new Uint8Array(readFileSync(file));
}

function placeSnapshot(blobs: ReturnType<typeof store>, generation: string, data: Uint8Array): void {
  const key = `replica/gen/${generation}/snapshot.db`;
  blobs.blobs.set(key, data);
  blobs.blobs.set(checksumKey(key), checksumDocument(data));
}

function deps(blobs: Blobstore, logger: Logger = silentLogger): Deps {
  return {
    get: <T>(contract: Contract<T>): T => {
      if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(blobs, "host");
    },
    find: <T>(): T | undefined => undefined,
    logger,
    root: freshDir(),
    eventTriggers: [],
  };
}

async function start(file: string, blobs: Blobstore, logger?: Logger): Promise<Replication> {
  const instance = boundaryCast<Replication>(
    await module.setup(configSchema.parse({ siteId: "test-site", file, restoreOnStart: true }), deps(blobs, logger)),
    "host",
  );
  open.push(instance);
  return instance;
}

describe("replication/sqlite start restore", () => {
  it("refuses to restore from a generation whose snapshot is stamped more than 5 minutes ahead, before it writes any file", async () => {
    const blobs = store();
    const ahead = Math.ceil((Date.now() + 10 * 60_000) / 1000) * 1000;
    const generation = stamp(ahead);
    placeSnapshot(blobs, generation, image(2));
    const dir = freshDir();
    const file = join(dir, "live.db");
    blobs.blobs.set("replica/replica.json", new TextEncoder().encode(JSON.stringify({ siteId: "test-site" })));
    const writes = blobs.blobs.size;
    await expect(start(file, blobs)).rejects.toThrow(
      `refusing to restore ${file} from generation ${generation}: its snapshot replica/gen/${generation}/snapshot.db is stamped ${new Date(ahead).toISOString()}, more than 5 minutes after this machine's time`,
    );
    await expect(start(file, blobs)).rejects.toThrow(
      `move replica/gen/${generation}/ out of replica/gen/ to start from the generation before it`,
    );
    expect(readdirSync(dir).filter((name) => name.startsWith("live.db") && !name.endsWith(".lock"))).toEqual([]);
    expect(blobs.blobs.size).toBe(writes);
  });

  it("restores from the generation before one stamped ahead once that generation is moved out of the replica", async () => {
    const blobs = store();
    placeSnapshot(blobs, stamp(Math.floor((Date.now() - 60_000) / 1000) * 1000), image(1));
    const ahead = stamp(Math.ceil((Date.now() + 10 * 60_000) / 1000) * 1000);
    placeSnapshot(blobs, ahead, image(2));
    const file = join(freshDir(), "live.db");
    await expect(start(file, blobs)).rejects.toThrow(`from generation ${ahead}`);
    for (const key of [...blobs.blobs.keys()]) if (key.includes(`/${ahead}/`)) blobs.blobs.delete(key);
    await start(file, blobs);
    expect(rows(file)).toBe(1);
  });

  it("restores a generation stamped within 5 minutes", async () => {
    const blobs = store();
    placeSnapshot(blobs, stamp(Math.floor((Date.now() + 60_000) / 1000) * 1000), image(1));
    const file = join(freshDir(), "live.db");
    await start(file, blobs);
    expect(rows(file)).toBe(1);
  });

  it("restores a generation named after one stamped ahead whose snapshot was taken now", async () => {
    const blobs = store();
    const named = Math.ceil((Date.now() + 10 * 60_000) / 1000) * 1000;
    const taken = Date.now() - 1000;
    const generation = `${stamp(named)}-${orderKey(named)}${orderKey(taken)}${"ab".repeat(10)}`;
    placeSnapshot(blobs, generation, image(2));
    const file = join(freshDir(), "live.db");
    await start(file, blobs);
    expect(rows(file)).toBe(2);
  });

  it("refuses a snapshot that does not match its checksum and leaves no file", async () => {
    const l = await replicaWithSegments();
    const data = l.blobs.blobs.get(l.snapshot) ?? new Uint8Array();
    l.blobs.blobs.set(l.snapshot, data.subarray(0, data.byteLength - 1));
    const dir = freshDir();
    await expect(start(join(dir, "live.db"), l.blobs)).rejects.toThrow("does not match its checksum");
    expect(readdirSync(dir).filter((name) => name.startsWith("live.db") && !name.endsWith(".lock"))).toEqual([]);
  });

  it("refuses to start from a snapshot without a checksum, as a release before 6.1 wrote it, and leaves no file", async () => {
    const blobs = store();
    const generation = stamp(Math.floor((Date.now() - 60_000) / 1000) * 1000);
    blobs.blobs.set(`replica/gen/${generation}/snapshot.db`, image(1));
    const dir = freshDir();
    await expect(start(join(dir, "live.db"), blobs)).rejects.toThrow(
      `replica/gen/${generation}/snapshot.db has no checksum`,
    );
    expect(readdirSync(dir).filter((name) => name.startsWith("live.db") && !name.endsWith(".lock"))).toEqual([]);
  });

  it("names, when the start refuses an object without a checksum, the update of kestrel-ops and a snapshot under 6.1, and nothing that needs a running app", async () => {
    const blobs = store();
    const generation = stamp(Math.floor((Date.now() - 60_000) / 1000) * 1000);
    blobs.blobs.set(`replica/gen/${generation}/snapshot.db`, image(1));
    const message = await start(join(freshDir(), "live.db"), blobs).then(
      () => "",
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(message).toContain("let the update of kestrel-ops");
    expect(message).toContain("start this project on 6.1 once and call replication.snapshot there");
    expect(message).not.toContain("Restore another generation or point in time");
  });

  it("warns, when the start refuses the last WAL segment without a checksum, that moving it out drops its transactions", async () => {
    const l = await replicaWithSegments();
    const segment = l.segments.at(-1) ?? "";
    l.blobs.blobs.delete(checksumKey(segment));
    const message = await start(join(freshDir(), "live.db"), l.blobs).then(
      () => "",
      (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
    );
    expect(message).toContain("drops the transactions that segment committed");
    expect(message).toContain("kestrel restore --at");
  });
});
