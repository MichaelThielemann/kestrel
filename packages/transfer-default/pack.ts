import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { z } from "zod";
import { createArchiveWriter, type MemberWriter, type WrittenArchive } from "./archive.ts";
import {
  contentEntrySchema,
  contentMember,
  FIELD_TYPES,
  firstIssue,
  FORMAT,
  FORMAT_VERSION,
  manifestSchema,
  MANIFEST_MEMBER,
  MEDIA_MEMBER,
  mediaEntrySchema,
  USERS_MEMBER,
  userEntrySchema,
  type CollectionManifest,
  type Manifest,
} from "./format.ts";
import { createInvalidEntries, type InvalidEntries } from "./invalidEntries.ts";
import { ENTRIES, type Counts, type EntryRow, type ExportTask, type Refusal } from "./store.ts";

const PAGE = 200;
const encoder = new TextEncoder();

/** What packing an export produced: the archive and what it holds, or why the export cannot be written as a valid file. */
export type Packed =
  { archive: WrittenArchive; manifest: Manifest; counts: Counts } | { refused: Refusal } | { lost: true };

/** Tells the packer whether it still holds the export, renewing its hold; `false` stops it. */
export type KeepAlive = () => Promise<Result<boolean, KestrelError>>;

const LOST: Refusal = { reason: "lost", message: "another run took over packing the export" };

function fieldType(definition: unknown): (typeof FIELD_TYPES)[number] | undefined {
  const type: unknown =
    typeof definition === "object" && definition !== null && "type" in definition ? definition.type : definition;
  return FIELD_TYPES.find((known) => known === type);
}

/** The manifest entry of `collection` as the content model defines it, without its count. */
export function collectionManifest(
  model: ContentModel,
  collection: string,
  locales: readonly string[],
): Omit<CollectionManifest, "count"> | null {
  const type = Object.hasOwn(model.types, collection) ? model.types[collection] : undefined;
  if (type === undefined) return null;
  const fields: Record<string, (typeof FIELD_TYPES)[number]> = {};
  for (const [name, definition] of Object.entries(type.fields)) {
    const known = fieldType(definition);
    if (known !== undefined) fields[name] = known;
  }
  return { kind: type.kind, locales: [...locales], fields };
}

async function eachRow(
  db: Persistence,
  alive: KeepAlive,
  filter: Record<string, unknown>,
  visit: (row: EntryRow, index: number) => Promise<Result<Refusal | null, KestrelError>>,
): Promise<Result<Refusal | null, KestrelError>> {
  let index = 0;
  for (let offset = 0; ; offset += PAGE) {
    const held = await alive();
    if (isErr(held)) return held;
    if (!held.value) return ok(LOST);
    const page = await db.findMany<EntryRow>(ENTRIES, filter, { sort: { sourceId: "asc" }, limit: PAGE, offset });
    if (isErr(page)) return page;
    for (const row of page.value.items) {
      const visited = await visit(row, index++);
      if (isErr(visited) || visited.value !== null) return visited;
    }
    if (page.value.items.length < PAGE) return ok(null);
  }
}

async function jsonLines(
  db: Persistence,
  alive: KeepAlive,
  invalid: InvalidEntries,
  member: MemberWriter,
  name: string,
  filter: Record<string, unknown>,
  schema: z.ZodType,
  shape: (row: EntryRow, index: number) => unknown,
): Promise<Result<Refusal | number, KestrelError>> {
  let count = 0;
  const written = await eachRow(db, alive, filter, async (row, index) => {
    const entry = shape(row, index);
    const parsed = schema.safeParse(entry);
    if (!parsed.success) {
      const added = await invalid.add(row, name, parsed.error);
      return isErr(added) ? added : ok(null);
    }
    if (invalid.found()) return ok(null);
    count++;
    const pushed = await member.push(encoder.encode(`${JSON.stringify(entry)}\n`));
    return isErr(pushed) ? pushed : ok(null);
  });
  if (isErr(written)) return written;
  return ok(written.value ?? count);
}

/**
 * Writes the rows an export read into a transfer file in the archive shape: one JSON Lines member per collection,
 * media and users, the media files, and the manifest with every member's digest last. Every entry is checked against
 * the schema the import reads it with, so an export never writes a file its own import refuses: when one does not match,
 * the rest is still checked, each of them is noted on its row, and the export is refused with all of them. A collection named in
 * `hiddenBlocksOmitted` is marked in the manifest with those of the fields that are `json` fields of it.
 */
export async function packExport(
  deps: { db: Persistence; blobs: Blobstore },
  job: {
    id: string;
    tasks: readonly ExportTask[];
    locales: readonly string[];
    createdAt: string;
    kestrelVersion: string;
    model: ContentModel | null;
    hiddenBlocksOmitted?: Readonly<Record<string, readonly string[]>>;
  },
  archive: { prefix: string; partBytes: number; alive: KeepAlive },
): Promise<Result<Packed, KestrelError>> {
  const { db, blobs } = deps;
  const writer = createArchiveWriter(blobs, archive.prefix, archive.partBytes);
  const members: Record<string, { sha256: string; bytes: number }> = {};
  const counts: Counts = { content: {}, media: 0, framing: 0, users: 0 };
  const areas: Manifest["areas"] = {};
  const alive = archive.alive;
  const invalid = createInvalidEntries(db);
  const refuse = (refusal: Refusal): Result<Packed, KestrelError> =>
    ok(refusal === LOST ? { lost: true } : { refused: refusal });
  const close = async (name: string, member: MemberWriter): Promise<KestrelError | null> => {
    const ended = await member.end();
    if (isErr(ended)) return ended.error;
    members[name] = ended.value;
    return null;
  };

  const collections = [
    ...new Set(
      job.tasks.flatMap((task) => (task.area === "content" && task.collection !== null ? [task.collection] : [])),
    ),
  ];
  for (const collection of collections) {
    const declared = job.model === null ? null : collectionManifest(job.model, collection, job.locales);
    if (declared === null)
      return refuse({ reason: "model", message: `the collection "${collection}" is not in the content model` });
    const name = contentMember(collection);
    const member = writer.member(name, true);
    const lines = await jsonLines(
      db,
      alive,
      invalid,
      member,
      name,
      { jobId: job.id, area: "content", collection },
      contentEntrySchema({ ...declared, count: 0 }),
      (row) => row.data,
    );
    if (isErr(lines)) return lines;
    if (typeof lines.value !== "number") return refuse(lines.value);
    const closed = await close(name, member);
    if (closed !== null) return err(closed);
    counts.content[collection] = lines.value;
    const omitted = (
      Object.hasOwn(job.hiddenBlocksOmitted ?? {}, collection) ? (job.hiddenBlocksOmitted?.[collection] ?? []) : []
    ).filter((field) => declared.fields[field] === "json");
    areas.content = {
      ...areas.content,
      [collection]: {
        ...declared,
        count: lines.value,
        ...(omitted.length === 0 ? {} : { hiddenBlocksOmitted: [...new Set(omitted)] }),
      },
    };
  }

  if (job.tasks.some((task) => task.area === "media")) {
    const media = writer.member(MEDIA_MEMBER, true);
    const lines = await jsonLines(
      db,
      alive,
      invalid,
      media,
      MEDIA_MEMBER,
      { jobId: job.id, area: "media" },
      mediaEntrySchema,
      (row, index) => {
        if (row.data.framing !== undefined) counts.framing++;
        return { ...row.data, file: `files/${index}` };
      },
    );
    if (isErr(lines)) return lines;
    if (typeof lines.value !== "number") return refuse(lines.value);
    const closed = await close(MEDIA_MEMBER, media);
    if (closed !== null) return err(closed);
    counts.media = lines.value;
    areas.media = { count: lines.value };
    const files = invalid.found()
      ? ok(null)
      : await eachRow(db, alive, { jobId: job.id, area: "media" }, async (row, index) => {
          const held = await alive();
          if (isErr(held)) return held;
          if (!held.value) return ok(LOST);
          const name = `files/${index}`;
          const file = writer.member(name, false);
          for (const key of row.file ?? []) {
            const got = await blobs.get(key);
            if (isErr(got)) return got;
            if (got.value === null)
              return ok({
                reason: "read",
                message: `the file of the media item ${row.sourceId ?? ""} is missing from the blobstore`,
                member: name,
              });
            const pushed = await file.push(got.value);
            if (isErr(pushed)) return pushed;
          }
          const closed = await close(name, file);
          return closed === null ? ok(null) : err(closed);
        });
    if (isErr(files)) return files;
    if (files.value !== null) return refuse(files.value);
  }

  if (job.tasks.some((task) => task.area === "users")) {
    const users = writer.member(USERS_MEMBER, true);
    const lines = await jsonLines(
      db,
      alive,
      invalid,
      users,
      USERS_MEMBER,
      { jobId: job.id, area: "users" },
      userEntrySchema,
      (row) => row.data,
    );
    if (isErr(lines)) return lines;
    if (typeof lines.value !== "number") return refuse(lines.value);
    const closed = await close(USERS_MEMBER, users);
    if (closed !== null) return err(closed);
    counts.users = lines.value;
    areas.users = { count: lines.value };
  }

  if (invalid.found()) return refuse(invalid.refusal());
  const manifest = manifestSchema.safeParse({
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    kestrelVersion: job.kestrelVersion,
    createdAt: job.createdAt,
    areas,
    members,
  });
  if (!manifest.success)
    return refuse({ reason: "format", message: `manifest: ${firstIssue(manifest.error)}`, member: MANIFEST_MEMBER });
  const head = writer.member(MANIFEST_MEMBER, true);
  const pushed = await head.push(encoder.encode(JSON.stringify(manifest.data)));
  if (isErr(pushed)) return pushed;
  const ended = await head.end();
  if (isErr(ended)) return ended;
  const held = await alive();
  if (isErr(held)) return held;
  if (!held.value) return refuse(LOST);
  const finished = await writer.finish();
  if (isErr(finished)) return finished;
  return ok({ archive: finished.value, manifest: manifest.data, counts });
}
