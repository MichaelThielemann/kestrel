import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import {
  checksumDocument,
  checksumKey,
  createReplicationSqlite,
  restoreFromBlobs,
  type Replication,
  type Signing,
} from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "a-signing-key-of-at-least-thirty-two-characters";
const OTHER_KEY = "another-signing-key-of-at-least-thirty-two-characters";

function store(): Blobstore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(key, data) {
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

const isObject = (key: string): boolean => /\/(snapshot\.db|wal\/[^/]+\.wal)$/.test(key);
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const readJson = (data: Uint8Array | undefined): Record<string, unknown> =>
  boundaryCast<Record<string, unknown>>(JSON.parse(new TextDecoder().decode(data ?? new Uint8Array())), "json");
const signing = (key = KEY, prefix = "replica/"): Signing => ({ key, prefix });

function rows(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return boundaryCast<{ n: number }>(db.prepare("SELECT count(*) AS n FROM t").get(), "host").n;
  } finally {
    db.close();
  }
}

async function replica(signingKey: string | undefined) {
  const dir = tempDir("kestrel-repl-signature-");
  dirs.push(dir);
  const file = join(dir, "live.db");
  const app = new DatabaseSync(file);
  app.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const clock = { at: Date.UTC(2026, 0, 1) };
  const blobs = store();
  const repl = createReplicationSqlite(
    {
      file,
      prefix: "replica/",
      checkpointBytes: 4 * 1024 * 1024,
      checkpointSeconds: 300,
      snapshotSeconds: 24 * 3600,
      retentionSeconds: 48 * 3600,
      restoreOnStart: false,
      ...(signingKey === undefined ? {} : { signingKey }),
    },
    blobs,
    () => clock.at,
  );
  open.push(repl);
  const insert = (n: number): void => {
    for (let i = 0; i < n; i++) app.prepare("INSERT INTO t (v) VALUES (?)").run(`row-${i}`);
  };
  insert(3);
  expectOk(await repl.sync());
  clock.at += 30_000;
  insert(2);
  expectOk(await repl.sync());
  app.close();
  const keys = [...blobs.blobs.keys()].filter(isObject).sort();
  return {
    dir,
    blobs,
    snapshot: keys.find((key) => key.endsWith("/snapshot.db")) ?? "",
    segments: keys.filter((key) => key.endsWith(".wal")),
  };
}

describe("replication/sqlite signatures", () => {
  it("signs the checksum of every snapshot and segment with signingKey, and restores what it signed", async () => {
    const r = await replica(KEY);
    expect(r.segments.length).toBeGreaterThan(0);
    for (const key of [r.snapshot, ...r.segments])
      expect(typeof readJson(r.blobs.blobs.get(checksumKey(key))).hmac, key).toBe("string");
    const out = join(r.dir, "restored.db");
    const restored = expectOk(
      await restoreFromBlobs(r.blobs, "replica/", {}, out, undefined, undefined, { signing: signing() }),
    );
    expect(restored.unsigned).toEqual([]);
    expect(rows(out)).toBe(5);
  });

  it("refuses a segment changed together with its SHA-256 by someone without the key", async () => {
    const r = await replica(KEY);
    const segment = r.segments.at(-1) ?? "";
    const data = new Uint8Array(r.blobs.blobs.get(segment) ?? new Uint8Array());
    data[data.byteLength - 1] = (data[data.byteLength - 1] ?? 0) ^ 0xff;
    r.blobs.blobs.set(segment, data);
    const stored = readJson(r.blobs.blobs.get(checksumKey(segment)));
    r.blobs.blobs.set(
      checksumKey(segment),
      new TextEncoder().encode(JSON.stringify({ ...stored, sha256: sha256(data) })),
    );
    const out = join(r.dir, "restored.db");
    const error = expectErr(
      await restoreFromBlobs(r.blobs, "replica/", {}, out, undefined, undefined, { signing: signing() }),
      "CONFLICT",
    );
    expect(error.message).toContain("carries a signature that does not match the signing key");
    expect(error.details).toEqual({ key: segment, checksumKey: checksumKey(segment), signature: "mismatch" });
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a snapshot whose checksum carries no signature, also with acceptMissingChecksums", async () => {
    const r = await replica(undefined);
    const out = join(r.dir, "restored.db");
    const error = expectErr(
      await restoreFromBlobs(r.blobs, "replica/", {}, out, undefined, undefined, {
        signing: signing(),
        acceptMissingChecksums: true,
      }),
      "CONFLICT",
    );
    expect(error.message).toContain(`${r.snapshot}.sha256, the checksum of ${r.snapshot}, carries no signature`);
    expect(error.details).toEqual({ key: r.snapshot, checksumKey: checksumKey(r.snapshot), signature: "missing" });
    r.blobs.blobs.delete(checksumKey(r.snapshot));
    expect(
      expectErr(
        await restoreFromBlobs(r.blobs, "replica/", {}, out, undefined, undefined, {
          signing: signing(),
          acceptMissingChecksums: true,
        }),
        "CONFLICT",
      ).details,
    ).toEqual({ key: r.snapshot, checksumKey: checksumKey(r.snapshot), missing: true });
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a segment signed for another place in the replica", async () => {
    const r = await replica(KEY);
    const segment = r.segments.at(-1) ?? "";
    r.blobs.blobs.set(
      checksumKey(segment),
      checksumDocument(r.blobs.blobs.get(segment) ?? new Uint8Array(), {
        signing: signing(),
        key: segment.replace(/\/gen\/[^/]+\//, "/gen/20250101T000000Z/"),
      }),
    );
    expect(
      expectErr(
        await restoreFromBlobs(r.blobs, "replica/", {}, join(r.dir, "restored.db"), undefined, undefined, {
          signing: signing(),
        }),
        "CONFLICT",
      ).details?.signature,
    ).toBe("mismatch");
  });

  it("keeps its signatures when the replica is copied under another prefix", async () => {
    const r = await replica(KEY);
    for (const [key, data] of [...r.blobs.blobs]) r.blobs.blobs.set(`moved/${key.slice("replica/".length)}`, data);
    const out = join(r.dir, "restored.db");
    expectOk(
      await restoreFromBlobs(r.blobs, "moved/", {}, out, undefined, undefined, { signing: signing(KEY, "moved/") }),
    );
    expect(rows(out)).toBe(5);
  });

  it("with require: false, restores objects without a signature or signed with another key and names them", async () => {
    const r = await replica(OTHER_KEY);
    const out = join(r.dir, "restored.db");
    const restored = expectOk(
      await restoreFromBlobs(r.blobs, "replica/", {}, out, undefined, undefined, {
        signing: { ...signing(), require: false },
      }),
    );
    expect(restored.unsigned).toEqual([r.snapshot, ...r.segments].sort());
    expect(rows(out)).toBe(5);
  });

  it("with require: false, still refuses an object that does not match its SHA-256", async () => {
    const r = await replica(undefined);
    const data = r.blobs.blobs.get(r.snapshot) ?? new Uint8Array();
    r.blobs.blobs.set(r.snapshot, data.subarray(0, data.byteLength - 1));
    expect(
      expectErr(
        await restoreFromBlobs(r.blobs, "replica/", {}, join(r.dir, "restored.db"), undefined, undefined, {
          signing: { ...signing(), require: false },
        }),
        "CONFLICT",
      ).message,
    ).toContain("does not match its checksum");
  });

  it("without a key, writes checksums without a signature and restores signed and unsigned replicas alike", async () => {
    const plain = await replica(undefined);
    expect(Object.keys(readJson(plain.blobs.blobs.get(checksumKey(plain.snapshot)))).sort()).toEqual([
      "sha256",
      "size",
    ]);
    expect(
      expectOk(await restoreFromBlobs(plain.blobs, "replica/", {}, join(plain.dir, "restored.db"))).unsigned,
    ).toEqual([]);
    const signed = await replica(KEY);
    expectOk(await restoreFromBlobs(signed.blobs, "replica/", {}, join(signed.dir, "restored.db")));
  });

  it("takes signingKey as a secret of at least 32 characters and requires signatures by default", () => {
    expect(configSchema.safeParse({ file: "db.sqlite", signingKey: "short" }).success).toBe(false);
    const parsed = configSchema.parse({ siteId: "test-site", file: "db.sqlite", signingKey: KEY });
    expect(parsed.requireSignatures).toBe(true);
    expect(configSchema.shape.signingKey.description).toBe("secret");
  });

  it("refuses to start from a replica without signatures and, with requireSignatures: false, starts from it with a warning", async () => {
    const r = await replica(undefined);
    const file = join(r.dir, "started.db");
    const warnings: string[] = [];
    const logger: Logger = {
      step: () => {},
      info: () => {},
      warn: (message) => warnings.push(message),
      error: () => {},
    };
    const deps: Deps = {
      get: <T>(contract: Contract<T>): T => {
        if (contract.name !== BLOBSTORE.name) throw new Error(`no provider for "${contract.name}"`);
        return boundaryCast<T>(r.blobs, "host");
      },
      find: <T>(): T | undefined => undefined,
      logger,
      root: r.dir,
      eventTriggers: [],
    };
    await expect(
      module.setup(configSchema.parse({ siteId: "test-site", file, signingKey: KEY }), deps),
    ).rejects.toThrow("carries no signature");
    expect(existsSync(file)).toBe(false);
    const instance = boundaryCast<Replication>(
      await module.setup(
        configSchema.parse({ siteId: "test-site", file, signingKey: KEY, requireSignatures: false }),
        deps,
      ),
      "host",
    );
    open.push(instance);
    expect(rows(file)).toBe(5);
    expect(warnings.some((message) => message.includes("no signature of signingKey"))).toBe(true);
    expectOk(await instance.sync());
    expect(
      readJson(
        r.blobs.blobs.get(
          checksumKey(
            [...r.blobs.blobs.keys()]
              .filter((key) => key.endsWith("/snapshot.db"))
              .sort()
              .at(-1) ?? "",
          ),
        ),
      ).hmac,
    ).toEqual(expect.any(String));
  });
});
