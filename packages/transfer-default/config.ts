import { z } from "zod";

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** The config of transfer/default: where it keeps staged data, and the limits every upload and every staged file is held to. */
export const configSchema = z
  .object({
    prefix: z.string().regex(/^([A-Za-z0-9._-]+\/)+$/, 'prefix must be one or more "<segment>/" parts, e.g. "transfer/"').default("transfer/").describe("The blobstore prefix under which upload parts and staged media files are kept; it must not be served publicly"),
    maxArchiveBytes: z.number().int().positive().default(GIB).describe("The largest upload, as declared when it is created"),
    maxUncompressedBytes: z.number().int().positive().default(4 * GIB).describe("The most bytes all members of an archive may inflate to together, counted while inflating"),
    maxEntries: z.number().int().positive().max(65_534).default(65_000).describe("The most members an archive may have"),
    maxImportEntries: z.number().int().positive().default(100_000).describe("The most entries all JSON Lines members of a file may hold together"),
    maxEntryBytes: z.number().int().positive().default(8 * MIB).describe("The longest line of a JSON Lines member"),
    maxJsonBytes: z.number().int().positive().default(64 * MIB).describe("The largest file in the JSON shape, which is parsed whole"),
    maxParts: z.number().int().positive().default(10_000).describe("The most parts one upload may be sent in"),
    maxOpenUploads: z.number().int().positive().default(2).describe("The most uploads one user may have open, not yet staged"),
    uploadTtlSeconds: z.number().int().positive().default(86_400).describe("How long an upload and its parts are kept before transfer.sweep removes them"),
    exportTtlSeconds: z.number().int().positive().default(86_400).describe("How long a finished export is kept before transfer.sweep removes it"),
    jobRetentionDays: z.number().int().positive().default(30).describe("How long a finished job, its entries and its staged files are kept"),
    maxAttempts: z.number().int().positive().default(3).describe("How often an entry is tried before it counts as failed"),
    stuckAfterSeconds: z.number().int().positive().default(900).describe("After how long a claimed entry without an outcome is tried again"),
  })
  .strict()
  .refine((config) => config.maxEntryBytes <= config.maxUncompressedBytes, { message: "maxEntryBytes must not exceed maxUncompressedBytes", path: ["maxEntryBytes"] });

/** The parsed config of transfer/default. */
export type TransferConfig = z.output<typeof configSchema>;
