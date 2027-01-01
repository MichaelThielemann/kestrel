import { createHash } from "node:crypto";
import type { UploadedFile } from "@michaelthielemann/kestrel/context";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { createPacer, type Pace } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import { omitHiddenBlocksIn } from "@michaelthielemann/kestrel-contracts/helpers/blocks";
import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { causedOutsideEntry } from "@michaelthielemann/kestrel-contracts/helpers/entry-failure";
import type { ImportedDocument } from "@michaelthielemann/kestrel-contracts/importGaps";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Actor, Remap, TransferJob } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { TransferRoute } from "./derive.ts";
import type { PlanRow } from "./plan.ts";
import { ENTRIES, type EntryRow, type JobRow, type Outcome } from "./store.ts";

const PAGE = 500;
const FIRST_PAGE = 50;
const SLOW_PAGE_MS = 10;
const CHUNK = 400;

/** `values` in parts of at most 400, as many as one write names. */
export function chunks<T>(values: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let at = 0; at < values.length; at += CHUNK) out.push(values.slice(at, at + CHUNK));
  return out;
}

/** The id an import gives the entry under `key`: the same for every run of one job, a lower-case UUID like any generated id. */
export function derivedId(nonce: string, key: string): string {
  const hex = createHash("sha256").update(`${nonce}\u0000${key}`).digest("hex");
  const variant = ((Number.parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The rows in the order of the file, sorted in place. */
export function byNumber(rows: EntryRow[]): EntryRow[] {
  return rows.sort((a, b) => a.n - b.n);
}

/** The area of the entry that writes the document, medium or account the entry belongs to. */
export function primaryArea(row: Pick<EntryRow, "area">): "content" | "media" | "users" {
  if (row.area === "content") return "content";
  if (row.area === "users" || row.area === "flag") return "users";
  return "media";
}

/** What `transfer.loadEntry` puts on the context of a run: the entry as a request would carry it, and who acts. */
export interface LoadedEntry {
  actor: Actor;
  transferJob: TransferJob;
  params: Record<string, string>;
  body: Record<string, unknown>;
  query: Record<string, unknown>;
  payload: Record<string, unknown>;
  files: UploadedFile[];
  remap: Remap;
  /** The creator of the job agreed that its writes delete undeclared parts of stored entries. */
  removeUndeclared?: true;
  /** The creator of the job agreed that its writes store references to something that does not exist. */
  acceptsBroken?: true;
  /** For an entry that changes a stored account: the state the account must still be in. */
  expectedAccountState?: string;
  /** For an entry of a content collection: what the file holds of its document. */
  importedDocument?: ImportedDocument;
}

/** An entry as the planning reads it, with its row id and outcome. */
export type CompactRow = PlanRow & { id: string; outcome: Outcome | null };

function texts(value: unknown): Record<string, Record<string, unknown>> {
  if (typeof value !== "object" || value === null) return {};
  const out: Record<string, Record<string, unknown>> = {};
  const entries: Array<[string, unknown]> = Object.entries(value);
  for (const [locale, entry] of entries)
    if (typeof entry === "object" && entry !== null) out[locale] = Object.fromEntries(Object.entries(entry));
  return out;
}

async function stagedFile(blobs: Blobstore, row: EntryRow): Promise<Result<Uint8Array, KestrelError>> {
  const parts: Uint8Array[] = [];
  for (const key of row.file ?? []) {
    const got = await blobs.get(key);
    if (isErr(got)) return got;
    if (got.value === null)
      return err(
        failure(
          "TRANSIENT",
          `transfer/default: the staged file of media item ${row.sourceId ?? row.n} is missing from the blobstore, so the item cannot be imported`,
          { details: { reason: "file-missing" }, hint: "upload and stage the file again" },
        ),
      );
    parts.push(got.value);
  }
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return ok(out);
}

/** The fields of an entry as the import takes them: without the hidden blocks its creator chose to leave out. */
export function incomingData(
  job: Pick<JobRow, "omitHiddenBlockFields">,
  row: Pick<EntryRow, "area" | "collection" | "data">,
): Record<string, unknown> {
  const chosen = job.omitHiddenBlockFields ?? {};
  const fields =
    row.area === "content" && row.collection !== null && Object.hasOwn(chosen, row.collection)
      ? chosen[row.collection]
      : undefined;
  return fields === undefined ? row.data : omitHiddenBlocksIn(row.data, fields);
}

/** The request an entry stands for in a run of `route`: its fields, locale, target id and, for a medium, its staged file. */
export async function requestOf(
  blobs: Blobstore,
  route: TransferRoute,
  row: EntryRow,
  target: string | null,
): Promise<Result<Omit<LoadedEntry, "actor" | "transferJob" | "remap" | "importedDocument">, KestrelError>> {
  const id: Record<string, string> = target === null || route.kind === "set" ? {} : { id: target };
  const plain = (body: Record<string, unknown>, query: Record<string, unknown> = {}) =>
    ok({ params: id, body, query, payload: { ...query, ...body }, files: [] });
  const data = row.data;
  switch (route.kind) {
    case "create":
    case "update":
    case "set":
      return plain({ ...data }, row.locale === null ? {} : { locale: row.locale });
    case "details":
      return plain({ ...data }, row.locale === null ? {} : { locale: row.locale });
    case "framing":
      return plain({ ...data });
    case "user":
      return plain({ username: data.username, roles: data.roles, active: data.active });
    case "updateUser":
      return plain({ roles: data.roles });
    case "activateUser":
    case "deactivateUser":
      return plain({});
    case "upload": {
      const bytes = await stagedFile(blobs, row);
      if (isErr(bytes)) return bytes;
      const body: Record<string, unknown> = {};
      if (data.folder !== null && data.folder !== undefined) body.folder = data.folder;
      if (data.provenance !== null && data.provenance !== undefined) body.provenance = JSON.stringify(data.provenance);
      if (typeof data.filename === "string") body.filename = data.filename;
      const filename = typeof data.filename === "string" ? data.filename : "file";
      const contentType = typeof data.contentType === "string" ? data.contentType : "application/octet-stream";
      return ok({
        params: id,
        body,
        query: {},
        payload: { ...body },
        files: [{ field: "file", filename, contentType, data: bytes.value }],
      });
    }
  }
  return err(failure("INTERNAL", `transfer/default: the route ${route.pipeline} has no request shape`));
}

/** Every entry of a job as the planning reads it, page by page; `withData` adds a medium's texts and a user's flag. */
export async function compactRows(
  db: Persistence,
  job: JobRow,
  withData: boolean,
  pace: Pace = createPacer(),
): Promise<Result<CompactRow[], KestrelError>> {
  const rows: CompactRow[] = [];
  const manifest = job.manifest;
  const slugField = (collection: string | null): string | undefined => {
    if (collection === null || typeof manifest !== "object" || manifest === null || !("areas" in manifest))
      return undefined;
    const areas: unknown = manifest.areas;
    if (
      typeof areas !== "object" ||
      areas === null ||
      !("content" in areas) ||
      typeof areas.content !== "object" ||
      areas.content === null
    )
      return undefined;
    const declared: unknown = Object.entries(areas.content).find(([name]) => name === collection)?.[1];
    if (
      typeof declared !== "object" ||
      declared === null ||
      !("fields" in declared) ||
      typeof declared.fields !== "object" ||
      declared.fields === null
    )
      return undefined;
    return Object.entries(declared.fields).find(([, type]) => type === "slug")?.[0];
  };
  let after = -1;
  for (let limit = FIRST_PAGE; ;) {
    await pace();
    const asked = performance.now();
    const page = await db.findMany<EntryRow>(
      ENTRIES,
      { jobId: job.id, n: { gt: after } },
      { sort: { n: "asc" }, limit },
    );
    if (isErr(page)) return page;
    const slow = performance.now() - asked > SLOW_PAGE_MS;
    for (const row of page.value.items) {
      await pace();
      const slugKey = slugField(row.collection);
      const slug = slugKey === undefined ? undefined : row.data[slugKey];
      rows.push({
        id: row.id,
        n: row.n,
        area: row.area,
        collection: row.collection,
        locale: row.locale,
        sourceId: row.sourceId,
        check: row.check,
        outcome: row.outcome,
        ...(typeof slug === "string" ? { slug } : {}),
        ...(withData && row.area === "media" ? { texts: texts(row.data.locales) } : {}),
        ...(withData && row.area === "users" && typeof row.data.active === "boolean"
          ? { active: row.data.active }
          : {}),
      });
    }
    if (page.value.items.length < limit) return ok(rows);
    after = page.value.items.at(-1)?.n ?? after;
    limit = slow ? Math.max(1, Math.floor(limit / 2)) : Math.min(PAGE, limit * 2);
  }
}

/** Which of the reference keys `<target>:<id>` the target system holds, asked through `content@1` and `media@1`. */
export async function storedKeys(
  deps: { content?: Content; media?: MediaFiles },
  keys: readonly string[],
  pace: Pace = createPacer(),
): Promise<Result<Set<string>, KestrelError>> {
  const stored = new Set<string>();
  for (const key of keys) {
    await pace();
    const colon = key.indexOf(":");
    const target = key.slice(0, colon);
    const id = key.slice(colon + 1);
    if (target === "media") {
      const file = deps.media === undefined ? null : await deps.media.file(id);
      if (file !== null && isErr(file) && causedOutsideEntry(file.error)) return err(file.error);
      if (file !== null && !isErr(file) && file.value !== null) stored.add(key);
    } else {
      const doc = deps.content === undefined ? null : await deps.content.get(target, id);
      if (doc !== null && isErr(doc) && causedOutsideEntry(doc.error)) return err(doc.error);
      if (doc !== null && !isErr(doc) && doc.value !== null) stored.add(key);
    }
  }
  return ok(stored);
}

/** The ids of the stored documents that hold the text or number of a content entry in one of the collection's unique fields. */
export async function uniqueMatches(
  content: Pick<Content, "model" | "list">,
  { collection, locale, data }: Pick<EntryRow, "collection" | "locale" | "data">,
): Promise<Result<string[], KestrelError>> {
  if (collection === null) return ok([]);
  const { locales, types } = content.model();
  const at = locale !== null && locales?.includes(locale) === true ? { locale } : {};
  const matches = new Set<string>();
  for (const [field, raw] of Object.entries(types[collection]?.fields ?? {})) {
    const value = data[field];
    if (contentFieldDefinition(raw).unique !== true || (typeof value !== "string" && typeof value !== "number"))
      continue;
    const found = await content.list(collection, { [field]: value }, { limit: 2, ...at });
    if (isErr(found) && causedOutsideEntry(found.error)) return found;
    if (!isErr(found) && found.value.items[0] !== undefined) matches.add(found.value.items[0].id);
  }
  return ok([...matches]);
}

/**
 * The id of the stored document or medium that an entry refused by the check stands for: the one under its target id, for
 * a document else the one that holds the same text or number in a unique field, as `content.planImport` matches it.
 * `undefined` when nothing is stored, when its unique fields lead to different documents, and, for a run that ended with
 * `status` 401 or 403, when nothing is stored under the id: whoever may not write the collection learns nothing about its
 * values.
 */
export async function storedIdOf(
  deps: { content?: Content; media?: MediaFiles },
  row: Pick<EntryRow, "area" | "collection" | "locale" | "targetId" | "data">,
  status: number,
): Promise<Result<string | undefined, KestrelError>> {
  const { area, collection, targetId } = row;
  if (area === "media" && targetId !== null) {
    const stored = await storedKeys(deps, [`media:${targetId}`]);
    return isErr(stored) ? stored : ok(stored.value.size > 0 ? targetId : undefined);
  }
  if (area !== "content" || collection === null || deps.content === undefined) return ok(undefined);
  const own = await deps.content.get(collection, targetId ?? undefined);
  if (isErr(own) && causedOutsideEntry(own.error)) return own;
  if (!isErr(own) && own.value !== null) return ok(own.value.id);
  if (status === 401 || status === 403) return ok(undefined);
  const matches = await uniqueMatches(deps.content, row);
  return isErr(matches) ? matches : ok(matches.value.length === 1 ? matches.value[0] : undefined);
}
