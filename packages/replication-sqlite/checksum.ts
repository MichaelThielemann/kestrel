import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";

/** The key of the checksum of a snapshot or WAL segment: `<key>.sha256`, which no listing of the replica reads as a snapshot or a segment. It holds `{ "sha256": <hex>, "size": <bytes> }`. */
export function checksumKey(key: string): string {
  return `${key}.sha256`;
}

/** The secret that signs the checksums of a replica and that restores check them with. */
export interface Signing {
  /** The secret key of the HMAC (sha256). */
  key: string;
  /** The replica prefix; an object is signed under its key without it, so a replica copied to another prefix keeps its signatures. */
  prefix: string;
  /** `false` restores an object whose signature is missing or made with another key once its sha256 matched, and names it in `unsigned`; default `true` refuses it with `CONFLICT`. */
  require?: boolean | undefined;
}

const signatureOf = (signing: Signing, key: string, sha256: string, size: number): string =>
  createHmac("sha256", signing.key)
    .update(
      `kestrel-replica-object-1\n${key.startsWith(signing.prefix) ? key.slice(signing.prefix.length) : key}\n${sha256}\n${size}`,
    )
    .digest("hex");

/** The content of the checksum of `data`, read from or written to `key`; with `signing` it also holds `hmac`, the signature of the key without the prefix, the sha256 and the size. */
export function checksumDocument(data: Uint8Array, signed?: { signing: Signing; key: string }): Uint8Array {
  const sha256 = createHash("sha256").update(data).digest("hex");
  const hmac = signed === undefined ? {} : { hmac: signatureOf(signed.signing, signed.key, sha256, data.byteLength) };
  return new TextEncoder().encode(JSON.stringify({ sha256, size: data.byteLength, ...hmac }));
}

interface StoredChecksum {
  sha256: string;
  size: number;
  hmac?: string;
}

function readChecksum(data: Uint8Array): StoredChecksum | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(data));
    if (typeof parsed !== "object" || parsed === null || !("sha256" in parsed) || !("size" in parsed)) return null;
    if (typeof parsed.sha256 !== "string" || typeof parsed.size !== "number") return null;
    const hmac: unknown = "hmac" in parsed ? parsed.hmac : undefined;
    return { sha256: parsed.sha256, size: parsed.size, ...(typeof hmac === "string" ? { hmac } : {}) };
  } catch {
    return null;
  }
}

function signedBy(signing: Signing, key: string, stored: StoredChecksum): boolean {
  if (stored.hmac === undefined) return false;
  const expected = Buffer.from(signatureOf(signing, key, stored.sha256, stored.size), "utf8");
  const found = Buffer.from(stored.hmac, "utf8");
  return found.byteLength === expected.byteLength && timingSafeEqual(found, expected);
}

type Comparison =
  | { kind: "match" | "missing" | "unreadable" }
  | { kind: "unsigned"; signed: boolean }
  | { kind: "mismatch"; expected: { sha256: string; size: number }; actual: string };

async function compare(
  blobs: Blobstore,
  key: string,
  data: Uint8Array,
  signing: Signing | undefined,
): Promise<Result<Comparison, BlobstoreError>> {
  const stored = await blobs.get(checksumKey(key));
  if (isErr(stored)) return stored;
  if (stored.value === null) return ok({ kind: "missing" });
  const expected = readChecksum(stored.value);
  if (expected === null) return ok({ kind: "unreadable" });
  const actual = createHash("sha256").update(data).digest("hex");
  if (expected.sha256 !== actual || expected.size !== data.byteLength)
    return ok({ kind: "mismatch", expected, actual });
  if (signing !== undefined && !signedBy(signing, key, expected))
    return ok({ kind: "unsigned", signed: expected.hmac !== undefined });
  return ok({ kind: "match" });
}

/** The errors of {@link verifyChecksum}: `CONFLICT` for an object without a checksum, one that does not match it or, with a required signature, one whose checksum is not signed with the key; `TRANSIENT` for one that changed while it was read, or a failed read. */
export type ChecksumError = KestrelError<"NOT_FOUND" | "TRANSIENT" | "CONFLICT">;

/**
 * Compares `data`, read from `key`, with the checksum stored next to it: `true` when they match. A missing checksum is
 * read once more; still missing, the answer is `CONFLICT`, or `false` with `acceptMissing`, for a replica a release
 * before 6.1 wrote. A
 * checksum that differs or cannot be read is read again together with the object: when the second reads match, or
 * show no checksum, the object changed while it was read and the answer is `TRANSIENT`; otherwise it is `CONFLICT`.
 * Every error names the two keys and carries `details.checksumKey`.
 *
 * With `options.signing`, a matching checksum must also carry the signature of its key, sha256 and size under
 * `signing.key`, and no object passes without a checksum whatever `acceptMissing` says. A signature that is missing or
 * does not match is refused like a checksum that does not match, with `details.signature` set; with `signing.require:
 * false` the object passes and `options.onUnsigned` is called with its key.
 */
export async function verifyChecksum(
  blobs: Blobstore,
  key: string,
  data: Uint8Array,
  options: { acceptMissing?: boolean; signing?: Signing | undefined; onUnsigned?: (key: string) => void } = {},
): Promise<Result<boolean, ChecksumError>> {
  const sumKey = checksumKey(key);
  const details = { key, checksumKey: sumKey };
  const signing = options.signing;
  let first = await compare(blobs, key, data, signing);
  if (isErr(first)) return first;
  if (first.value.kind === "missing") first = await compare(blobs, key, data, signing);
  if (isErr(first)) return first;
  if (first.value.kind === "match") return ok(true);
  if (first.value.kind === "unsigned" && signing?.require === false) {
    options.onUnsigned?.(key);
    return ok(true);
  }
  if (first.value.kind === "missing" && options.acceptMissing === true && signing === undefined) return ok(false);
  if (first.value.kind === "missing")
    return err(
      failure(
        "CONFLICT",
        `replication/sqlite: ${key} has no checksum ${sumKey}, so it is not restored. A release before 6.1 wrote it, the process that uploaded it stopped before it wrote the checksum, or the upload arrived after its process had given it up. Restore another generation or point in time; a replica that a release before 6.1 wrote gets a generation with checksums from replication.snapshot under 6.1${key.endsWith(".wal") ? `; when ${key} is the last segment of its generation, moving it out of the replica restores the generation without it and drops the transactions that segment committed; try kestrel restore --at of kestrel-ops first` : ""}`,
        { details: { ...details, missing: true } },
      ),
    );
  const again = await blobs.get(key);
  if (isErr(again)) return again;
  const second = again.value === null ? null : await compare(blobs, key, again.value, signing);
  if (second !== null && isErr(second)) return second;
  if (second === null || second.value.kind === "match" || second.value.kind === "missing")
    return err(
      failure(
        "TRANSIENT",
        `replication/sqlite: ${key} or its checksum ${sumKey} changed while it was read; restore again`,
        { details },
      ),
    );
  const remedy = "restore another generation or point in time";
  const found = second.value;
  if (found.kind === "unsigned")
    return err(
      failure(
        "CONFLICT",
        `replication/sqlite: ${sumKey}, the checksum of ${key}, ${found.signed ? "carries a signature that does not match the signing key" : "carries no signature"}, so it is not restored: the replica was written without the signing key or with another one, or changed by someone without it. Restore another generation or point in time; while a new key is introduced, set requireSignatures: false until a generation signed with it exists`,
        { details: { ...details, signature: found.signed ? "mismatch" : "missing" } },
      ),
    );
  if (found.kind !== "mismatch")
    return err(
      failure(
        "CONFLICT",
        `replication/sqlite: ${sumKey}, the checksum of ${key}, cannot be read, so it is not restored; ${remedy}`,
        { details },
      ),
    );
  return err(
    failure(
      "CONFLICT",
      `replication/sqlite: ${key} does not match its checksum ${sumKey} (${again.value?.byteLength ?? 0} bytes with sha256 ${found.actual}, expected ${found.expected.size} bytes with sha256 ${found.expected.sha256}): the object is damaged or its upload was cut off, so it is not restored; ${remedy}`,
      { details },
    ),
  );
}

/** The warning logged when a restore applied objects whose signature is missing or made with another key, which `requireSignatures: false` lets through. */
export const UNSIGNED_RESTORE =
  "replication/sqlite: restored objects whose checksum carries no signature of signingKey, as requireSignatures: false allows while a key is introduced or replaced; set requireSignatures back to true once a generation signed with the key exists";

/** The {@link Signing} of a replication config, or `undefined` without `signingKey`. */
export function signingOf(config: {
  prefix: string;
  signingKey?: string | undefined;
  requireSignatures?: boolean | undefined;
}): Signing | undefined {
  return config.signingKey === undefined
    ? undefined
    : { key: config.signingKey, prefix: config.prefix, require: config.requireSignatures !== false };
}
