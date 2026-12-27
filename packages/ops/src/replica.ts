import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { BlobHead } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import {
  checksumDocument,
  checksumKey,
  markerKey,
  namedByTimeAlone,
  readSiteId,
  restoreFromBlobs,
  siteMarkerKey,
  snapshotTime,
  SYNCED_PROOF_MS,
  type Applied,
  type Origin,
  type Seal,
  type SyncedProof,
} from "@michaelthielemann/kestrel-replication-sqlite/impl";
import { failure, isKestrelError, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { REPLICATION_PACKAGE, type OpsContext } from "./context.ts";
import { LocalDiskFull, messageOf, OpsError } from "./errors.ts";
import { fixedText, literal } from "./redact.ts";
import { hex, jsonBytes, parseJsonOrNull, stamp, unstamp, type SealState } from "./layout.ts";
import { integrityProblem, sha256, sha256File, vacuumInto } from "./sqlite.ts";
import { StoreError, type ObjectInfo, type ObjectStore } from "./store.ts";
import type { Target, TargetStatus } from "./target.ts";

/** One replica generation as listed: its snapshot, its WAL segments and the side files next to them. */
export interface Generation {
  name: string;
  at: number;
  snapshot: ObjectInfo | null;
  segments: ObjectInfo[];
  files: Record<string, ObjectInfo>;
  /** Time of the newest segment, or of the snapshot when there is none. */
  lastFrameAt: number;
}

const GEN = /^gen\/(\d{8}T\d{6}Z(?:-[0-9a-f]+)?)\/(.+)$/;
const SEGMENT = /^wal\/\d+-(\d+)-(\d{8}T\d{6}Z)\.wal$/;

/** Generations under `prefix`, oldest first by name: the order every runtime restores by. */
export async function listGenerations(store: ObjectStore, prefix: string): Promise<Generation[]> {
  const byName = new Map<string, Generation>();
  for (const info of await store.list(`${prefix}gen/`)) {
    const m = GEN.exec(info.key.slice(prefix.length));
    if (!m) continue;
    const name = m[1] ?? "";
    const rest = m[2] ?? "";
    let gen = byName.get(name);
    if (!gen) {
      gen = {
        name,
        at: unstamp(name.slice(0, 16)),
        snapshot: null,
        segments: [],
        files: {},
        lastFrameAt: unstamp(name.slice(0, 16)),
      };
      byName.set(name, gen);
    }
    const segment = SEGMENT.exec(rest);
    if (rest === "snapshot.db") gen.snapshot = info;
    else if (segment) {
      gen.segments.push(info);
      gen.lastFrameAt = Math.max(gen.lastFrameAt, unstamp(segment[2] ?? ""));
    } else gen.files[rest] = info;
  }
  return [...byName.values()]
    .filter((g) => g.snapshot !== null)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const fingerprint = (gens: Generation[]): string => {
  const head = gens.at(-1);
  return head
    ? `${head.name}|${head.segments.map((s) => `${s.key}:${s.etag}`).join(",")}|${Object.keys(head.files).sort().join(",")}`
    : "";
};

/** Polling of a listing that may lag behind writes. */
export interface PollOptions {
  /** Consecutive identical listings needed. Default 2. */
  agree?: number;
  /** Listings at most. Default 30. */
  attempts?: number;
  /** Pause between listings in milliseconds. Default 1000. */
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Lists until `agree` consecutive listings show the same newest generation with the same files, and returns that listing. */
export async function stableGenerations(
  store: ObjectStore,
  prefix: string,
  options: PollOptions = {},
): Promise<Generation[]> {
  const agree = options.agree ?? 2;
  const attempts = options.attempts ?? 30;
  const sleep = options.sleep ?? defaultSleep;
  let last = "";
  let same = 0;
  for (let i = 0; i < attempts; i++) {
    const gens = await listGenerations(store, prefix);
    const now = fingerprint(gens);
    same = now === last ? same + 1 : 1;
    last = now;
    if (same >= agree) return gens;
    await sleep(options.delayMs ?? 1000);
  }
  throw new OpsError(
    `the replica listing under ${prefix} did not settle after ${attempts} listings: two in a row never showed the same newest generation`,
    1,
    prefix,
    { hint: fixedText`run the command again; when it stays so, look for a second process that writes to this replica` },
  );
}

/** The refusal of a replica prefix that holds no generation; `besides` names what it holds instead. */
export function noGeneration(prefix: string, besides = ""): OpsError {
  return new OpsError(
    `the replica under ${prefix} has no generation${besides}, so there is no database to read`,
    1,
    prefix,
    { hint: fixedText`check that the app replicates and that app.replicaPrefix names the prefix it writes to` },
  );
}

/** Runs a call of an {@link ObjectStore} as a storage answer; a failure keeps the store's own words, or names `what` failed. */
export async function storeResult<T>(what: string, run: () => Promise<T>): Promise<Result<T, BlobstoreError>> {
  try {
    return ok(await run());
  } catch (cause) {
    return err(
      failure("TRANSIENT", cause instanceof StoreError ? cause.message : `could not ${what}: ${messageOf(cause)}`, {
        cause,
      }),
    );
  }
}

/** The size of the object at `key` as storage migrations read it, null when there is none; its checksum is not known. */
export function headOf(store: ObjectStore, key: string): Promise<Result<BlobHead | null, BlobstoreError>> {
  return storeResult(`look up ${key}`, async () => {
    const info = await store.head(key);
    return info === null ? null : { size: info.size, sha256: null };
  });
}

/** `blobstore@1` reads over an {@link ObjectStore}, for the replication module's own restore code. */
export function blobstoreOf(store: ObjectStore): Blobstore {
  return {
    put: (key, data, options) =>
      storeResult(`write ${key}`, () =>
        store.put(key, data, options?.contentType === undefined ? {} : { contentType: options.contentType }),
      ),
    get: (key) => storeResult(`read ${key}`, () => store.get(key)),
    remove: (key) => storeResult(`remove ${key}`, () => store.delete(key)),
    move: async (from, to) => {
      const copied = await storeResult(`copy ${from}`, () => store.copy(from, to));
      if (isErr(copied)) return copied;
      return storeResult(`remove ${from}`, () => store.delete(from));
    },
    list: (prefix) =>
      storeResult(`list ${prefix}`, async () => (await store.list(prefix)).map((i) => ({ key: i.key, size: i.size }))),
  };
}

const reasonOf = (error: KestrelError): string => error.message.replace(/^replication\/sqlite: /, "");

const isUnsigned = (error: KestrelError): boolean => error.details?.signature !== undefined;
const changedWhileRead = (error: KestrelError): boolean =>
  error.code === "TRANSIENT" && error.details?.checksumKey !== undefined;

/** What a rebuild is for: the newest state, which the running app can still save anew, or a point someone chose. */
export type Aim = "newest" | "point";

function pointHint(generation: Generation, error: KestrelError): string {
  const key = error.details?.key;
  const segment = generation.segments.find((info) => info.key === key);
  if (segment !== undefined)
    return fixedText`choose --at ${literal(new Date(segmentsBelow(generation, segmentSeq(segment)).lastFrameAt).toISOString())}, the last state before that segment, which lacks what was saved after it`;
  if (generation.snapshot?.key === key)
    return fixedText`choose a time before ${literal(new Date(snapshotTime(generation.name)).toISOString())}, which an older generation holds, or a backup from before it; either lacks what was saved after it`;
  return fixedText`choose an earlier time, or a backup from before it; either lacks what was saved after it`;
}

function refusedRebuild(prefix: string, generation: Generation, error: KestrelError, aim: Aim): OpsError {
  const refused = (reason: string, hint: string): OpsError =>
    new OpsError(`cannot rebuild generation ${generation.name}: ${reason}`, 1, `${prefix}gen/${generation.name}`, {
      cause: error,
      hint,
    });
  if (isUnsigned(error)) {
    const checksum = `the checksum ${String(error.details?.checksumKey)}`;
    if (error.details?.signature === "mismatch")
      return refused(
        `${checksum} carries a signature that does not match app.replicaSigningKey, so this kestrel-ops and the app hold different keys, or someone without the key changed the replica`,
        aim === "point"
          ? fixedText`set app.replicaSigningKey to the signingKey of the app's replication; when it is that one, the app had another at that time: choose a later time, or a backup from that time`
          : fixedText`set app.replicaSigningKey to the signingKey of the app's replication, then run the command again`,
      );
    return refused(
      `${checksum} carries no signature, so the app wrote it without a signing key, or someone without the key changed the replica`,
      aim === "point"
        ? fixedText`choose a time since the app signs its replica, or a backup from before it; remove app.replicaSigningKey only if the app has no signingKey`
        : fixedText`when the app has a signingKey by now, take a new snapshot there with replication.snapshot, which starts a signed generation; remove app.replicaSigningKey only if the app has none`,
    );
  }
  if (changedWhileRead(error)) return refused(reasonOf(error), fixedText`run the command again`);
  if (aim === "point") return refused(reasonOf(error), pointHint(generation, error));
  return refused(
    reasonOf(error),
    fixedText`when the app runs, take a new snapshot there with replication.snapshot, which loses nothing; without a running app, a restore to an earlier time or of a backup loses what was saved after it`,
  );
}

/** Whether a refusal of {@link buildDatabase} leaves open if the app can restore the generation: its objects are not signed with the key this tool holds, or one changed while it was read. */
export function leavesReplicaOpen(refusal: OpsError): boolean {
  return isKestrelError(refusal.cause) && (isUnsigned(refusal.cause) || changedWhileRead(refusal.cause));
}

/**
 * Rebuilds the database of `generation` from its snapshot and exactly the segments that listing shows into `outFile`,
 * which passes `quick_check`. A later listing that lags behind cannot drop a segment; a listing with a gap in its
 * segment numbers, a listed object that reads as missing and a database that fails `quick_check` are refused with an
 * {@link OpsError}, as is an object that does not match its checksum and a `sealed.json` that cannot be read as a seal. A generation whose `sealed.json` names a Kestrel
 * version is rebuilt only from objects with a checksum; in any other generation, as releases before 6.1 and placements
 * wrote them, an object without a checksum is applied unchecked and counted in `unverified`. A store operation that throws, such as a timeout or an interruption, is thrown unchanged; of several, the one of the segment listed first.
 * With `at`, only the segments up to the first one stamped after it in key order are applied, and only a gap below
 * that first later segment's number is refused; `at` is then the time of the last segment applied, or of the
 * snapshot when none was. With `signingKey`, every object must carry a checksum signed with it, in any generation.
 */
export function buildDatabase(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  outFile: string,
  at?: number,
  signingKey?: string,
): Promise<{ generation: string; at: number; segments: number; unverified: number }> {
  return rebuild(store, prefix, generation, outFile, at, signingKey, at === undefined ? "newest" : "point");
}

/** {@link buildDatabase} for a state someone chose, up to `at` or the whole generation with null: a refusal names another state to choose, since nothing the running app writes makes this one readable. */
export function buildPoint(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  outFile: string,
  at: number | null,
  signingKey?: string,
): ReturnType<typeof buildDatabase> {
  return rebuild(store, prefix, generation, outFile, at ?? undefined, signingKey, "point");
}

/** Whether `generation` is rebuilt only from objects with a checksum, since a Kestrel version is named in its `sealed.json`; refuses one that cannot be read as a seal. */
export async function needsChecksums(store: ObjectStore, prefix: string, generation: Generation): Promise<boolean> {
  const sealed = await store.get(markerKey(prefix, generation.name, "sealed"));
  const seal = sealed === null ? null : sealFrom(parseJsonOrNull(sealed));
  if (sealed !== null && seal === null)
    throw new OpsError(
      `${markerKey(prefix, generation.name, "sealed")} cannot be read as a seal, so it is not known whether generation ${generation.name} must be rebuilt only from objects with a checksum`,
      1,
      `${prefix}gen/${generation.name}`,
      {
        hint: fixedText`repair it, or remove it to rebuild the generation as one that no Kestrel version sealed, where a segment missing at the end goes unnoticed`,
      },
    );
  return seal?.kestrelVersion !== undefined;
}

async function rebuild(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  outFile: string,
  at: number | undefined,
  signingKey: string | undefined,
  aim: Aim,
): Promise<Awaited<ReturnType<typeof buildDatabase>>> {
  const strict = await needsChecksums(store, prefix, generation);
  const gap = missingSegments(generation, at === undefined ? numbered(generation) : numberedBefore(generation, at));
  if (gap.length > 0)
    throw new OpsError(
      at === undefined ? gapMessage(generation, gap) : gapUntilMessage(generation, gap, at),
      1,
      `${prefix}gen/${generation.name}`,
      { hint: beforeGapHint(generation, gap, aim) },
    );
  const listed = [generation.snapshot, ...generation.segments]
    .filter((info): info is ObjectInfo => info !== null)
    .map((info) => ({ key: info.key, size: info.size }));
  const thrown: { key: string; cause: unknown }[] = [];
  const reads: ObjectStore = {
    ...store,
    get: async (key) => {
      try {
        return await store.get(key);
      } catch (cause) {
        thrown.push({ key, cause });
        throw cause;
      }
    },
  };
  const blobs: Blobstore = { ...blobstoreOf(reads), list: async () => ok(listed) };
  const checks =
    signingKey !== undefined
      ? { signing: { key: signingKey, prefix } }
      : strict
        ? {}
        : { acceptMissingChecksums: true };
  const result = await restoreFromBlobs(
    blobs,
    prefix,
    at === undefined ? { generation: generation.name } : { generation: generation.name, at },
    outFile,
    undefined,
    undefined,
    checks,
  );
  const order = new Map(listed.map((info, index) => [info.key, index]));
  const first = thrown.reduce<{ key: string; cause: unknown } | undefined>(
    (lowest, next) =>
      lowest === undefined || (order.get(next.key) ?? 0) < (order.get(lowest.key) ?? 0) ? next : lowest,
    undefined,
  );
  if (first !== undefined) throw first.cause;
  if (isErr(result) && result.error.details?.diskFull === true)
    throw new LocalDiskFull(
      `cannot rebuild generation ${generation.name}: ${reasonOf(result.error)} in ${dirname(outFile)}`,
      { cause: result.error },
    );
  if (isErr(result)) throw refusedRebuild(prefix, generation, result.error, aim);
  return {
    generation: result.value.generation,
    at: result.value.at,
    segments: result.value.segments,
    unverified: result.value.unverified.length,
  };
}

export { markerKey, namedByTimeAlone };
export type { Applied, Origin, Seal };

/** The seal check of a stopped replica. */
export interface SealReport {
  state: SealState;
  generation: string;
  lastFrameAt: number;
  /** The content of `sealed.json` as far as it is known: its counts, its time and, when it names one, the Kestrel version of the app that wrote it. With the state `unsealed` it is the seal of an earlier stop ({@link sealOfStop}). */
  seal: Seal | null;
  runtime: string | null;
  /** The generation as listed; for a seal, a listing that shows every segment it counts. */
  listed: Generation;
}

/** The major of a version such as `6.0.1`, or null when there is none or it does not start with one. */
export const majorOf = (version: string | null): number | null => {
  const m = version === null ? null : /^(\d+)\./.exec(version);
  return m ? Number(m[1]) : null;
};

/** The Kestrel major the `versions` of a backup, update or target name, read from `@michaelthielemann/kestrel` or else the replication package; null when neither is listed. */
export const kestrelMajor = (versions: Readonly<Record<string, string>> | null | undefined): number | null =>
  majorOf(versions?.["@michaelthielemann/kestrel"] ?? versions?.[REPLICATION_PACKAGE] ?? null);

/**
 * Refuses with exit 1 a replication runtime version before 6, which neither seals its replica at teardown nor
 * acknowledges a promoted generation; an unknown version (null) passes. `version` may also be the Kestrel version of
 * the same release.
 */
export function refuseRuntimeBefore6(version: string | null): void {
  const major = majorOf(version);
  if (major === null || major >= 6) return;
  throw new OpsError(
    fixedText`the app runs ${version ?? ""}, a release before 6, which this kestrel-ops does not serve: such a release seals no replica at teardown and acknowledges no restore. Update it to 6 and finish that update, including kestrel update cleanup, with npx @michaelthielemann/kestrel-cli@6 while the project still installs kestrel-ops 6; then switch to 7`,
    1,
    "runtime",
  );
}

function sealFrom(value: unknown): Seal | null {
  if (typeof value !== "object" || value === null) return null;
  const lineage: unknown = Reflect.get(value, "lineage");
  const lastFrame: unknown = Reflect.get(value, "lastFrame");
  const segments: unknown = Reflect.get(value, "segments");
  const at: unknown = Reflect.get(value, "at");
  const kestrelVersion: unknown = Reflect.get(value, "kestrelVersion");
  if (
    typeof lineage !== "number" ||
    typeof lastFrame !== "number" ||
    typeof at !== "number" ||
    typeof segments !== "number" ||
    !Number.isSafeInteger(segments) ||
    segments < 0
  )
    return null;
  return { lineage, lastFrame, segments, at, ...(typeof kestrelVersion === "string" ? { kestrelVersion } : {}) };
}

/** The content of a `synced.json`, null when `value` is none that a sync can have written, such as one that took longer than a process writes them. */
export function syncedProofFrom(value: unknown): SyncedProof | null {
  const counts = sealFrom(value);
  if (counts === null || typeof value !== "object" || value === null) return null;
  const durationMs: unknown = Reflect.get(value, "durationMs");
  if (
    typeof durationMs !== "number" ||
    durationMs > SYNCED_PROOF_MS ||
    ![counts.lineage, counts.lastFrame, durationMs].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    return null;
  return { lineage: counts.lineage, lastFrame: counts.lastFrame, segments: counts.segments, at: counts.at, durationMs };
}

function isApplied(value: unknown): value is Pick<Applied, "generation" | "nonce" | "restoredAt"> {
  if (typeof value !== "object" || value === null) return false;
  const nonce: unknown = Reflect.get(value, "nonce");
  return (
    typeof Reflect.get(value, "generation") === "string" &&
    (nonce === null || typeof nonce === "string") &&
    typeof Reflect.get(value, "restoredAt") === "number"
  );
}

const segmentSeq = (info: ObjectInfo): number =>
  Number(SEGMENT.exec(info.key.slice(info.key.lastIndexOf("/wal/") + 1))?.[1]);

const missingSegments = (generation: Generation, segments: number): number[] => {
  const seen = new Set(generation.segments.map(segmentSeq));
  const missing: number[] = [];
  for (let seq = 0; seq < segments; seq++) if (!seen.has(seq)) missing.push(seq);
  return missing;
};

const numbered = (generation: Generation): number => Math.max(-1, ...generation.segments.map(segmentSeq)) + 1;

const segmentTime = (info: ObjectInfo): number =>
  unstamp(SEGMENT.exec(info.key.slice(info.key.lastIndexOf("/wal/") + 1))?.[2] ?? "");

const byKey = (a: ObjectInfo, b: ObjectInfo): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** The segments a rebuild of `generation` up to `at` applies, in key order: those before the first one stamped after it, or all of them with null. */
export function segmentsUntil(generation: Generation, at: number | null): ObjectInfo[] {
  const sorted = [...generation.segments].sort(byKey);
  const later = at === null ? -1 : sorted.findIndex((info) => segmentTime(info) > at);
  return later < 0 ? sorted : sorted.slice(0, later);
}

const numberedUntil = (generation: Generation, at: number): number =>
  Math.max(-1, ...segmentsUntil(generation, at).map(segmentSeq)) + 1;

const numberedBefore = (generation: Generation, at: number): number => {
  const later = [...generation.segments].sort(byKey).find((info) => segmentTime(info) > at);
  return later === undefined ? numbered(generation) : segmentSeq(later);
};

const gapMessage = (generation: Generation, missing: readonly number[]): string =>
  `generation ${generation.name} lacks segment${missing.length > 1 ? "s" : ""} ${missing.join(", ")} of the ${numbered(generation)} its listing numbers`;

const gapUntilMessage = (generation: Generation, missing: readonly number[], at: number): string =>
  `generation ${generation.name} lacks segment${missing.length > 1 ? "s" : ""} ${missing.join(", ")} up to ${new Date(at).toISOString()}`;

const beforeGapHint = (generation: Generation, missing: readonly number[], aim: Aim): string => {
  const before = literal(new Date(segmentsBelow(generation, missing[0] ?? 0).lastFrameAt).toISOString());
  if (aim === "point")
    return fixedText`run the command again, since a store may list new keys late; when it stays so, choose --at ${before}, the last state before the gap, which lacks what was saved after it`;
  return fixedText`run the command again, since a store may list new keys late; when it stays so and the app runs, take a new snapshot there with replication.snapshot, which loses nothing; without a running app, restore --at ${before} goes back to the state before the gap and loses what was saved after it`;
};

async function listUntilComplete(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  segments: (listed: Generation) => number,
  refuse: (missing: number[], listings: number, listed: Generation) => string,
  poll: PollOptions,
  aim: Aim,
): Promise<Generation> {
  const sleep = poll.sleep ?? defaultSleep;
  let listed = generation;
  for (let i = 0; ; i++) {
    const missing = missingSegments(listed, segments(listed));
    if (missing.length === 0) return listed;
    if (i >= (poll.attempts ?? 30))
      throw new OpsError(refuse(missing, i, listed), 1, `${prefix}gen/${generation.name}`, {
        hint: beforeGapHint(listed, missing, aim),
      });
    await sleep(poll.delayMs ?? 1000);
    listed = (await listGenerations(store, prefix)).find((g) => g.name === generation.name) ?? listed;
  }
}

/**
 * Lists `generation` again until its segment numbers run without a gap from 0 to the highest it shows, since a
 * runtime numbers them consecutively and a listing may show a later segment before an earlier one; refuses, naming
 * the missing numbers, when they do not within `poll.attempts` listings. With `aim` `point` the refusal names another
 * state to choose, for `newest` first what the running app can still save.
 */
export function completeGeneration(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  poll: PollOptions = {},
  aim: Aim = "newest",
): Promise<Generation> {
  return listUntilComplete(
    store,
    prefix,
    generation,
    numbered,
    (missing, listings, listed) => `${gapMessage(listed, missing)} after ${listings} listings`,
    poll,
    aim,
  );
}

/** `generation` as listed without its segments numbered `seq` or higher. */
export function segmentsBelow(generation: Generation, seq: number): Generation {
  const segments = generation.segments.filter((info) => segmentSeq(info) < seq);
  return {
    ...generation,
    segments,
    lastFrameAt: Math.max(unstamp(generation.name.slice(0, 16)), ...segments.map(segmentTime)),
  };
}

/**
 * Lists `generation` again until its segment numbers run without a gap from 0 to the number of the first segment
 * stamped after `at` in key order, or to the highest it shows when none is. After `poll.attempts` listings, a gap
 * among the segments stamped up to `at` is refused, naming the missing numbers, while numbers missing right before
 * the first later segment are answered as `cut`: the state at `at` then ends at the segment before them.
 */
export async function completeUntil(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  at: number,
  poll: PollOptions = {},
): Promise<{ generation: Generation; cut: number[] }> {
  const sleep = poll.sleep ?? defaultSleep;
  let listed = generation;
  for (let i = 0; ; i++) {
    const missing = missingSegments(listed, numberedBefore(listed, at));
    if (missing.length === 0) return { generation: listed, cut: [] };
    if (i >= (poll.attempts ?? 30)) {
      const inside = missing.filter((seq) => seq < numberedUntil(listed, at));
      if (inside.length > 0)
        throw new OpsError(
          `${gapUntilMessage(listed, inside, at)} after ${i} listings`,
          1,
          `${prefix}gen/${generation.name}`,
          { hint: beforeGapHint(listed, inside, "point") },
        );
      return { generation: listed, cut: missing };
    }
    await sleep(poll.delayMs ?? 1000);
    listed = (await listGenerations(store, prefix)).find((g) => g.name === generation.name) ?? listed;
  }
}

async function isPlacedOnly(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  placedUnstarted: ((generation: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
  if (placedUnstarted === undefined || !namedByTimeAlone(generation.name) || generation.segments.length > 0)
    return false;
  if (
    generation.files["origin.json"] === undefined &&
    (await store.get(markerKey(prefix, generation.name, "origin"))) === null
  )
    return false;
  if (
    generation.files["applied.json"] !== undefined ||
    (await store.get(markerKey(prefix, generation.name, "applied"))) !== null
  )
    return false;
  return placedUnstarted(generation.name);
}

/**
 * Classifies the newest generation of a stopped replica. A valid `sealed.json`, read from the store whether or not
 * the listing shows it, makes it sealed whatever the runtime version; the replica is then listed again until it
 * shows every segment the seal counts, and refused when it does not within `poll.attempts` listings. Without a seal
 * it is placed when it has a plain time name, carries `origin.json` but neither a WAL segment nor `applied.json`, and
 * `placedUnstarted` confirms that a restore placed it and started no app afterwards, so its snapshot is the whole
 * database; without `placedUnstarted` no generation is placed. Otherwise the generation is unsealed: the runtime
 * stopped without teardown. `runtime` is only recorded in the report.
 */
export async function sealOf(
  store: ObjectStore,
  prefix: string,
  generation: Generation,
  runtime: string | null,
  poll: PollOptions = {},
  placedUnstarted?: (generation: string) => Promise<boolean>,
): Promise<SealReport> {
  const data = await store.get(markerKey(prefix, generation.name, "sealed"));
  const seal = sealFrom(data === null ? null : parseJsonOrNull(data));
  if (seal === null) {
    const listed = await completeGeneration(store, prefix, generation, poll);
    return {
      generation: generation.name,
      lastFrameAt: listed.lastFrameAt,
      runtime,
      state: (await isPlacedOnly(store, prefix, listed, placedUnstarted)) ? "placed" : "unsealed",
      seal: null,
      listed,
    };
  }
  const listed = await listUntilComplete(
    store,
    prefix,
    generation,
    () => seal.segments,
    (missing, listings) =>
      `generation ${generation.name} is sealed with ${seal.segments} segment(s), the listing shows ${seal.segments - missing.length} after ${listings} listings`,
    poll,
    "newest",
  );
  return { generation: generation.name, lastFrameAt: listed.lastFrameAt, runtime, state: "sealed", seal, listed };
}

/** `report` of the replica after a stop of a running app: `unsealed` when its seal is that of a generation in `sealedBefore`, which showed it before the stop already, so that the app that was stopped wrote none and shipped nothing since. */
export function sealOfStop(report: SealReport, sealedBefore: readonly string[]): SealReport {
  return report.state === "sealed" && sealedBefore.includes(report.generation)
    ? { ...report, state: "unsealed" }
    : report;
}

/** What {@link promote} needs. */
export interface PromoteInput {
  store: ObjectStore;
  prefix: string;
  target: Target;
  /** A closed database file; it is copied with `VACUUM INTO` before the upload unless it hashes to {@link PromoteInput.verifiedSha256}. */
  database: string;
  /**
   * The sha256 of `database` when it was written with `VACUUM INTO` and passed `integrity_check` already, such as the
   * database of a verified backup. A file that still hashes to it is uploaded as it is, without that copy and the
   * `integrity_check` before the upload; the snapshot read back is checked as always.
   */
  verifiedSha256?: string;
  origin: Omit<Origin, "nonce" | "requestedAt">;
  /** The server's time now, see `serverClock`. */
  serverNow: () => number;
  /** Local clock minus server clock in milliseconds. */
  skewMs: number;
  clock: () => number;
  poll?: PollOptions;
  /** Called with the generation's name after every check passed and before anything of it is written. */
  beforePlace?: (generation: string) => Promise<void>;
  /** The folder the promotion writes its working copies to, the system's folder for temporary files without it. */
  workDir?: string;
  /** The `signingKey` of the app's replication module; set, the checksum of the snapshot carries its signature. */
  signingKey?: string | undefined;
  /** The `siteId` of the app's replication module; set, the promotion refuses a replica whose `replica.json` names another site or none. */
  siteId?: string | undefined;
}

/** A promoted generation. */
export interface Promoted {
  generation: string;
  at: number;
  nonce: string;
  sha256: string;
  bytes: number;
}

/** The largest clock difference between this machine and the store that a promotion accepts. */
export const MAX_SKEW_MS = 30_000;

/** Throws unless the target is stopped with no running instance and `skewMs` is within {@link MAX_SKEW_MS}. */
export function checkPromotable(status: TargetStatus, skewMs: number): void {
  if (status.state !== "stopped" || status.instances > 0)
    throw new OpsError(
      `refusing to promote: the target is ${status.state} with ${status.instances} running instance(s); it must be stopped, since a running app never reads the placed database`,
      1,
      "target",
    );
  if (Math.abs(skewMs) > MAX_SKEW_MS)
    throw new OpsError(
      `refusing to promote: this machine's clock is ${Math.round(skewMs / 1000)} s off the store's (limit ${MAX_SKEW_MS / 1000} s), and the name of a generation is a time`,
      1,
      "clock",
      { hint: fixedText`set the clock of this machine, or run the command on another one` },
    );
}

/**
 * The name a promotion gives its generation: server time rounded up to the next whole second and at least one second
 * after the newest of `existing`. Refuses when the newest generation is stamped more than {@link MAX_SKEW_MS} after
 * `serverNow`, since the app could only start once the store's time passed the new name.
 */
export function promotionName(existing: readonly Generation[], serverNow: number): { generation: string; at: number } {
  const newest = existing.at(-1);
  if (newest && newest.at - serverNow > MAX_SKEW_MS)
    throw new OpsError(
      `refusing to promote: generation ${newest.name} is stamped ${Math.round((newest.at - serverNow) / 1000)} s after the store's time (limit ${MAX_SKEW_MS / 1000} s); a runtime whose clock ran ahead wrote it, and a start would still take it for the newest state`,
      1,
      `gen/${newest.name}`,
      {
        hint: fixedText`correct the clock of the machine the app runs on, then wait until the store's time has passed ${literal(new Date(newest.at).toISOString())}`,
      },
    );
  const floor = newest ? newest.at + 1000 : 0;
  const at = Math.ceil(Math.max(serverNow, floor) / 1000) * 1000;
  return { generation: stamp(at), at };
}

/** What `<prefix>replica.json` of a replica holds. */
export type ReplicaSite = { state: "absent" } | { state: "unreadable" } | { state: "named"; siteId: string };

/** Reads the marker beside `gen/`; the tool never writes it. */
export async function readReplicaSite(store: ObjectStore, prefix: string): Promise<ReplicaSite> {
  const data = await store.get(siteMarkerKey(prefix));
  if (data === null) return { state: "absent" };
  const siteId = readSiteId(data);
  return siteId === null ? { state: "unreadable" } : { state: "named", siteId };
}

const siteRefusal = (
  what: string,
  found: string,
  expected: string | null,
  key: string,
  backup: string | null,
): OpsError =>
  new OpsError(
    `refusing to place ${what}: ${key} ${found}${expected === null ? "" : `, but ${backup === null ? "the backup" : `backup ${backup}`} was taken from siteId ${JSON.stringify(expected)}`}, so the replica belongs to another site, whose content the placement would replace`,
    1,
    key,
    {
      hint: fixedText`correct the bucket and the prefix of the environment; only after a deliberate move of the site, replace ${key} with ${JSON.stringify({ siteId: expected ?? "<new siteId>" })}`,
    },
  );

/**
 * Refuses unless the replica of the environment may receive a generation of `manifest`'s backup: a marker that names
 * another `siteId` than the backup was taken from, or holds none that can be read, stops the run before the app is
 * stopped. A missing marker, or a backup that records no site, passes with a line saying so.
 */
export async function checkBackupSite(
  ctx: Pick<OpsContext, "app" | "env" | "out">,
  manifest: { id: string; siteId?: string | undefined },
): Promise<void> {
  const prefix = ctx.env.app.replicaPrefix;
  const key = siteMarkerKey(prefix);
  const marker = await readReplicaSite(ctx.app, prefix);
  if (marker.state === "unreadable")
    throw siteRefusal(`backup ${manifest.id}`, "holds no readable siteId", manifest.siteId ?? null, key, manifest.id);
  if (marker.state === "absent") {
    if (manifest.siteId !== undefined)
      ctx.out.warn(
        `${key} does not exist, so the replica names no site; backup ${manifest.id} was taken from siteId ${JSON.stringify(manifest.siteId)}`,
      );
    return;
  }
  if (manifest.siteId === undefined) {
    ctx.out.warn(
      `backup ${manifest.id} records no siteId, so the site of ${key} (${JSON.stringify(marker.siteId)}) could not be compared`,
    );
    return;
  }
  if (marker.siteId !== manifest.siteId)
    throw siteRefusal(
      `backup ${manifest.id}`,
      `names siteId ${JSON.stringify(marker.siteId)}`,
      manifest.siteId,
      key,
      manifest.id,
    );
}

/** Refuses a marker that holds no readable `siteId`, before an update stops the app: a generation cannot be placed under it. */
export async function checkReadableSite(ctx: Pick<OpsContext, "app" | "env">): Promise<void> {
  const key = siteMarkerKey(ctx.env.app.replicaPrefix);
  if ((await readReplicaSite(ctx.app, ctx.env.app.replicaPrefix)).state === "unreadable")
    throw siteRefusal("a generation", "holds no readable siteId", null, key, null);
}

/** Refuses unless `<prefix>replica.json` is missing or names `siteId`. */
export async function checkSiteMarker(store: ObjectStore, prefix: string, siteId: string): Promise<void> {
  const marker = await readReplicaSite(store, prefix);
  const key = siteMarkerKey(prefix);
  if (marker.state === "unreadable") throw siteRefusal("a generation", "holds no readable siteId", siteId, key, null);
  if (marker.state === "named" && marker.siteId !== siteId)
    throw siteRefusal("a generation", `names siteId ${JSON.stringify(marker.siteId)}`, siteId, key, null);
}

/**
 * Makes `database` the newest replica generation, so the next start of the stopped target restores it. Refuses
 * unless the target is stopped with no instance and the local clock is within {@link MAX_SKEW_MS} of the server's.
 * The generation gets the plain time name of {@link promotionName}, which every runtime lists; it is listed until it is the newest in
 * consecutive listings and read back to check its hash and integrity.
 */
export async function promote(input: PromoteInput): Promise<Promoted> {
  checkPromotable(await input.target.status(), input.skewMs);
  if (input.siteId !== undefined) await checkSiteMarker(input.store, input.prefix, input.siteId);
  const existing = await stableGenerations(input.store, input.prefix, input.poll);
  const { generation, at } = promotionName(existing, input.serverNow());
  if (existing.some((g) => g.name.startsWith(generation)))
    throw new OpsError(
      `refusing to promote: generation ${generation} already exists, so another process writes to this replica`,
      1,
      generation,
      { hint: fixedText`look for a second app or a second run on this environment, then run the command again` },
    );
  const work = mkdtempSync(join(input.workDir ?? tmpdir(), "kestrel-ops-promote-"));
  try {
    let bytes: Uint8Array;
    if (input.verifiedSha256 !== undefined && sha256File(input.database) === input.verifiedSha256)
      bytes = new Uint8Array(readFileSync(input.database));
    else {
      const copy = join(work, "snapshot.db");
      vacuumInto(input.database, copy);
      const problem = integrityProblem(copy);
      if (problem !== null)
        throw new OpsError(`refusing to promote: the database ${problem.text}`, 1, "db.sqlite", {
          cause: problem.cause,
        });
      bytes = new Uint8Array(readFileSync(copy));
      rmSync(copy);
    }
    const digest = sha256(bytes);
    const origin: Origin = { ...input.origin, requestedAt: new Date(input.clock()).toISOString(), nonce: hex(16) };
    const base = `${input.prefix}gen/${generation}/`;
    await input.beforePlace?.(generation);
    const signed =
      input.signingKey === undefined
        ? undefined
        : { signing: { key: input.signingKey, prefix: input.prefix }, key: `${base}snapshot.db` };
    await input.store.put(checksumKey(`${base}snapshot.db`), checksumDocument(bytes, signed), {
      contentType: "application/json",
    });
    await input.store.put(`${base}snapshot.db`, bytes, { contentType: "application/vnd.sqlite3" });
    await input.store.put(markerKey(input.prefix, generation, "origin"), jsonBytes(origin), {
      contentType: "application/json",
    });
    const sleep = input.poll?.sleep ?? defaultSleep;
    for (let i = 0; ; i++) {
      const gens = await stableGenerations(input.store, input.prefix, input.poll);
      if (gens.at(-1)?.name === generation && gens.at(-1)?.files["origin.json"] !== undefined) break;
      if (i >= (input.poll?.attempts ?? 30)) {
        const newest = gens.at(-1)?.name;
        throw new OpsError(
          `promoted generation ${generation} is not the newest in the listing${newest === undefined || newest === generation ? ", which lacks it or its origin.json" : `, where ${newest} follows it`}; a start would not take the placed database`,
          1,
          generation,
          {
            hint:
              newest === undefined || newest === generation
                ? fixedText`run the command again, since a store may list new keys late`
                : fixedText`look for a second app that writes to this replica, stop it, then run the command again`,
          },
        );
      }
      await sleep(input.poll?.delayMs ?? 1000);
    }
    const back = await input.store.get(`${base}snapshot.db`);
    if (back === null || sha256(back) !== digest)
      throw new OpsError(
        `promoted snapshot ${generation} reads back ${back === null ? "as missing" : "with a different hash"}, so the store did not keep what was written`,
        1,
        `${base}snapshot.db`,
        { hint: fixedText`run the command again` },
      );
    const reread = join(work, "reread.db");
    writeFileSync(reread, back);
    const unsound = integrityProblem(reread);
    if (unsound !== null)
      throw new OpsError(
        `promoted snapshot ${generation}, read back from the store, ${unsound.text}`,
        1,
        `${base}snapshot.db`,
        { cause: unsound.cause, hint: fixedText`run the command again` },
      );
    return { generation, at, nonce: origin.nonce, sha256: digest, bytes: bytes.byteLength };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Whether a runtime acknowledged a promoted generation: `applied` (an `applied.json` with its nonce), or `unconfirmed`. */
export type Acknowledgement = "applied" | "unconfirmed";

/** Reads the `applied.json` of a promoted generation once: `applied` when it names the generation and the nonce of its `origin.json`. */
export async function readAcknowledgement(
  store: ObjectStore,
  prefix: string,
  promoted: Pick<Promoted, "generation" | "nonce">,
): Promise<Acknowledgement> {
  const data = await store.get(markerKey(prefix, promoted.generation, "applied"));
  const value: unknown = data === null ? null : parseJsonOrNull(data);
  return isApplied(value) && value.generation === promoted.generation && value.nonce === promoted.nonce
    ? "applied"
    : "unconfirmed";
}

/**
 * Reads the `applied.json` a runtime writes into a promoted generation once it reported the restore, until it names
 * the generation and the nonce of its `origin.json`, or `attempts` reads found none.
 */
export async function acknowledgement(
  store: ObjectStore,
  prefix: string,
  promoted: Promoted,
  poll: PollOptions = {},
): Promise<Acknowledgement> {
  const sleep = poll.sleep ?? defaultSleep;
  for (let i = 0; i < (poll.attempts ?? 30); i++) {
    if ((await readAcknowledgement(store, prefix, promoted)) === "applied") return "applied";
    await sleep(poll.delayMs ?? 1000);
  }
  return "unconfirmed";
}
