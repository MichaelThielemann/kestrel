import { z } from "zod";

const MIB = 1024 * 1024;

const KINDS = [
  "create",
  "update",
  "set",
  "upload",
  "details",
  "framing",
  "user",
  "updateUser",
  "activateUser",
  "deactivateUser",
] as const;

const routeSchema = z
  .object({
    pipeline: z
      .string()
      .regex(
        /^import[A-Z][A-Za-z0-9]*$/,
        'an import pipeline name starts with "import" and a capital letter, e.g. "importCreatePage"',
      ),
    save: z.string().min(1),
    kind: z.enum(KINDS),
    collection: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/)
      .optional(),
  })
  .strict()
  .refine(
    (route) =>
      (route.kind === "create" || route.kind === "update" || route.kind === "set") === (route.collection !== undefined),
    { message: "a create, update or set route names its collection, and no other route does", path: ["collection"] },
  )
  .refine((route) => route.collection !== "media" && route.collection !== "users", {
    message:
      "a content collection named media or users cannot be told apart from the media and users areas of a transfer file",
    path: ["collection"],
  });
const GIB = 1024 * MIB;

const exportRouteSchema = z
  .object({
    pipeline: z
      .string()
      .regex(
        /^export[A-Z][A-Za-z0-9]*$/,
        'an export pipeline name starts with "export" and a capital letter, e.g. "exportPages"',
      ),
    read: z.string().min(1),
    area: z.enum(["content", "media", "users"]),
    collection: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/)
      .optional(),
    blockFields: z
      .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/))
      .min(1)
      .optional(),
  })
  .strict()
  .refine((route) => (route.area === "content") === (route.collection !== undefined), {
    message: "a content route names its collection, and no other route does",
    path: ["collection"],
  })
  .refine((route) => route.blockFields === undefined || route.area === "content", {
    message: "only a content route names block fields",
    path: ["blockFields"],
  })
  .refine((route) => route.blockFields === undefined || new Set(route.blockFields).size === route.blockFields.length, {
    message: "a block field is named twice",
    path: ["blockFields"],
  });

/** The config of transfer/default: where it keeps staged data, and the limits every upload and every staged file is held to. */
export const configSchema = z
  .object({
    prefix: z
      .string()
      .regex(/^([A-Za-z0-9._-]+\/)+$/, 'prefix must be one or more "<segment>/" parts, e.g. "transfer/"')
      .default("transfer/")
      .describe(
        "The blobstore prefix under which upload parts and staged media files are kept; it must not be served publicly",
      ),
    maxArchiveBytes: z
      .number()
      .int()
      .positive()
      .default(GIB)
      .describe("The largest upload, as declared when it is created"),
    maxUncompressedBytes: z
      .number()
      .int()
      .positive()
      .default(4 * GIB)
      .describe("The most bytes all members of an archive may inflate to together, counted while inflating"),
    maxEntries: z
      .number()
      .int()
      .positive()
      .max(65_534)
      .default(65_000)
      .describe("The most members an archive may have"),
    maxImportEntries: z
      .number()
      .int()
      .positive()
      .default(100_000)
      .describe("The most entries all JSON Lines members of a file may hold together"),
    maxEntryBytes: z
      .number()
      .int()
      .positive()
      .default(8 * MIB)
      .describe("The longest line of a JSON Lines member"),
    maxJsonBytes: z
      .number()
      .int()
      .positive()
      .default(64 * MIB)
      .describe("The largest file in the JSON shape, which is parsed whole"),
    maxParts: z.number().int().positive().default(10_000).describe("The most parts one upload may be sent in"),
    maxOpenUploads: z
      .number()
      .int()
      .positive()
      .default(2)
      .describe("The most uploads one user may have open, not yet staged"),
    uploadTtlSeconds: z
      .number()
      .int()
      .positive()
      .default(86_400)
      .describe("How long an upload and its parts are kept before transfer.sweep removes them"),
    exportTtlSeconds: z
      .number()
      .int()
      .positive()
      .default(86_400)
      .describe("How long a finished export is kept before transfer.sweep removes it"),
    jobRetentionDays: z
      .number()
      .int()
      .positive()
      .default(30)
      .describe("How long a finished job, its entries and its staged files are kept"),
    maxAttempts: z
      .number()
      .int()
      .positive()
      .default(3)
      .describe("How often an entry is tried before it counts as failed"),
    stuckAfterSeconds: z
      .number()
      .int()
      .positive()
      .default(900)
      .describe("After how long a claimed entry without an outcome is tried again"),
    raiseBatch: z
      .number()
      .int()
      .positive()
      .max(10_000)
      .default(200)
      .describe("The most entries of a job transfer.advance takes in one call"),
    exportPartBytes: z
      .number()
      .int()
      .positive()
      .default(8 * MIB)
      .describe("The most bytes of a finished export one download part carries"),
    exports: z
      .array(exportRouteSchema)
      .default([])
      .describe(
        "The export pipelines: per pipeline the read pipeline it mirrors, its area and, for content, the collection and the json fields that hold block trees (blockFields), which an export with omitHiddenBlocks leaves the hidden blocks out of; the same list deriveTransferPipelines derives them from",
      ),
    routes: z
      .array(routeSchema)
      .default([])
      .describe(
        "The import pipelines: per pipeline the save pipeline it mirrors, what it writes and, for content, the collection; the same list deriveTransferPipelines derives them from",
      ),
  })
  .strict()
  .refine((config) => config.maxEntryBytes <= config.maxUncompressedBytes, {
    message: "maxEntryBytes must not exceed maxUncompressedBytes",
    path: ["maxEntryBytes"],
  })
  .refine((config) => new Set(config.routes.map((route) => route.pipeline)).size === config.routes.length, {
    message: "an import pipeline is named by two routes",
    path: ["routes"],
  })
  .refine(
    (config) =>
      new Set(config.routes.map((route) => `${route.kind}:${route.collection ?? ""}`)).size === config.routes.length,
    { message: "two routes have the same kind and collection", path: ["routes"] },
  )
  .refine((config) => new Set(config.exports.map((route) => route.pipeline)).size === config.exports.length, {
    message: "an export pipeline is named by two routes",
    path: ["exports"],
  })
  .refine(
    (config) =>
      new Set(config.exports.map((route) => `${route.area}:${route.collection ?? ""}`)).size === config.exports.length,
    { message: "two export routes read the same area and collection", path: ["exports"] },
  );

/** The parsed config of transfer/default. */
export type TransferConfig = z.output<typeof configSchema>;
