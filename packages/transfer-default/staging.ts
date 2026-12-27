import { createHash } from "node:crypto";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr } from "@michaelthielemann/kestrel/result";
import { createPacer, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { TransferConfig } from "./config.ts";
import { EntryWriter, type Origin } from "./entries.ts";
import {
  contentMember,
  isFileMember,
  jsonFileSchema,
  firstIssue,
  MANIFEST_MEMBER,
  MEDIA_MEMBER,
  parseManifest,
  USERS_MEMBER,
  type Manifest,
} from "./format.ts";
import { readJson } from "./json.ts";
import type { TransferFileReason } from "./reasons.ts";
import type { Counts, Refusal } from "./store.ts";
import { inflateMember, openArchive, type Budget, type ByteSource, type Member, type ReadFailure } from "./zip.ts";

/** The outcome of staging a file: its manifest and counts, a refusal, or a store that failed. */
export type StageOutcome =
  { ok: true; manifest: Manifest; counts: Counts } | { refused: Refusal } | { error: KestrelError };

/** What staging needs: the module's store and blobstore, the job it stages for and the limits. */
export interface StageInput {
  db: Persistence;
  blobs: Blobstore;
  jobId: string;
  config: TransferConfig;
  /** The default locale of the content model, when there is one. */
  defaultLocale?: string | undefined;
  /** Awaited before each entry; without it staging paces itself. */
  pace?: Pace | undefined;
}

/** The size of one blob a staged media file is cut into. */
export const STAGED_CHUNK_BYTES = 4 * 1024 * 1024;

const decoder = new TextDecoder("utf-8", { fatal: true });
const NEWLINE = 0x0a;

/** The blob keys of the staged media file `file` of a job, one per {@link STAGED_CHUNK_BYTES}. */
export function stagedFileKeys(prefix: string, jobId: string, file: string, size: number): string[] {
  const chunks = Math.max(1, Math.ceil(size / STAGED_CHUNK_BYTES));
  const number = file.slice(file.indexOf("/") + 1);
  return Array.from({ length: chunks }, (_, index) => `${prefix}jobs/${jobId}/files/${number}/${index}`);
}

/** The blob prefix every staged file of a job is under. */
export function stagedPrefix(prefix: string, jobId: string): string {
  return `${prefix}jobs/${jobId}/`;
}

const refusal = (reason: TransferFileReason, message: string, extra: Partial<Refusal> = {}): { refused: Refusal } => ({
  refused: { reason, message, ...extra },
});

function fromRead(failure: ReadFailure, member?: string): { refused: Refusal } | { error: KestrelError } {
  if ("error" in failure) return failure;
  const where = member === undefined ? {} : { member };
  return failure.limit === undefined
    ? refusal("archive", failure.refused, where)
    : refusal("limit", failure.refused, { ...where, limit: failure.limit });
}

function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

function concat(chunks: readonly Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

type Stop = { refused: Refusal } | { error: KestrelError };
const STOP: ReadFailure = { refused: "stopped by the reader" };

async function readLines(
  source: ByteSource,
  member: Member,
  budget: Budget,
  maxLine: number,
  expected: string,
  onLine: (text: string, origin: Origin) => Promise<Refusal | { error: KestrelError } | null>,
): Promise<Stop | null> {
  const hash = createHash("sha256");
  let partial: Uint8Array[] = [];
  let partialLength = 0;
  let line = 0;
  const halt: { stop: Stop | null } = { stop: null };
  const emit = async (bytes: Uint8Array): Promise<Stop | null> => {
    line++;
    const text = decode(bytes.at(-1) === 0x0d ? bytes.subarray(0, -1) : bytes);
    if (text === null) return refusal("invalid-entry", "a line is not valid UTF-8", { member: member.name, line });
    if (text.trim() === "") return refusal("invalid-entry", "an empty line", { member: member.name, line });
    const outcome = await onLine(text, { member: member.name, line });
    if (outcome === null) return null;
    return "error" in outcome ? outcome : { refused: outcome };
  };
  const tooLong = (): Stop =>
    refusal("limit", `a line is longer than ${maxLine} bytes`, {
      member: member.name,
      line: line + 1,
      limit: "maxEntryBytes",
    });
  const failed = await inflateMember(source, member, budget, async (chunk) => {
    hash.update(chunk);
    let start = 0;
    for (let at = chunk.indexOf(NEWLINE); at !== -1; at = chunk.indexOf(NEWLINE, start)) {
      const piece = chunk.subarray(start, at);
      if (partialLength + piece.length > maxLine) {
        halt.stop = tooLong();
        return STOP;
      }
      const whole = partial.length === 0 ? piece : concat([...partial, piece], partialLength + piece.length);
      partial = [];
      partialLength = 0;
      start = at + 1;
      halt.stop = await emit(whole);
      if (halt.stop !== null) return STOP;
    }
    const rest = chunk.subarray(start);
    partial.push(rest.slice());
    partialLength += rest.length;
    if (partialLength <= maxLine) return null;
    halt.stop = tooLong();
    return STOP;
  });
  if (halt.stop !== null) return halt.stop;
  if (failed !== null) return fromRead(failed, member.name);
  if (partialLength > 0) {
    const last = await emit(concat(partial, partialLength));
    if (last !== null) return last;
  }
  if (hash.digest("hex") !== expected)
    return refusal("checksum", `the member "${member.name}" does not match its SHA-256 in the manifest`, {
      member: member.name,
    });
  return null;
}

async function stageFile(
  input: StageInput,
  source: ByteSource,
  member: Member,
  budget: Budget,
  sums: { manifest: string; entry: string },
): Promise<{ refused: Refusal } | { error: KestrelError } | null> {
  const keys = stagedFileKeys(input.config.prefix, input.jobId, member.name, member.size);
  const hash = createHash("sha256");
  let chunks: Uint8Array[] = [];
  let length = 0;
  let index = 0;
  const put = async (): Promise<ReadFailure | null> => {
    const key = keys[index];
    if (key === undefined) return { refused: `the member "${member.name}" inflates past its declared size` };
    const stored = await input.blobs.put(key, concat(chunks, length));
    chunks = [];
    length = 0;
    index++;
    return isErr(stored) ? { error: stored.error } : null;
  };
  const failed = await inflateMember(source, member, budget, async (chunk) => {
    hash.update(chunk);
    for (let start = 0; start < chunk.length;) {
      const take = Math.min(STAGED_CHUNK_BYTES - length, chunk.length - start);
      chunks.push(chunk.slice(start, start + take));
      length += take;
      start += take;
      if (length === STAGED_CHUNK_BYTES) {
        const problem = await put();
        if (problem !== null) return problem;
      }
    }
    return null;
  });
  if (failed !== null) return fromRead(failed, member.name);
  if (index < keys.length) {
    const problem = await put();
    if (problem !== null) return fromRead(problem, member.name);
  }
  const sum = hash.digest("hex");
  if (sum !== sums.manifest)
    return refusal("checksum", `the member "${member.name}" does not match its SHA-256 in the manifest`, {
      member: member.name,
    });
  if (sum !== sums.entry)
    return refusal("checksum", `the member "${member.name}" does not match the checksum of its media entry`, {
      member: member.name,
    });
  return null;
}

function expectedMembers(manifest: Manifest): Set<string> {
  const names = new Set(Object.keys(manifest.areas.content ?? {}).map(contentMember));
  if (manifest.areas.media !== undefined) names.add(MEDIA_MEMBER);
  if (manifest.areas.users !== undefined) names.add(USERS_MEMBER);
  return names;
}

async function readManifestMember(
  input: StageInput,
  source: ByteSource,
  member: Member,
  budget: Budget,
): Promise<{ ok: true; manifest: Manifest } | { refused: Refusal } | { error: KestrelError }> {
  if (member.size > input.config.maxEntryBytes)
    return refusal("limit", `${MANIFEST_MEMBER} is larger than ${input.config.maxEntryBytes} bytes`, {
      member: member.name,
      limit: "maxEntryBytes",
    });
  const chunks: Uint8Array[] = [];
  const failed = await inflateMember(source, member, budget, async (chunk) => {
    chunks.push(chunk);
    return null;
  });
  if (failed !== null) return fromRead(failed, member.name);
  const text = decode(concat(chunks, member.size));
  if (text === null) return refusal("format", `${MANIFEST_MEMBER} is not valid UTF-8`, { member: member.name });
  const json = readJson(text);
  if (!json.ok) return refusal("format", `${MANIFEST_MEMBER}: ${json.message}`, { member: member.name });
  const parsed = parseManifest(json.value);
  if (!parsed.ok) return refusal(parsed.reason, parsed.message, { member: member.name });
  return parsed;
}

function membersProblem(manifest: Manifest, members: ReadonlyMap<string, Member>): { refused: Refusal } | null {
  const listed = manifest.members;
  if (listed === undefined)
    return refusal("format", "the manifest of an archive must list the SHA-256 of every member");
  const expected = expectedMembers(manifest);
  for (const [name, member] of members) {
    if (name === MANIFEST_MEMBER) continue;
    const entry = listed[name];
    if (entry === undefined)
      return refusal("archive", `the member "${name}" is not listed in the manifest`, { member: name });
    if (!expected.has(name) && !isFileMember(name))
      return refusal("format", `the member "${name}" has no place in the format`, { member: name });
    if (entry.bytes !== member.size)
      return refusal("archive", `the member "${name}" is not the size the manifest lists`, { member: name });
  }
  for (const name of Object.keys(listed))
    if (!members.has(name))
      return refusal("archive", `the member "${name}" is listed in the manifest but missing`, { member: name });
  for (const name of expected)
    if (!members.has(name)) return refusal("archive", `the member "${name}" is missing`, { member: name });
  return null;
}

/** Stages a file in the archive shape: every check of the format, then one entry row per locale, media item, framing and user. */
export async function stageArchive(input: StageInput, source: ByteSource): Promise<StageOutcome> {
  const opened = await openArchive(source, {
    maxEntries: input.config.maxEntries,
    maxUncompressedBytes: input.config.maxUncompressedBytes,
  });
  if (!("ok" in opened)) return fromRead(opened);
  const members = new Map(opened.members.map((member) => [member.name, member]));
  const manifestMember = members.get(MANIFEST_MEMBER);
  if (manifestMember === undefined) return refusal("format", `the archive has no ${MANIFEST_MEMBER}`);
  const budget: Budget = { total: input.config.maxUncompressedBytes, remaining: input.config.maxUncompressedBytes };
  const read = await readManifestMember(input, source, manifestMember, budget);
  if (!("ok" in read)) return read;
  const manifest = read.manifest;
  const problem = membersProblem(manifest, members);
  if (problem !== null) return problem;
  const listed = manifest.members ?? {};
  const pace = input.pace ?? createPacer();
  const writer = new EntryWriter(input.db, input.jobId, manifest, input.config.maxImportEntries, input.defaultLocale);
  const each = async (name: string, onLine: (value: unknown, origin: Origin) => ReturnType<EntryWriter["user"]>) => {
    const member = members.get(name);
    if (member === undefined) return null;
    return readLines(
      source,
      member,
      budget,
      input.config.maxEntryBytes,
      listed[name]?.sha256 ?? "",
      async (text, origin) => {
        await pace();
        const json = readJson(text);
        if (!json.ok) return { reason: "invalid-entry", message: json.message, ...origin };
        return onLine(json.value, origin);
      },
    );
  };
  for (const collection of Object.keys(manifest.areas.content ?? {})) {
    const failed = await each(contentMember(collection), (value, origin) => writer.content(collection, value, origin));
    if (failed !== null) return failed;
  }
  const mediaFailed = await each(MEDIA_MEMBER, (value, origin) =>
    writer.media(value, origin, (entry) =>
      stagedFileKeys(input.config.prefix, input.jobId, entry.file, members.get(entry.file)?.size ?? 0),
    ),
  );
  if (mediaFailed !== null) return mediaFailed;
  const usersFailed = await each(USERS_MEMBER, (value, origin) => writer.user(value, origin));
  if (usersFailed !== null) return usersFailed;
  const flushed = await writer.flush();
  if (flushed !== null) return "error" in flushed ? flushed : { refused: flushed };
  const counted = writer.countsProblem();
  if (counted !== null) return refusal("format", counted);
  for (const name of members.keys())
    if (isFileMember(name) && !writer.mediaFiles.has(name))
      return refusal("format", `the member "${name}" belongs to no media entry`, { member: name });
  for (const [file, checksum] of writer.mediaFiles) {
    const member = members.get(file);
    if (member === undefined)
      return refusal("archive", `the member "${file}" named by a media entry is missing`, { member: file });
    const failed = await stageFile(input, source, member, budget, {
      manifest: listed[file]?.sha256 ?? "",
      entry: checksum,
    });
    if (failed !== null) return failed;
  }
  return { ok: true, manifest, counts: writer.counts };
}

/** Stages a file in the JSON shape, at most `maxJsonBytes`: the same checks and rows as the archive shape, without media. */
export async function stageJson(input: StageInput, source: ByteSource): Promise<StageOutcome> {
  if (source.size > input.config.maxJsonBytes)
    return refusal("limit", `a file in the JSON shape may be at most ${input.config.maxJsonBytes} bytes`, {
      limit: "maxJsonBytes",
    });
  const whole = await source.read(0, source.size);
  if (!whole.ok) return { error: whole.error };
  const text = decode(whole.bytes);
  if (text?.trimStart().startsWith("{") !== true)
    return refusal("unsupported", "the file is neither a ZIP archive nor a JSON object");
  const json = readJson(text);
  if (!json.ok) return refusal("format", json.message);
  const file = jsonFileSchema.safeParse(json.value);
  if (!file.success) return refusal("format", firstIssue(file.error));
  const parsed = parseManifest(file.data.manifest);
  if (!parsed.ok) return refusal(parsed.reason, parsed.message);
  const manifest = parsed.manifest;
  if ((manifest.areas.media?.count ?? 0) > 0)
    return refusal("format", "media need the archive shape; the JSON shape carries no files");
  const writer = new EntryWriter(input.db, input.jobId, manifest, input.config.maxImportEntries, input.defaultLocale);
  const pace = input.pace ?? createPacer();
  const each = async (
    member: string,
    values: readonly unknown[],
    write: (value: unknown, origin: Origin) => ReturnType<EntryWriter["user"]>,
  ) => {
    for (const [index, value] of values.entries()) {
      await pace();
      const origin = { member, line: index + 1 };
      if (JSON.stringify(value).length > input.config.maxEntryBytes)
        return refusal("limit", `an entry is longer than ${input.config.maxEntryBytes} bytes`, {
          ...origin,
          limit: "maxEntryBytes",
        });
      const outcome = await write(value, origin);
      if (outcome !== null) return "error" in outcome ? outcome : { refused: outcome };
    }
    return null;
  };
  for (const [collection, values] of Object.entries(file.data.content ?? {})) {
    const failed = await each(`content.${collection}`, values, (value, origin) =>
      writer.content(collection, value, origin),
    );
    if (failed !== null) return failed;
  }
  const usersFailed = await each("users", file.data.users ?? [], (value, origin) => writer.user(value, origin));
  if (usersFailed !== null) return usersFailed;
  const flushed = await writer.flush();
  if (flushed !== null) return "error" in flushed ? flushed : { refused: flushed };
  const counted = writer.countsProblem();
  if (counted !== null) return refusal("format", counted);
  return { ok: true, manifest, counts: writer.counts };
}
