import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { err, ok } from "@michaelthielemann/kestrel/result";
import { checksumKey, createBackupBlobstore, exists, type Config } from "./impl.ts";
import { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "a-signing-key-of-at-least-thirty-two-characters";
const OTHER_KEY = "another-signing-key-of-at-least-thirty-two-characters";
const BACKUP = "backups/kestrel.db";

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
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const readJson = (data: Uint8Array | undefined): Record<string, unknown> =>
  boundaryCast<Record<string, unknown>>(JSON.parse(new TextDecoder().decode(data ?? new Uint8Array())), "json");
const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function backedUp(signingKey: string | undefined, versions = 2) {
  const dir = tempDir("kestrel-backup-signature-");
  dirs.push(dir);
  const blobs = store();
  const source = join(dir, "source.db");
  await writeFile(source, "the backed up content");
  const signed = signingKey === undefined ? {} : { signingKey };
  expectOk(
    await createBackupBlobstore(
      { file: source, key: BACKUP, restoreOnStart: true, versions, ...signed },
      blobs,
    ).backup(),
  );
  const restoring = (config: Partial<Config> = {}, logger?: Logger) =>
    createBackupBlobstore(
      { file: join(dir, "restored.db"), key: BACKUP, restoreOnStart: true, versions, ...config },
      blobs,
      Date.now,
      logger,
    );
  return { dir, blobs, restoring, restored: join(dir, "restored.db") };
}

describe("backup/blobstore signatures", () => {
  it("signs the checksum of the backup and of its version with signingKey, and restores what it signed", async () => {
    const b = await backedUp(KEY);
    const sums = [...b.blobs.blobs.keys()].filter((key) => key.startsWith(`${BACKUP}-sha256`));
    expect(sums).toHaveLength(2);
    for (const key of sums) expect(typeof readJson(b.blobs.blobs.get(key)).hmac, key).toBe("string");
    expect(await b.restoring({ signingKey: KEY }).restoreWhenMissing()).toMatchObject({ restored: true });
    expect(await readFile(b.restored, "utf8")).toBe("the backed up content");
  });

  it("refuses a backup changed together with its SHA-256 by someone without the key, and its versions too", async () => {
    const b = await backedUp(KEY);
    const forged = new TextEncoder().encode("forged content");
    for (const key of [...b.blobs.blobs.keys()].filter((k) => k === BACKUP || /^backups\/kestrel\.db\.\d/.test(k))) {
      b.blobs.blobs.set(key, forged);
      const sum = checksumKey(BACKUP, key);
      b.blobs.blobs.set(
        sum,
        new TextEncoder().encode(
          JSON.stringify({ ...readJson(b.blobs.blobs.get(sum)), sha256: sha256(forged), size: forged.byteLength }),
        ),
      );
    }
    const error = expectErr(await b.restoring({ signingKey: KEY }).prepareRestore(), "CONFLICT");
    expect(error.message).toContain("carries a signature that does not match the signing key");
    expect(error.details).toEqual({ key: BACKUP, checksumKey: checksumKey(BACKUP, BACKUP), signature: "mismatch" });
    await expect(b.restoring({ signingKey: KEY }).restoreWhenMissing()).rejects.toThrow(
      "does not match the signing key",
    );
    expect(await exists(b.restored)).toBe(false);
  });

  it("refuses a backup whose checksum carries no signature", async () => {
    const b = await backedUp(undefined);
    const error = expectErr(await b.restoring({ signingKey: KEY }).prepareRestore(), "CONFLICT");
    expect(error.message).toContain(`${checksumKey(BACKUP, BACKUP)}, the checksum of ${BACKUP}, carries no signature`);
    expect(error.details).toEqual({ key: BACKUP, checksumKey: checksumKey(BACKUP, BACKUP), signature: "missing" });
  });

  it("refuses a version whose checksum was signed for another version", async () => {
    const b = await backedUp(KEY, 3);
    const backup = createBackupBlobstore(
      { file: join(b.dir, "source.db"), key: BACKUP, restoreOnStart: true, versions: 3, signingKey: KEY },
      b.blobs,
      () => Date.UTC(2030, 0, 1),
    );
    await writeFile(join(b.dir, "source.db"), "a newer content");
    expectOk(await backup.backup());
    const [newer, older] = expectOk(await backup.versions());
    if (newer === undefined || older === undefined) throw new Error("two versions expected");
    b.blobs.blobs.set(older, b.blobs.blobs.get(newer) ?? new Uint8Array());
    b.blobs.blobs.set(checksumKey(BACKUP, older), b.blobs.blobs.get(checksumKey(BACKUP, newer)) ?? new Uint8Array());
    expect(expectErr(await b.restoring({ signingKey: KEY }).prepareRestore(older), "CONFLICT").details?.signature).toBe(
      "mismatch",
    );
  });

  it("with requireSignatures: false, restores a backup signed with another key and logs a warning", async () => {
    const b = await backedUp(OTHER_KEY);
    const warnings: string[] = [];
    const logger: Logger = {
      step: () => {},
      info: () => {},
      warn: (message) => warnings.push(message),
      error: () => {},
    };
    expect(await b.restoring({ signingKey: KEY, requireSignatures: false }, logger).restoreWhenMissing()).toMatchObject(
      { restored: true },
    );
    expect(warnings).toEqual([expect.stringContaining("carries no signature of signingKey")]);
  });

  it("without a key, writes checksums without a signature and restores signed backups as before", async () => {
    const plain = await backedUp(undefined);
    expect(Object.keys(readJson(plain.blobs.blobs.get(checksumKey(BACKUP, BACKUP)))).sort()).toEqual([
      "sha256",
      "size",
    ]);
    expectOk(await plain.restoring().prepareRestore());
    const signed = await backedUp(KEY);
    expect(await signed.restoring().restoreWhenMissing()).toMatchObject({ restored: true });
  });

  it("takes signingKey as a secret of at least 32 characters and requires signatures by default", () => {
    const base = { file: "db.sqlite", source: "snapshot.sqlite", key: BACKUP };
    expect(configSchema.safeParse({ ...base, signingKey: "short" }).success).toBe(false);
    expect(configSchema.parse({ ...base, signingKey: KEY }).requireSignatures).toBe(true);
    expect(configSchema.shape.signingKey.description).toBe("secret");
  });
});
