import {
  JSON_DEPTH_LIMIT,
  nestsTooDeep,
  TOO_DEEP_CAUSE,
  TOO_DEEP_FIX,
} from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import { correctFolder, correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import {
  isLongerThan,
  LENGTH_LIMITS,
  MAX_LENGTH_KEYWORD,
  tooLongSentence,
} from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { isGeneratedId } from "@michaelthielemann/kestrel-contracts/helpers/transfer";
import { z } from "zod";

/** The value of `manifest.format` in every transfer file. */
export const FORMAT = "kestrel-transfer";

/** The format version this package writes and reads. */
export const FORMAT_VERSION = 1;

const NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const LOCALE = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FILE_MEMBER = /^files\/(0|[1-9][0-9]{0,8})$/;

const uuid = z.string().refine(isGeneratedId, { message: "must be a lower-case UUID" });
/** The `params.reason` of what the schema of a document says about a value of a `ref` field that is not an id. */
export const NOT_A_REFERENCE = "not-a-reference";

const SHOWN_VALUE = 60;

function shownValue(value: unknown): string {
  const text = String(value);
  const start = Array.from(text.slice(0, 2 * SHOWN_VALUE + 2));
  return JSON.stringify(start.length > SHOWN_VALUE ? `${start.slice(0, SHOWN_VALUE).join("")}\u2026` : text);
}

const reference = z.string().refine(isGeneratedId, {
  params: { reason: NOT_A_REFERENCE },
  error: (issue) => `${shownValue(issue.input)} is not an id (a lower-case UUID)`,
});
const name = z.string().regex(NAME, "must be a name of letters, digits, _ and -, starting with a letter or _");
const locale = z.string().regex(LOCALE, "must be a language tag such as en or de-CH");
const count = z.number().int().min(0);
const sha256 = z.string().regex(SHA256, "must be a lower-case hex SHA-256").max(LENGTH_LIMITS.checksum);

const textOf = (limit: number, stored: (value: string) => string) =>
  z.string().refine((value) => !isLongerThan(stored(value), limit), {
    params: { limit },
    error: (issue) => (typeof issue.input === "string" ? tooLongSentence(stored(issue.input), limit) : undefined),
  });
const storedName = (value: string): string => correctName(value).value;
const accountName = textOf(LENGTH_LIMITS.accountName, storedName)
  .min(1)
  .meta({ [MAX_LENGTH_KEYWORD]: LENGTH_LIMITS.accountName });
const roleName = textOf(LENGTH_LIMITS.roleName, storedName)
  .min(1)
  .meta({ [MAX_LENGTH_KEYWORD]: LENGTH_LIMITS.roleName });
const folder = textOf(LENGTH_LIMITS.mediaFolder, (value) => correctFolder(value).value).meta({
  [MAX_LENGTH_KEYWORD]: LENGTH_LIMITS.mediaFolder,
});
const aiTool = textOf(LENGTH_LIMITS.aiTool, (value) => value);

/** The content field types a manifest may name; the same as `content@1`'s. */
export const FIELD_TYPES = ["text", "richtext", "number", "boolean", "date", "slug", "json", "enum", "ref"] as const;

const collectionManifest = z
  .object({
    kind: z.enum(["single", "multi"]),
    locales: z.array(locale).min(1),
    fields: z.record(name, z.enum(FIELD_TYPES)),
    count,
    hiddenBlocksOmitted: z.array(name).min(1).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.hiddenBlocksOmitted?.forEach((field, index) => {
      const type = Object.hasOwn(value.fields, field) ? value.fields[field] : undefined;
      if (type !== "json")
        ctx.addIssue({
          code: "custom",
          path: ["hiddenBlocksOmitted", index],
          message: `must name a json field of the collection, and "${field}" is ${type === undefined ? "not one of its fields" : `a ${type} field`}`,
        });
      else if (seen.has(field))
        ctx.addIssue({ code: "custom", path: ["hiddenBlocksOmitted", index], message: `names "${field}" twice` });
      seen.add(field);
    });
  });

/** The manifest of a transfer file: what it holds, in which model, and in the archive shape the checksum of every member. */
export const manifestSchema = z
  .object({
    format: z.literal(FORMAT),
    formatVersion: z.literal(FORMAT_VERSION),
    kestrelVersion: z.string().min(1).max(64),
    createdAt: z.iso.datetime(),
    areas: z
      .object({
        content: z.record(name, collectionManifest).optional(),
        media: z.object({ count }).strict().optional(),
        users: z.object({ count }).strict().optional(),
      })
      .strict(),
    members: z.record(z.string().min(1).max(255), z.object({ sha256, bytes: count }).strict()).optional(),
  })
  .strict();

/** The manifest of a transfer file. */
export type Manifest = z.output<typeof manifestSchema>;

/** The manifest's entry for one content collection. */
export type CollectionManifest = z.output<typeof collectionManifest>;

const rect = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).strict();

/** The framing of an image as `images-default` stores it: a focus rectangle or `null`, and manual crops keyed by ratio. */
export const framingSchema = z
  .object({ focus: rect.nullable(), crops: z.record(z.string().min(1).max(16), rect) })
  .strict();

const originName = aiTool
  .refine((value) => value.trim() !== "", { message: "must not be blank" })
  .meta({ maxLength: LENGTH_LIMITS.aiTool });
const provenanceName = aiTool.meta({ maxLength: LENGTH_LIMITS.aiTool }).optional();

/** Where one text came from, as `media-default` records it per text field and locale. */
export const textOriginSchema = z
  .object({ kind: z.enum(["ai", "mixed"]), tool: originName, model: originName })
  .strict();

const TEXT_FIELDS = ["alt", "title", "description"] as const;
const texts = z
  .object({
    alt: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    textOrigin: z
      .object({
        alt: textOriginSchema.optional(),
        title: textOriginSchema.optional(),
        description: textOriginSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const field of TEXT_FIELDS) {
      const text = value[field];
      if (value.textOrigin?.[field] !== undefined && (typeof text !== "string" || text === ""))
        ctx.addIssue({
          code: "custom",
          path: ["textOrigin", field],
          message: `an origin needs the ${field} text in the same locale`,
        });
    }
  });

/** One media item: its file member, where and under which name it is filed, its texts per locale with their optional origins, and its optional framing. */
export const mediaEntrySchema = z
  .object({
    id: uuid,
    file: z.string().regex(FILE_MEMBER, 'must be "files/<n>"'),
    filename: z.string().min(1),
    folder,
    contentType: z.string().min(1).max(255),
    checksum: sha256,
    provenance: z
      .object({
        origin: z.enum(["human", "ai", "mixed", "unknown"]),
        tool: provenanceName,
        model: provenanceName,
        at: z.number().int().min(0).optional(),
      })
      .strict()
      .nullable(),
    locales: z.record(locale, texts),
    framing: framingSchema.optional(),
  })
  .strict();

/** One media entry of a transfer file. */
export type MediaEntry = z.output<typeof mediaEntrySchema>;

/** One user: never a password, a hash, a secret, a session or a token. */
export const userEntrySchema = z
  .object({
    id: uuid,
    username: accountName,
    roles: z.array(roleName),
    active: z.boolean(),
  })
  .strict();

/** One user entry of a transfer file. */
export type UserEntry = z.output<typeof userEntrySchema>;

/** One content document: its id (absent for a single type) and its fields per locale. */
export interface ContentEntry {
  id?: string;
  locales: Partial<Record<string, Record<string, unknown>>>;
}

const fieldValue = z.unknown().superRefine((value, ctx) => {
  if (nestsTooDeep(value))
    ctx.addIssue({
      code: "custom",
      message: `${TOO_DEEP_CAUSE}; ${TOO_DEEP_FIX}`,
      params: { limit: JSON_DEPTH_LIMIT },
    });
});

/** The schema of one document of `collection` as the manifest describes it: only its locales and fields, a `ref` field holding a UUID or `null`, and no value deeper than a write takes. */
export function contentEntrySchema(collection: CollectionManifest): z.ZodType<ContentEntry> {
  const fields: Record<string, z.ZodType> = {};
  for (const [field, type] of Object.entries(collection.fields))
    fields[field] = (type === "ref" ? reference.nullable() : fieldValue).optional();
  const values = z.object(fields).strict();
  const locales = z.partialRecord(z.enum(collection.locales), values);
  return collection.kind === "multi" ? z.object({ id: uuid, locales }).strict() : z.object({ locales }).strict();
}

/** The file in its JSON shape: the manifest without member checksums, the documents per collection and the users; media need the archive shape. */
export const jsonFileSchema = z
  .object({
    manifest: z.unknown(),
    content: z.record(name, z.array(z.unknown())).optional(),
    media: z.array(z.unknown()).max(0, "media need the archive shape; the JSON shape carries no files").optional(),
    users: z.array(z.unknown()).optional(),
  })
  .strict();

/** The member name of a collection's documents in the archive shape. */
export function contentMember(collection: string): string {
  return `content/${collection}.jsonl`;
}

/** The member names of the archive shape that hold entries. */
export const USERS_MEMBER = "users.jsonl";
export const MEDIA_MEMBER = "media.jsonl";
export const MANIFEST_MEMBER = "manifest.json";

/** Whether `member` names a media file of the archive shape. */
export function isFileMember(member: string): boolean {
  return FILE_MEMBER.test(member);
}

/** The first problem zod found, as one readable line naming where it is. */
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return "invalid";
  const path = issue.path.map(String).join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}

/**
 * Reads the manifest. A different `format` (reason `format`) or a `formatVersion` this package does not read (reason
 * `format-version`) is refused with a message naming both; anything else that does not match the schema with its
 * first problem.
 */
export function parseManifest(
  value: unknown,
): { ok: true; manifest: Manifest } | { ok: false; reason: "format" | "format-version"; message: string } {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const format: unknown = Reflect.get(value, "format");
    const version: unknown = Reflect.get(value, "formatVersion");
    if (format !== FORMAT)
      return {
        ok: false,
        reason: "format",
        message: `the file is not a ${FORMAT} file (format ${JSON.stringify(format ?? null)})`,
      };
    if (version !== FORMAT_VERSION)
      return {
        ok: false,
        reason: "format-version",
        message: `the file has format version ${JSON.stringify(version ?? null)}; this site reads format version ${FORMAT_VERSION}`,
      };
  }
  const parsed = manifestSchema.safeParse(value);
  return parsed.success
    ? { ok: true, manifest: parsed.data }
    : { ok: false, reason: "format", message: `manifest: ${firstIssue(parsed.error)}` };
}
