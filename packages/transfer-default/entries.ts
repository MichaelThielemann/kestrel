import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr } from "@michaelthielemann/kestrel/result";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { z } from "zod";
import {
  contentEntrySchema,
  firstIssue,
  mediaEntrySchema,
  userEntrySchema,
  type ContentEntry,
  type Manifest,
  type MediaEntry,
} from "./format.ts";
import type { TransferFileReason } from "./reasons.ts";
import { ENTRIES, UNSCHEDULED, type Area, type Counts, type EntryRow, type Refusal } from "./store.ts";

const BATCH = 200;

/** Where an entry was read: the member and, for JSON Lines, the line. */
export interface Origin {
  member: string;
  line?: number;
}

type Outcome = Refusal | { error: KestrelError } | null;

/**
 * Validates the entries of one staged file against the format and its manifest and writes them as rows of
 * `transfer_entries`, numbered in the order they come. Refuses an entry that does not match its schema, an id that
 * occurs twice in an area, a media file named twice, and more entries than `maxImportEntries`.
 */
export class EntryWriter {
  readonly counts: Counts = { content: {}, media: 0, framing: 0, users: 0 };
  readonly mediaFiles = new Map<string, string>();
  private readonly ids = new Map<string, Set<string>>();
  private readonly schemas = new Map<string, z.ZodType<ContentEntry>>();
  private rows: Array<Omit<EntryRow, "id">> = [];
  private next = 0;

  private readonly db: Persistence;
  private readonly jobId: string;
  private readonly manifest: Manifest;
  private readonly maxImportEntries: number;
  private readonly defaultLocale: string | undefined;

  constructor(db: Persistence, jobId: string, manifest: Manifest, maxImportEntries: number, defaultLocale?: string) {
    this.db = db;
    this.jobId = jobId;
    this.manifest = manifest;
    this.maxImportEntries = maxImportEntries;
    this.defaultLocale = defaultLocale;
  }

  private refuse(reason: TransferFileReason, message: string, origin: Origin): Refusal {
    return { reason, message, member: origin.member, ...(origin.line === undefined ? {} : { line: origin.line }) };
  }

  private firstUse(area: string, id: string): boolean {
    const seen = this.ids.get(area) ?? new Set<string>();
    this.ids.set(area, seen);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  }

  private async push(
    area: Area,
    fields: Pick<EntryRow, "collection" | "locale" | "sourceId" | "file" | "data">,
  ): Promise<Outcome> {
    this.rows.push({
      jobId: this.jobId,
      n: this.next,
      area,
      state: "staged",
      ...fields,
      ...UNSCHEDULED,
      passes: [],
      updatedAt: 0,
    });
    this.next++;
    return this.rows.length >= BATCH ? this.flush() : null;
  }

  private counted(origin: Origin): Refusal | null {
    if (this.next < this.maxImportEntries) return null;
    return {
      ...this.refuse("limit", `the file holds more than ${this.maxImportEntries} entries`, origin),
      limit: "maxImportEntries",
    };
  }

  /** Writes the rows not yet written. */
  async flush(): Promise<Outcome> {
    if (this.rows.length === 0) return null;
    const written = await this.db.createMany(ENTRIES, this.rows);
    this.rows = [];
    return isErr(written) ? { error: written.error } : null;
  }

  /**
   * One document of `collection`: one entry per locale, the default locale of the site first, since the first entry
   * creates the document and one that goes live needs that language; the others in the order the manifest lists them.
   */
  async content(collection: string, value: unknown, origin: Origin): Promise<Outcome> {
    const declared = this.manifest.areas.content?.[collection];
    if (declared === undefined)
      return this.refuse("invalid-entry", `the collection "${collection}" is not in the manifest`, origin);
    let schema = this.schemas.get(collection);
    if (schema === undefined) {
      schema = contentEntrySchema(declared);
      this.schemas.set(collection, schema);
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) return this.refuse("invalid-entry", firstIssue(parsed.error), origin);
    const entry = parsed.data;
    const sourceId = entry.id ?? null;
    if (sourceId !== null && !this.firstUse(`content:${collection}`, sourceId))
      return this.refuse("duplicate-id", `the id ${sourceId} occurs twice in "${collection}"`, origin);
    if (sourceId === null && !this.firstUse(`content:${collection}`, ""))
      return this.refuse("duplicate-id", `the single type "${collection}" occurs twice`, origin);
    const present = declared.locales.filter((locale) => Object.hasOwn(entry.locales, locale));
    const locales = [
      ...present.filter((locale) => locale === this.defaultLocale),
      ...present.filter((locale) => locale !== this.defaultLocale),
    ];
    if (locales.length === 0) return this.refuse("invalid-entry", "a document without any locale", origin);
    for (const locale of locales) {
      const limited = this.counted(origin);
      if (limited !== null) return limited;
      const outcome = await this.push("content", {
        collection,
        locale,
        sourceId,
        file: null,
        data: entry.locales[locale] ?? {},
      });
      if (outcome !== null) return outcome;
    }
    this.counts.content[collection] = (this.counts.content[collection] ?? 0) + 1;
    return null;
  }

  /** One media item; its framing, when it has one, as an entry of its own after it. */
  async media(value: unknown, origin: Origin, stagedFile: (entry: MediaEntry) => string[]): Promise<Outcome> {
    const parsed = mediaEntrySchema.safeParse(value);
    if (!parsed.success) return this.refuse("invalid-entry", firstIssue(parsed.error), origin);
    const { framing, ...entry } = parsed.data;
    if (!this.firstUse("media", entry.id))
      return this.refuse("duplicate-id", `the id ${entry.id} occurs twice in media`, origin);
    if (this.mediaFiles.has(entry.file))
      return this.refuse("invalid-entry", `the file ${entry.file} belongs to two media entries`, origin);
    this.mediaFiles.set(entry.file, entry.checksum);
    const limited = this.counted(origin);
    if (limited !== null) return limited;
    const outcome = await this.push("media", {
      collection: null,
      locale: null,
      sourceId: entry.id,
      file: stagedFile(parsed.data),
      data: entry,
    });
    if (outcome !== null) return outcome;
    this.counts.media++;
    if (framing === undefined) return null;
    const framingLimited = this.counted(origin);
    if (framingLimited !== null) return framingLimited;
    this.counts.framing++;
    return this.push("framing", { collection: null, locale: null, sourceId: entry.id, file: null, data: framing });
  }

  /** One user. */
  async user(value: unknown, origin: Origin): Promise<Outcome> {
    const parsed = userEntrySchema.safeParse(value);
    if (!parsed.success) return this.refuse("invalid-entry", firstIssue(parsed.error), origin);
    if (!this.firstUse("users", parsed.data.id))
      return this.refuse("duplicate-id", `the id ${parsed.data.id} occurs twice in users`, origin);
    if (!this.firstUse("usernames", parsed.data.username))
      return this.refuse("duplicate-id", "a username occurs twice in users", origin);
    const limited = this.counted(origin);
    if (limited !== null) return limited;
    this.counts.users++;
    return this.push("users", {
      collection: null,
      locale: null,
      sourceId: parsed.data.id,
      file: null,
      data: parsed.data,
    });
  }

  /** Whether every area holds as many entries as the manifest says. */
  countsProblem(): string | null {
    const areas = this.manifest.areas;
    for (const [collection, declared] of Object.entries(areas.content ?? {})) {
      const found = this.counts.content[collection] ?? 0;
      if (found !== declared.count)
        return `the manifest counts ${declared.count} documents in "${collection}", the file holds ${found}`;
    }
    if ((areas.media?.count ?? 0) !== this.counts.media)
      return `the manifest counts ${areas.media?.count ?? 0} media items, the file holds ${this.counts.media}`;
    if ((areas.users?.count ?? 0) !== this.counts.users)
      return `the manifest counts ${areas.users?.count ?? 0} users, the file holds ${this.counts.users}`;
    return null;
  }
}
