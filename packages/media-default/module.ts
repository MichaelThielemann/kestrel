import { z } from "zod";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { AUTHZ, type AuthzError } from "@michaelthielemann/kestrel-contracts/authz";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { MEDIA } from "@michaelthielemann/kestrel-contracts/media";
import { MEDIA_VIEW } from "@michaelthielemann/kestrel-contracts/media-view";
import "@michaelthielemann/kestrel-contracts/searchedFields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { binaryResult, first, stepFactory, type Context, type StepResult } from "@michaelthielemann/kestrel/context";
import { defineModule, type ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import {
  correctedOutput,
  NOTES_CORRECTIONS,
  unmergedCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import {
  BREAK_REFERENCES,
  REFERENCES_CONSENT_PER_ID,
} from "@michaelthielemann/kestrel-contracts/helpers/deleteRefusals";
import { correctFolder } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import { LENGTH_LIMITS } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { guardStorage } from "@michaelthielemann/kestrel-contracts/helpers/shape-migrations";
import {
  AI_TOOL_TOO_LONG,
  FOLDER_INPUT,
  FOLDER_TOO_LONG,
  KEPT_FIELD,
  MEDIA_ITEM_SCHEMA,
  PROVENANCE_INPUT,
  PUBLIC_SYNC_SCHEMA,
  RECONCILE_SCHEMA,
  STRIP_STORED_SCHEMA,
  TEXTS_INPUT,
  TEXTS_REFUSED,
  TOO_LONG,
  UPLOAD_TOO_LONG,
} from "./schemas.ts";
import { SEARCHED_TEXT_FIELDS } from "./searchTexts.ts";
import { storage } from "./storage.ts";
import { createFolder, renameFolder } from "./folders.steps.ts";
import { removeItem } from "./removal.steps.ts";
import { expectTexts, importTexts, localeOf, updateItem } from "./texts.steps.ts";
import { refusedWithId, replaceItem, upload, uploadWithId } from "./uploads.steps.ts";
import { areasOf, type BlobArea } from "./blobAreas.ts";
import {
  createMediaDefault,
  MEDIA_KINDS,
  publishedFileOf,
  SORTABLE,
  type ListOptions,
  type Media,
  type MediaKind,
  type MetadataStatus,
  type SortField,
  type TrashListOptions,
} from "./impl.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { PURGE_FAILURE_REASONS } from "./reasons.ts";

export type { BlobArea } from "./blobAreas.ts";
export {
  MEDIA_REASONS,
  PURGE_FAILURE_REASONS,
  TRASH_SKIP_REASONS,
  type MediaReason,
  type PurgeFailureReason,
  type TrashSkipReason,
} from "./reasons.ts";

const LARGE_FILE_THRESHOLD = 32 * 1024 * 1024;

export const configSchema = z
  .object({
    allowedTypes: z.array(z.string().min(1)).default(["image/*", "application/pdf"]),
    deniedTypes: z.array(z.string().min(1)).default(["image/svg+xml", "text/html", "application/xhtml+xml"]),
    maxBytes: z
      .number()
      .int()
      .positive()
      .default(5 * 1024 * 1024),
    maxPixels: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "The most pixels (width times height) an image sent to media.upload may have, read from its header; a larger one is refused with VALIDATION before anything is stored. Not checked when absent, by media.uploadWithId, or for AVIF, HEIC and TIFF, whose dimensions the header check does not read",
      ),
    locales: z.array(z.string().min(1)).default([]),
    defaultLocale: z.string().min(1).optional(),
    prefix: z
      .string()
      .regex(/^([A-Za-z0-9._-]+\/)+$/, 'prefix must be one or more "<segment>/" parts, e.g. "media/"')
      .default("media/"),
    publicPath: z
      .string()
      .regex(
        /^(\/[A-Za-z0-9._-]+)+$/,
        'publicPath must be "/" followed by path segments, without a trailing "/", e.g. "/media"',
      )
      .default("/media"),
    publicCopy: z
      .object({
        prefix: z
          .string()
          .regex(
            /^([A-Za-z0-9._-]+\/)*$/,
            'publicCopy.prefix must be "" or one or more "<segment>/" parts, e.g. "site/"',
          ),
      })
      .strict()
      .optional(),
    uploadStaleAfterMs: z.number().int().min(60000).default(900000),
    anonymousList: z.enum(["ids", "all"]).default("ids"),
    maxLimit: z.number().int().min(1).default(200),
    defaultLimit: z.number().int().min(1).optional(),
    listPermission: z
      .string()
      .min(1)
      .default("media.list")
      .describe(
        "The permission a signed-in caller needs to list the library or its folders when an authz module is loaded",
      ),
    stripImageMetadata: z
      .boolean()
      .default(true)
      .describe(
        "Remove EXIF (including GPS), XMP, IPTC, comments and embedded thumbnails from JPEG, PNG, WebP and GIF uploads before they are stored; the EXIF orientation is kept",
      ),
    unstrippableImages: z
      .enum(["reject", "store"])
      .default("reject")
      .describe(
        'What media.upload does, while stripImageMetadata is on, with an image whose metadata it cannot remove (AVIF, HEIC, HEIF, TIFF, JPEG XL, or a JPEG, PNG, WebP or GIF that cannot be read to its end): "reject" (default) refuses it with UNSUPPORTED, "store" stores it as sent and keeps its metadata; an item that is already stored is answered as before',
      ),
    trashRetentionDays: z
      .number()
      .int()
      .min(1)
      .default(30)
      .describe("How many days a trashed item is kept before media.selectExpiredTrash selects it for media.purge"),
    replaceOriginals: z
      .boolean()
      .default(false)
      .describe(
        "Allow media.replace to put new bytes under an existing item's id and URL, which lets media.serve answer originals with no-cache and an ETag (the sha256 of the stored bytes) instead of immutable. Turn it on only where every host that serves /media/ revalidates originals (for nginx, `Cache-Control: no-cache` on the /media/ location); a browser or CDN that loaded a file as immutable before keeps it for up to a year",
      ),
    storageMigrations: z
      .enum(["check", "apply"])
      .default("check")
      .describe(
        'What setup does with stored data in an older storage shape: "check" refuses to start and names the migration, "apply" runs the migrations that write no blobs. A migration that writes blobs, such as media-default:id-key-layout, never runs at start-up',
      ),
  })
  .strict()
  .refine((config) => config.defaultLimit === undefined || config.defaultLimit <= config.maxLimit, {
    message: "defaultLimit must not exceed maxLimit",
    path: ["defaultLimit"],
  });

/** The parts of the blob store media/default writes with `input` as its config. A host names them in `blobAreas` of its `ops` hook. */
export function blobAreas(input: unknown): BlobArea[] {
  const { prefix, publicPath, publicCopy } = configSchema.shape;
  return areasOf(z.object({ prefix, publicPath, publicCopy }).parse(input));
}

function isSortField(value: string): value is SortField {
  return (SORTABLE as readonly string[]).includes(value);
}

function isMediaKind(value: string): value is MediaKind {
  return (MEDIA_KINDS as readonly string[]).includes(value);
}

function idsFrom(value: unknown): string[] {
  const raw: string[] = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : typeof value === "string"
      ? [value]
      : [];
  return [
    ...new Set(
      raw
        .flatMap((v) => v.split(","))
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

function listOptions(payload: Record<string, unknown>, fallback: number): ListOptions & { locale?: string } {
  const options: ListOptions & { locale?: string } = { limit: fallback };
  const locale = first(payload.locale);
  if (locale !== undefined) options.locale = locale;
  const folder = first(payload.folder);
  if (folder !== undefined) options.folder = folder;
  const recursive = first(payload.recursive);
  if (payload.recursive === true || recursive === "true") options.recursive = true;
  const q = first(payload.q);
  if (q !== undefined) options.q = q;
  if (isTrue(payload.texts)) options.texts = true;
  const sort = first(payload.sort);
  if (sort !== undefined && sort !== "") {
    const desc = sort.startsWith("-");
    const field = desc ? sort.slice(1) : sort;
    if (isSortField(field)) {
      options.sortBy = field;
      options.direction = desc ? "desc" : "asc";
    }
  }
  const limit = Number(first(payload.limit));
  const offset = Number(first(payload.offset));
  if (Number.isInteger(limit) && limit > 0) options.limit = limit;
  if (Number.isInteger(offset) && offset >= 0) options.offset = offset;
  const type = first(payload.type);
  if (type !== undefined && isMediaKind(type)) options.mediaKind = type;
  return options;
}

const MAX_REQUEST_IDS = 200;
const IDS_REFUSAL = `ids must name 1 to ${MAX_REQUEST_IDS} media items`;
const SERVE_SUMMARY =
  "The file at its public URL (params.id, params.name); the name must be the one it was uploaded under";
const SERVE_ERRORS = { 404: "not found, not ready, or not the name the file was uploaded under" };

function requestedIds(ctx: Context): string[] | null {
  const ids = idsFrom(ctx.payload.ids);
  return ids.length === 0 || ids.length > MAX_REQUEST_IDS ? null : ids;
}

interface Skipped {
  id: string;
  reason: string;
}

function isSkipped(entry: unknown): entry is Skipped {
  return isRecord(entry) && typeof entry.id === "string" && typeof entry.reason === "string";
}

function earlierSelection(ctx: Context): { ids: string[]; skipped: Skipped[] } | null {
  if (!isRecord(ctx.result) || !Array.isArray(ctx.result.ids)) return null;
  const ids = ctx.result.ids.filter((id): id is string => typeof id === "string");
  const skipped = Array.isArray(ctx.result.skipped) ? ctx.result.skipped.filter(isSkipped) : [];
  return { ids, skipped };
}

function trashListOptions(payload: Record<string, unknown>, fallback: number): TrashListOptions {
  const options: TrashListOptions = { limit: fallback };
  const limit = Number(first(payload.limit));
  const offset = Number(first(payload.offset));
  if (Number.isInteger(limit) && limit > 0) options.limit = limit;
  if (Number.isInteger(offset) && offset >= 0) options.offset = offset;
  const q = first(payload.q);
  if (q !== undefined) options.q = q;
  if (isTrue(payload.texts)) options.texts = true;
  const locale = first(payload.locale);
  if (locale !== undefined) options.locale = locale;
  return options;
}

function isTrue(value: unknown): boolean {
  return value === true || first(value) === "true";
}

function searched({
  q,
  texts,
  folder,
  mediaKind,
}: Pick<ListOptions, "q" | "texts" | "folder" | "mediaKind">): { searchedFields: string[] } | undefined {
  const searchedFields = [
    ...(texts === true && q?.trim() ? SEARCHED_TEXT_FIELDS : []),
    ...(folder === undefined ? [] : ["folder"]),
    ...(mediaKind === undefined ? [] : ["contentType"]),
  ];
  return searchedFields.length === 0 ? undefined : { searchedFields };
}

type Instance = Media & {
  listAccess?: { permission: string; allowed: (identity: Identity) => Promise<Result<boolean, AuthzError>> };
  bootWarnings?: MetadataWarning[];
};

const UNCLEANABLE_LISTED = 10;
const GUIDE = '(docs/upgrading.md, "6.x → 7.0 › Media and images")';
type MetadataWarning = Required<Pick<ModuleWarningInput, "check" | "message" | "hint">>;

function metadataWarnings(status: MetadataStatus, unstrippableImages: "reject" | "store"): MetadataWarning[] {
  const found: MetadataWarning[] = [];
  if (status.pending > 0) {
    found.push({
      check: "metadata-pending",
      message: `media/default: ${status.pending} stored original(s) have not been checked for image metadata (EXIF, GPS position, camera) and may still publish it; one whose stored bytes are missing stays counted until its bytes are put back or it is trashed`,
      hint: `media.stripStored removes that metadata from the originals for good; back them up if no other copy exists, then run it behind authz.require:media.manage until its answer says pending: 0 ${GUIDE}`,
    });
  }
  if (unstrippableImages === "reject" && status.uncleanable.length > 0) {
    const ids = status.uncleanable
      .slice(0, UNCLEANABLE_LISTED)
      .map((item) => `${item.id} (${item.filename})`)
      .join(", ");
    const more =
      status.uncleanable.length > UNCLEANABLE_LISTED
        ? `, and ${status.uncleanable.length - UNCLEANABLE_LISTED} more`
        : "";
    found.push({
      check: "metadata-uncleanable",
      message: `media/default: ${status.uncleanable.length} stored original(s) are of a kind that unstrippableImages "reject" would refuse today (an AVIF, HEIC, HEIF, TIFF or JPEG XL image, or a file that cannot be read to its end), so their metadata cannot be removed: ${ids}${more}`,
      hint: `to delete the old files for good, save each again as JPEG or PNG, upload it and point its pages at the new item, then trash and purge the old one ${GUIDE}`,
    });
  }
  return found;
}

async function listRefusal(media: Instance, ctx: Context): Promise<StepResult | undefined> {
  if (media.anonymousListAllowed()) return undefined;
  if (!ctx.identity) return ctx.fail("UNAUTHENTICATED", ANONYMOUS_LIST_MESSAGE);
  if (media.listAccess === undefined) return undefined;
  const { permission, allowed: mayList } = media.listAccess;
  const allowed = await mayList(ctx.identity);
  if (isErr(allowed)) return ctx.fail(allowed.error);
  return allowed.value
    ? undefined
    : ctx.fail("FORBIDDEN", `media/default: listing the library needs the permission ${permission}`);
}

const ANONYMOUS_LIST_MESSAGE = "media/default: anonymous callers read media by id only – sign in to list the library";

const WRITTEN_ITEM_SCHEMA = correctedOutput(MEDIA_ITEM_SCHEMA);
const UPLOAD_RESULT_SCHEMA = correctedOutput({
  oneOf: [
    MEDIA_ITEM_SCHEMA,
    {
      type: "object",
      properties: {
        items: { type: "array", items: MEDIA_ITEM_SCHEMA },
        errors: {
          type: "array",
          items: {
            type: "object",
            properties: {
              filename: { type: "string" },
              status: { type: "number" },
              code: { type: "string" },
              message: { type: "string" },
              details: { type: "object", description: "the details of the error, when it has any" },
            },
            required: ["filename", "status", "code", "message"],
          },
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description:
            "the newly stored items only; an unchanged re-upload is in `items` but not here, and is not announced as an event",
        },
      },
      required: ["items", "errors", "ids"],
    },
  ],
});
const IDS_INPUT = {
  type: "object",
  properties: { ids: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_REQUEST_IDS } },
  required: ["ids"],
  additionalProperties: false,
};
const PURGE_INPUT = {
  ...IDS_INPUT,
  properties: { ...IDS_INPUT.properties, [BREAK_REFERENCES]: REFERENCES_CONSENT_PER_ID },
};
const SKIPPED_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      reason: {
        type: "string",
        description:
          "not_found, not_trashed or, from media.restore, delete_started (the delete of the item has begun, and its file may be gone) from media-default; an earlier step of a purge may add its own, such as referenced",
      },
    },
    required: ["id", "reason"],
  },
};
const TRASH_RESULT_SCHEMA = {
  type: "object",
  properties: {
    ids: { type: "array", items: { type: "string" }, description: "the ids the step acted on or selected" },
    skipped: SKIPPED_SCHEMA,
  },
  required: ["ids", "skipped"],
};
const UNCHANGED_SCHEMA = {
  type: "array",
  items: { type: "string" },
  description:
    "the ids in ids that were already in the target state before the step; they are handed on in ids, so a repeated step reaches every later step again",
};
const VERSIONS_SCHEMA = {
  type: "object",
  additionalProperties: { type: "integer", minimum: 0 },
  description:
    "per id in ids, the item's trash version after the step; it rises by one with every move into or out of the trash, which lets a later step tell which of two overlapping moves came last",
};
const failuresSchema = (description: string) => ({
  type: "array",
  items: {
    type: "object",
    properties: { id: { type: "string" }, message: { type: "string" } },
    required: ["id", "message"],
  },
  description,
});
const COPY_FAILED_SCHEMA = failuresSchema(
  "ids in ids whose public copy could not be removed (media.trash) or written (media.restore); they are in the target state, a repeated step finishes the copy, and the error is logged. Absent when none",
);
const FAILED_SCHEMA = failuresSchema(
  "ids whose move could not be made, with the store's message; each stays in the state it was in and is not in ids. When no id reached the target state and one failed, the step answers with the error instead. Absent when none",
);
const PURGE_RESULT_SCHEMA = {
  ...TRASH_RESULT_SCHEMA,
  properties: {
    ...TRASH_RESULT_SCHEMA.properties,
    failed: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          message: { type: "string" },
          reason: {
            type: "string",
            enum: Object.keys(PURGE_FAILURE_REASONS),
            description:
              "delete-failed: the delete was tried and did not finish; not-tried: the store refused another item before this one was tried. A later minor release may add values; a client treats one it does not know as delete-failed",
          },
        },
        required: ["id", "message", "reason"],
      },
      description:
        "ids whose delete was not finished, with the store's message, or that were not tried because the store refused another one; none is in ids, and a repeated purge finishes them. When nothing was deleted and one failed, the step answers with the error instead, with failed and skipped in its details. Absent when none",
    },
  },
};
const MOVE_RESULT_SCHEMA = {
  type: "object",
  properties: {
    ids: {
      type: "array",
      items: { type: "string" },
      description: "every id that is in the target state after the step, whether the step moved it or found it there",
    },
    unchanged: UNCHANGED_SCHEMA,
    skipped: SKIPPED_SCHEMA,
    trashVersions: VERSIONS_SCHEMA,
    copyFailed: COPY_FAILED_SCHEMA,
    failed: FAILED_SCHEMA,
  },
  required: ["ids", "unchanged", "skipped", "trashVersions"],
};
const RESTORE_RESULT_SCHEMA = {
  type: "object",
  properties: {
    ...MOVE_RESULT_SCHEMA.properties,
    renamed: {
      type: "array",
      description:
        "restored items whose display name was taken and that came back as <stem>-<n>.<ext>; key and path are unchanged",
      items: {
        type: "object",
        properties: { id: { type: "string" }, from: { type: "string" }, to: { type: "string" } },
        required: ["id", "from", "to"],
      },
    },
  },
  required: ["ids", "unchanged", "skipped", "renamed", "trashVersions"],
};
const TRASH_ITEM_SCHEMA = {
  ...MEDIA_ITEM_SCHEMA,
  properties: {
    ...MEDIA_ITEM_SCHEMA.properties,
    path: { type: "null", description: "a trashed item has no public URL until it is restored" },
    folder: { type: "string", description: "the folder the item is restored to" },
    trashedAt: { type: "number" },
    expiresAt: {
      type: "number",
      description: "trashedAt plus trashRetentionDays; from then on media.selectExpiredTrash selects the item",
    },
    deleteStarted: {
      type: "boolean",
      const: true,
      description:
        "the delete of the item has begun and is not finished: its file may be gone, media.restore skips it as delete_started, and every selection for media.purge takes it. Absent for any other item",
    },
  },
  required: [...MEDIA_ITEM_SCHEMA.required, "trashedAt", "expiresAt"],
};
const FOLDER_ITEMS_SUMMARY = "Item ids in a folder, for use with references.guardAll:media before removeFolder";

function listFolderItemsStep(media: Media): (ctx: Context) => Promise<StepResult> {
  return async (ctx) => {
    if (!ctx.params.path) return ctx.fail("VALIDATION", "missing path");
    const found = await media.folderItems(
      ctx.params.path,
      ctx.payload.recursive === true || first(ctx.payload.recursive) === "true",
    );
    if (isErr(found)) return ctx.fail(found.error);
    if (found.value === null) return ctx.fail("NOT_FOUND", `media folder ${ctx.params.path} not found`);
    return ok({ ...ctx, result: found.value });
  };
}

export default defineModule({
  name: "media/default",
  provides: [MEDIA, MEDIA_VIEW],
  requires: [BLOBSTORE, PERSISTENCE],
  optional: [AUTHZ],
  configSchema,

  async setup(config, deps): Promise<Instance> {
    if (config.defaultLocale !== undefined && !config.locales.includes(config.defaultLocale))
      throw new Error("media/default: defaultLocale must be one of locales");
    const guarded = await guardStorage(storage(config), {
      db: deps.get(PERSISTENCE),
      blobs: deps.get(BLOBSTORE),
      mode: config.storageMigrations,
    });
    if (isErr(guarded)) throw new Error(guarded.error.message);
    if (config.maxBytes > LARGE_FILE_THRESHOLD) {
      logWarn(
        deps.logger,
        "media/default: a file is held in memory whole on upload and on media.serve, and media.serve answers no Range requests; with this maxBytes large files and video belong on an external service or in the build",
        { maxBytes: config.maxBytes, threshold: LARGE_FILE_THRESHOLD },
      );
    }
    const media = await createMediaDefault(config, deps.get(BLOBSTORE), deps.get(PERSISTENCE), deps.logger, Date.now, {
      localStart: deps.localStart === true,
    });
    const status = await media.metadataStatus();
    if (isErr(status)) throw new Error(status.error.message);
    const withStatus = Object.assign(media, {
      bootWarnings: metadataWarnings(status.value, config.unstrippableImages),
    });
    const authz = deps.find(AUTHZ);
    if (authz === undefined) return withStatus;
    const permission = config.listPermission;
    return Object.assign(withStatus, {
      listAccess: { permission, allowed: (identity: Identity) => authz.can(identity, permission) },
    });
  },

  attach: (media, kestrel) => {
    for (const warning of [...(media.bootWarnings ?? []), ...unmergedCorrections(kestrel.describe(), "media/default")])
      kestrel.warn?.(warning);
    return media.attach(kestrel);
  },

  steps: (media) => ({
    upload: (ctx: Context): Promise<StepResult> => upload(media, ctx),
    uploadWithId: (ctx: Context): Promise<StepResult> => uploadWithId(media, ctx),
    replace: (ctx: Context): Promise<StepResult> => replaceItem(media, ctx),
    planImport: async (ctx: Context): Promise<StepResult> => {
      const refusal = refusedWithId(ctx);
      if (refusal !== undefined) return ctx.fail(refusal);
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const [file, ...more] = ctx.files;
      if (file === undefined || more.length > 0)
        return ctx.fail("VALIDATION", "media.planImport takes exactly one file");
      const planned = await media.planImport(
        ctx.params.id,
        file,
        correctFolder(first(ctx.payload.folder) ?? "").value,
        ctx.payload.provenance,
        media.sanitizesSvg(ctx.runId),
        first(ctx.payload.filename),
      );
      if (isErr(planned)) return ctx.fail(planned.error);
      return ok({ ...ctx, importCheck: planned.value });
    },
    update: (ctx: Context): Promise<StepResult> => updateItem(media, ctx),
    expectTexts: (ctx: Context): Promise<StepResult> => Promise.resolve(expectTexts(ctx)),
    importTexts: (ctx: Context): Promise<StepResult> => importTexts(media, ctx),
    get: async (ctx: Context): Promise<StepResult> => {
      const notFound = () => ctx.fail("NOT_FOUND", `media/${ctx.params.id ?? ""} not found`);
      if (!ctx.params.id) return notFound();
      const item = await media.get(ctx.params.id, localeOf(ctx));
      if (isErr(item)) return ctx.fail(item.error);
      if (item.value === null) return notFound();
      return ok({ ...ctx, result: media.toPublicItem(item.value) });
    },
    list: async (ctx: Context): Promise<StepResult> => {
      const ids = idsFrom(ctx.payload.ids);
      if (ids.length === 0) {
        const refused = await listRefusal(media, ctx);
        if (refused !== undefined) return refused;
      }
      if (ids.length > 0) {
        const items = await media.byIds(ids.slice(0, media.listLimits().max), localeOf(ctx));
        if (isErr(items)) return ctx.fail(items.error);
        return ok({
          ...ctx,
          result: { items: items.value.map((i) => media.toPublicItem(i)), total: items.value.length },
        });
      }
      const options = listOptions(ctx.payload, media.listLimits().fallback);
      const page = await media.list(options);
      if (isErr(page)) return ctx.fail(page.error);
      return ok({
        ...ctx,
        ...searched(options),
        result: { items: page.value.items.map((i) => media.toPublicItem(i)), total: page.value.total },
      });
    },
    listFolders: async (ctx: Context): Promise<StepResult> => {
      const refused = await listRefusal(media, ctx);
      if (refused !== undefined) return refused;
      const folders = await media.folders();
      if (isErr(folders)) return ctx.fail(folders.error);
      return ok({ ...ctx, result: folders.value });
    },
    createFolder: (ctx: Context): Promise<StepResult> => createFolder(media, ctx),
    renameFolder: (ctx: Context): Promise<StepResult> => renameFolder(media, ctx),
    listFolderItems: listFolderItemsStep(media),
    removeFolder: async (ctx: Context): Promise<StepResult> => {
      if (!ctx.params.path) return ctx.fail("VALIDATION", "missing path");
      const removed = await media.removeFolder(ctx.params.path);
      if (isErr(removed)) return ctx.fail(removed.error);
      if (removed.value === null) return ctx.fail("NOT_FOUND", `media folder ${ctx.params.path} not found`);
      return ok({ ...ctx, result: removed.value });
    },
    download: async (ctx: Context): Promise<StepResult> => {
      const notFound = () => ctx.fail("NOT_FOUND", `media/${ctx.params.id ?? ""} not found`);
      if (!ctx.params.id) return notFound();
      const found = await media.read(ctx.params.id);
      if (isErr(found)) return ctx.fail(found.error);
      if (found.value === null) return notFound();
      const { item, data } = found.value;
      const result = binaryResult(data, publishedFileOf(item).contentType, item.filename);
      if (item.provenance.origin !== "human") result.headers = { "x-content-provenance": item.provenance.origin };
      return ok({ ...ctx, result });
    },
    serve: async (ctx: Context): Promise<StepResult> => {
      const id = ctx.params.id;
      const name = ctx.params.name;
      const notFound = () =>
        ctx.fail("NOT_FOUND", `media/${id ?? ""} not found, not ready, or not the name the file was uploaded under`);
      if (!id || !name) return notFound();
      const found = await media.serveFile(id, name);
      if (isErr(found)) return ctx.fail(found.error);
      if (found.value === null) return notFound();
      const { item, data } = found.value;
      const result = binaryResult(data, publishedFileOf(item).contentType, name);
      const scope = media.publicCopyEnabled() ? "public" : "private";
      const headers: Record<string, string> = media.originalsReplaceable()
        ? { "cache-control": `${scope}, no-cache`, ...(item.checksum === null ? {} : { etag: `"${item.checksum}"` }) }
        : { "cache-control": `${scope}, max-age=31536000, immutable` };
      if (item.provenance.origin !== "human") headers["x-content-provenance"] = item.provenance.origin;
      result.headers = headers;
      return ok({ ...ctx, result });
    },
    remove: (ctx: Context) => removeItem(media, "remove", ctx),
    removeTrashed: (ctx: Context) => removeItem(media, "removeTrashed", ctx),
    trash: async (ctx: Context): Promise<StepResult> => {
      const ids = requestedIds(ctx);
      if (ids === null) return ctx.fail("VALIDATION", IDS_REFUSAL);
      const trashed = await media.trash(ids);
      if (isErr(trashed)) return ctx.fail(trashed.error);
      return ok({ ...ctx, result: trashed.value });
    },
    trashFolder: async (ctx: Context): Promise<StepResult> => {
      if (!ctx.params.path) return ctx.fail("VALIDATION", "missing path");
      const trashed = await media.trashFolder(ctx.params.path);
      if (isErr(trashed)) return ctx.fail(trashed.error);
      if (trashed.value === null) return ctx.fail("NOT_FOUND", `media folder ${ctx.params.path} not found`);
      return ok({ ...ctx, result: trashed.value });
    },
    restore: async (ctx: Context): Promise<StepResult> => {
      const ids = requestedIds(ctx);
      if (ids === null) return ctx.fail("VALIDATION", IDS_REFUSAL);
      const restored = await media.restore(ids);
      if (isErr(restored)) return ctx.fail(restored.error);
      return ok({ ...ctx, result: restored.value });
    },
    listTrash: async (ctx: Context): Promise<StepResult> => {
      const options = trashListOptions(ctx.payload, media.listLimits().fallback);
      const page = await media.listTrash(options);
      if (isErr(page)) return ctx.fail(page.error);
      const items = page.value.items.map((item) => ({
        ...media.toPublicItem(item),
        path: null,
        trashedAt: item.trashedAt,
        expiresAt: item.expiresAt,
        ...(item.deleteStarted === true ? { deleteStarted: true } : {}),
      }));
      return ok({ ...ctx, ...searched(options), result: { items, total: page.value.total } });
    },
    selectTrash: async (ctx: Context): Promise<StepResult> => {
      const ids = requestedIds(ctx);
      if (ids === null) return ctx.fail("VALIDATION", IDS_REFUSAL);
      const selected = await media.selectTrash(ids);
      if (isErr(selected)) return ctx.fail(selected.error);
      return ok({ ...ctx, result: selected.value });
    },
    selectAllTrash: async (ctx: Context): Promise<StepResult> => {
      const ids = await media.trashIds();
      if (isErr(ids)) return ctx.fail(ids.error);
      return ok({ ...ctx, result: { ids: ids.value, skipped: [] } });
    },
    selectExpiredTrash: async (ctx: Context): Promise<StepResult> => {
      const ids = await media.trashIds({ expired: true });
      if (isErr(ids)) return ctx.fail(ids.error);
      return ok({ ...ctx, result: { ids: ids.value, skipped: [] } });
    },
    purge: async (ctx: Context): Promise<StepResult> => {
      const earlier = earlierSelection(ctx);
      const ids = earlier?.ids ?? requestedIds(ctx);
      if (ids === null) return ctx.fail("VALIDATION", IDS_REFUSAL);
      const purged = await media.purge(ids);
      const before = earlier?.skipped ?? [];
      if (isErr(purged))
        return ctx.fail({
          ...purged.error,
          details: {
            ...purged.error.details,
            skipped: [
              ...before,
              ...(Array.isArray(purged.error.details?.skipped) ? purged.error.details.skipped.filter(isSkipped) : []),
            ],
          },
        });
      return ok({ ...ctx, result: { ...purged.value, skipped: [...before, ...purged.value.skipped] } });
    },
    reconcile: async (ctx: Context): Promise<StepResult> => {
      const report = await media.reconcile({
        delete: ctx.payload.delete === true || first(ctx.payload.delete) === "true",
      });
      if (isErr(report)) return ctx.fail(report.error);
      return ok({ ...ctx, result: report.value });
    },
    reconcileDelete: async (ctx: Context): Promise<StepResult> => {
      const report = await media.reconcile({ delete: true });
      if (isErr(report)) return ctx.fail(report.error);
      return ok({ ...ctx, result: report.value });
    },
    stripStored: async (ctx: Context): Promise<StepResult> => {
      const { limit, after } = ctx.payload;
      const stripped = await media.stripStored({
        ...(typeof limit === "number" ? { limit } : {}),
        ...(typeof after === "string" ? { after } : {}),
      });
      if (isErr(stripped)) return ctx.fail(stripped.error);
      return ok({ ...ctx, result: stripped.value });
    },
    syncPublic: async (ctx: Context): Promise<StepResult> => {
      const synced = await media.syncPublic();
      if (isErr(synced)) return ctx.fail(synced.error);
      const previous = isRecord(ctx.result) ? ctx.result : {};
      return ok({ ...ctx, result: { ...previous, _publicMedia: synced.value } });
    },
    export: stepFactory((dir: string) => async (ctx: Context): Promise<StepResult> => {
      const exported = await media.exportTo(dir);
      if (isErr(exported)) return ctx.fail(exported.error);
      return ok({ ...ctx, result: exported.value });
    }),
  }),

  describe: (media) => ({
    upload: {
      effect: "write",
      summary:
        "Upload one or more files (multipart field `file`, repeatable). A single file returns the item; multiple files return per-file results. A file name is put in the form its address takes and is never refused for its length: what that form has over 200 characters is cut off in front of the extension, and `_corrected` says so. Idempotent: same folder, same filename and same bytes return the item that is already there, and the step then ends the pipeline itself (200), so no following step – notably events.emit:media.uploaded – runs for an upload that stored nothing",
      reads: ["files"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      multipart: true,
      input: {
        type: "object",
        properties: {
          folder: FOLDER_INPUT,
          provenance: {
            type: "string",
            description:
              "origin (human|ai|mixed|unknown) or JSON of the provenance object, applied to every file; omitted means unknown",
          },
        },
        additionalProperties: false,
      },
      output: UPLOAD_RESULT_SCHEMA,
      terminalOutput: UPLOAD_RESULT_SCHEMA,
      errors: {
        400: `no file, invalid folder/provenance, ${UPLOAD_TOO_LONG}, ${KEPT_FIELD}, or an image with more pixels than maxPixels (\`details.reason\` \`too-many-pixels\` with \`width\`, \`height\` and \`maxPixels\`) (per-file for a multi-file request)`,
        409: 'the folder already has a file with that name (`details.reason` `name-taken`, `details.field: "location"`) (per-file for a multi-file request); the same bytes again are idempotent, not a conflict',
        413: "file exceeds maxBytes (per-file for a multi-file request)",
        415: 'type not allowed, or an image whose metadata cannot be removed while stripImageMetadata is on and unstrippableImages is "reject" (per-file for a multi-file request)',
      },
    },
    uploadWithId: {
      effect: "write",
      summary:
        "Upload one file as the item params.id, which must be a lower-case UUID; otherwise media.upload with one file, except that maxPixels is not checked and that the item takes body.filename, where it is sent, as media.update stores it, while the URL keeps the form media.upload gives the file. The same id with the same folder, name and bytes is the item already there, and the step then ends the pipeline itself (200)",
      reads: ["params.id", "files"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      multipart: true,
      input: {
        type: "object",
        properties: {
          folder: FOLDER_INPUT,
          filename: {
            type: "string",
            description: "the name the item takes; by default the one the upload gives the file",
          },
          provenance: {
            type: "string",
            description: "origin (human|ai|mixed|unknown) or JSON of the provenance object; omitted means unknown",
          },
        },
        additionalProperties: false,
      },
      output: WRITTEN_ITEM_SCHEMA,
      terminalOutput: WRITTEN_ITEM_SCHEMA,
      errors: {
        400: `not exactly one file, params.id not a lower-case UUID, an invalid folder or provenance, ${KEPT_FIELD}, or ${UPLOAD_TOO_LONG}`,
        409: "the id holds another file (`details.reason` `exists`), or the folder already has a file with that name under another id (`details.field` `location`)",
        413: "file exceeds maxBytes",
        415: 'type not allowed, or an image whose metadata cannot be removed while stripImageMetadata is on and unstrippableImages is "reject"',
        503: "an upload under params.id is still under way",
      },
    },
    replace: {
      effect: "write",
      summary:
        "Replace the bytes of the item params.id with the one uploaded file (multipart field `file`): the id, public URL, name, folder and texts stay, size, checksum, dimensions and updatedAt follow the new file, the public copy is written again and the earlier bytes are gone for good. The new file must be published as the same type as the stored one. The same bytes again change nothing, and the step then ends the pipeline itself (200), so no following step – notably events.emit:media.replaced – runs. Refused with 409 unless replaceOriginals is set; with it media.serve answers originals with no-cache and an ETag. The variants of an image are not touched: a following events.emit:media.replaced reaches images.refresh",
      reads: ["params.id", "files"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      multipart: true,
      input: {
        type: "object",
        properties: {
          provenance: {
            type: "string",
            description:
              "origin (human|ai|mixed|unknown) or JSON of the provenance object describing the new file; omitted means unknown",
          },
        },
        additionalProperties: false,
      },
      output: WRITTEN_ITEM_SCHEMA,
      terminalOutput: WRITTEN_ITEM_SCHEMA,
      errors: {
        400: `not exactly one file, an invalid provenance, ${AI_TOOL_TOO_LONG}, ${KEPT_FIELD}, or an image with more pixels than maxPixels (\`details.reason\` \`too-many-pixels\`)`,
        404: "not found or not ready",
        409: "replaceOriginals is off (`details.reason` `replace-disabled`), the item is being replaced by another request (`details.reason` `replace-in-progress`), or the item was moved to the trash (`trashed`), deleted (`deleted`) or otherwise changed (`stale`) while it was replaced",
        413: "file exceeds maxBytes",
        415: 'type not allowed, an image whose metadata cannot be removed while stripImageMetadata is on and unstrippableImages is "reject", or a file that is not published as the type of the stored one (`details.reason` `type-mismatch`, `details.expected` the type)',
      },
    },
    planImport: {
      effect: "read",
      summary:
        "What media.uploadWithId would meet for params.id and the one file, written to importCheck: new; unchanged (same id and bytes, or the same folder, name and bytes under another item, reason same-file); conflict (reason exists or location). Writes nothing else",
      reads: ["params.id", "files"],
      writes: ["importCheck"],
      multipart: true,
      input: {
        type: "object",
        properties: {
          folder: FOLDER_INPUT,
          filename: {
            type: "string",
            description: "the name the item takes; by default the one the upload gives the file",
          },
          provenance: {
            type: "string",
            description: "origin (human|ai|mixed|unknown) or JSON of the provenance object; omitted means unknown",
          },
        },
        additionalProperties: false,
      },
      errors: {
        400: `not exactly one file, params.id not a lower-case UUID, an invalid folder or provenance, ${KEPT_FIELD}, or ${UPLOAD_TOO_LONG}`,
        413: "file exceeds maxBytes",
        415: "type not allowed",
        503: "an upload under params.id is still under way",
      },
    },
    get: {
      effect: "read",
      summary: "Media metadata",
      reads: ["params.id"],
      writes: ["result"],
      query: { locale: { type: "string" } },
      output: MEDIA_ITEM_SCHEMA,
      errors: { 400: "unknown locale", 404: "not found" },
    },
    list: {
      effect: "read",
      summary:
        "List media, newest first; anonymous callers may only fetch by ids; with texts, q also matches the alt text, title and description",
      reads: ["identity?"],
      writes: ["result", "searchedFields?"],
      query: {
        folder: { type: "string" },
        recursive: { type: "boolean" },
        q: { type: "string" },
        texts: { type: "boolean" },
        sort: { type: "string" },
        type: { type: "string", enum: [...MEDIA_KINDS] },
        limit: { type: "integer", minimum: 1, maximum: media.listLimits().max },
        offset: { type: "integer", minimum: 0 },
        ids: { type: "string" },
        locale: { type: "string" },
      },
      output: {
        type: "object",
        properties: { items: { type: "array", items: MEDIA_ITEM_SCHEMA }, total: { type: "number" } },
        required: ["items", "total"],
      },
      errors: {
        400: "invalid folder, unknown locale, invalid type, or limit above maxLimit",
        401: 'no identity and no ids (unless anonymousList is "all")',
        403: "no ids and, with an authz module, no listPermission",
      },
    },
    download: {
      effect: "read",
      summary: "The file itself",
      reads: ["params.id"],
      writes: ["result"],
      binary: true,
      errors: { 404: "not found" },
    },
    serve: media.publicCopyEnabled()
      ? {
          effect: "read",
          summary: SERVE_SUMMARY,
          reads: ["params.id", "params.name"],
          writes: ["result"],
          binary: true,
          errors: SERVE_ERRORS,
          anonymous: "required" as const,
        }
      : {
          effect: "read",
          summary: SERVE_SUMMARY,
          reads: ["params.id", "params.name"],
          writes: ["result"],
          binary: true,
          errors: SERVE_ERRORS,
        },
    listFolders: {
      effect: "read",
      summary: "Folders (persistent and implied) with item counts; anonymous callers are refused",
      reads: ["identity?"],
      writes: ["result"],
      output: {
        type: "array",
        items: {
          type: "object",
          properties: { folder: { type: "string" }, count: { type: "number" } },
          required: ["folder", "count"],
        },
      },
      errors: { 401: 'no identity (unless anonymousList is "all")', 403: "with an authz module, no listPermission" },
    },
    update: {
      effect: "write",
      summary:
        "Rename, move, set provenance or texts (alt/title/description per locale) with their origin; a text changed without an origin loses the stored one; the file's key and path never change. With expectedUpdatedAt, an item changed since it was read answers 409 and stays as it is; without it the change is laid over what is stored by then",
      reads: ["params.id"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      input: {
        type: "object",
        properties: {
          filename: {
            type: "string",
            description: `the new name; of a path only the last part counts, which may have ${LENGTH_LIMITS.fileName} characters`,
          },
          folder: FOLDER_INPUT,
          provenance: PROVENANCE_INPUT,
          ...TEXTS_INPUT,
        },
        additionalProperties: false,
      },
      query: {
        locale: { type: "string" },
        expectedUpdatedAt: {
          type: "integer",
          minimum: 0,
          description: "updatedAt of the item as last read; a different stored value answers 409",
        },
      },
      output: WRITTEN_ITEM_SCHEMA,
      errors: {
        400: `invalid name, folder, expectedUpdatedAt, ${TEXTS_REFUSED}, ${TOO_LONG}, or ${KEPT_FIELD}`,
        404: "not found",
        409: 'the folder already has a file with that name (`details.reason` `name-taken`, `details.field: "location"`); or expectedUpdatedAt is stale (`details.reason` `stale`, `details.updatedAt`)',
      },
    },
    expectTexts: {
      effect: "read",
      summary:
        "Refuse a request that changes alt, title or description without expectedUpdatedAt, the updatedAt of the item as read, which a following media.update compares; a request that changes no text needs none. Place it before media.update in a pipeline served over HTTP",
      reads: ["payload"],
      writes: [],
      query: {
        expectedUpdatedAt: {
          type: "integer",
          minimum: 0,
          description:
            "updatedAt of the item as last read, required for a change of alt, title or description; a different stored value answers 409",
        },
      },
      errors: { 400: "a text without expectedUpdatedAt" },
    },
    importTexts: {
      effect: "write",
      summary:
        "Write the texts a transfer file holds for the item params.id in one locale, with their origins, only where the item has none; a text the item holds otherwise stays and is named in the job's report (text-kept). When it writes none, the step ends the pipeline itself (200) with an empty answer, so no following step – notably events.emit:media.updated – runs",
      reads: ["params.id", "transferJob?"],
      writes: ["result", "payload?", NOTES_CORRECTIONS],
      input: { type: "object", properties: TEXTS_INPUT, additionalProperties: false },
      query: { locale: { type: "string" } },
      output: WRITTEN_ITEM_SCHEMA,
      terminalOutput: { type: "object", properties: {}, required: [], additionalProperties: false },
      errors: { 400: `unknown locale, ${TEXTS_REFUSED}, or ${KEPT_FIELD}`, 404: "not found" },
    },
    remove: {
      effect: "write",
      summary: "Delete file and metadata: end the item's readiness, then remove copy, blob and row, then a final sweep",
      reads: ["params.id"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: { 400: "missing id" },
    },
    removeTrashed: {
      effect: "write",
      summary:
        "Delete one trashed item for good, as media.remove does, and finish a delete that stopped halfway; an item that is not in the trash, such as one restored meanwhile, is refused and stays as it is, and one that is gone counts as deleted",
      reads: ["params.id"],
      writes: ["result"],
      output: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
      errors: { 400: "missing id", 409: "the item is not in the trash (`details.reason` `not-trashed`)" },
    },
    reconcile: {
      effect: "write",
      summary:
        "Compare the blobs under the media prefix with the media_items rows; with `delete` also removes blobs that no row points at (rows are never deleted, nor the 5.x-layout blobs listed in legacyKeys); when the blobstore refuses to remove one, it goes on with the others and then fails with the keys it could not remove in `details.keys` and the number of files it did not try in `details.untried`",
      reads: [],
      writes: ["result"],
      input: { type: "object", properties: { delete: { type: "boolean" } }, additionalProperties: false },
      output: RECONCILE_SCHEMA,
    },
    reconcileDelete: {
      effect: "write",
      summary:
        "Like media.reconcile, but always deletes the orphan blobs – the deletion is in the pipeline, not in the request",
      reads: [],
      writes: ["result"],
      output: RECONCILE_SCHEMA,
    },
    stripStored: {
      effect: "write",
      summary:
        "Remove the metadata (EXIF with GPS, XMP, IPTC, comments, embedded thumbnails) from the stored JPEG, PNG, WebP and GIF originals that were stored with it, as an upload does with stripImageMetadata on: the blob and the public copy are rewritten, size and checksum are recorded and the earlier checksum goes to sourceChecksum. Only ready items are looked at; an item that has no such metadata is left alone, so running it again changes nothing; one that cannot be cleaned is named in failed, and a failure for one item does not stop the others. Looks at one page of the library in id order, 100 items or limit (next is the after of the following request, null at the end). Refuses with 409 while stripImageMetadata is off",
      reads: [],
      writes: ["result"],
      input: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "the most items to look at in this request; omitted means 100",
          },
          after: { type: "string", description: "the next of an earlier answer: continue after this item id" },
        },
        additionalProperties: false,
      },
      output: STRIP_STORED_SCHEMA,
      errors: {
        400: "limit is not a whole number from 1 to 500, or after is not a string",
        409: "stripImageMetadata is off",
      },
    },
    syncPublic: {
      effect: "write",
      summary:
        "Reconcile the public copies of every ready item's original with the stored items: fail abandoned uploads, finish interrupted deletes, write missing or mismatched copies, and remove copies of failed, trashed or deleted items and foreign files, re-reading an item before its copy goes (adds _publicMedia: { written, removed, missing } to the result)",
      reads: [],
      writes: ["result._publicMedia"],
      extendsOutput: { type: "object", properties: { _publicMedia: PUBLIC_SYNC_SCHEMA }, required: ["_publicMedia"] },
    },
    export: (dir: string) => ({
      effect: "write" as const,
      summary: `Copy every ready media item to ${dir}/<folder>/<filename>`,
      reads: [],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          written: { type: "number" },
          skipped: { type: "number" },
          missing: { type: "number" },
          conflicts: { type: "number" },
        },
        required: ["written", "skipped", "missing", "conflicts"],
      },
    }),
    createFolder: {
      effect: "write",
      summary: "Create a folder (idempotent: an existing folder is returned unchanged)",
      reads: [],
      writes: ["result", NOTES_CORRECTIONS],
      input: { type: "object", properties: { path: FOLDER_INPUT }, required: ["path"], additionalProperties: false },
      output: correctedOutput({
        type: "object",
        properties: { folder: { type: "string" }, count: { type: "number" } },
        required: ["folder", "count"],
      }),
      errors: { 400: `missing or invalid path, or ${FOLDER_TOO_LONG}` },
    },
    renameFolder: {
      effect: "write",
      summary: "Rename or move a folder (metadata only: keys and paths do not change)",
      reads: ["params.path"],
      writes: ["result", NOTES_CORRECTIONS],
      input: { type: "object", properties: { path: FOLDER_INPUT }, required: ["path"], additionalProperties: false },
      output: correctedOutput({
        type: "object",
        properties: { folder: { type: "string" }, moved: { type: "number" } },
        required: ["folder", "moved"],
      }),
      errors: {
        400: `missing or invalid path, or ${FOLDER_TOO_LONG}, also for a folder inside it`,
        404: "folder not found",
        409: "target folder already exists (`details.reason` `exists`), or the target lies inside the folder (`into-itself`); `details.field` is `path`",
      },
    },
    listFolderItems: {
      effect: "read",
      summary: FOLDER_ITEMS_SUMMARY,
      reads: ["params.path"],
      writes: ["result"],
      query: { recursive: { type: "boolean" } },
      output: {
        type: "object",
        properties: { path: { type: "string" }, ids: { type: "array", items: { type: "string" } } },
        required: ["path", "ids"],
      },
      errors: {
        400: "missing or invalid path",
        404: "folder not found",
        409: "folder not empty (without `recursive`; `details.field` `path`, `details.reason` `not-empty`)",
      },
    },
    trash: {
      effect: "write",
      summary:
        "Move the items in body.ids to the trash: the library no longer shows them, their names are free and their public copies are removed, while media@1 still reads them as ready until media.purge; per-id answer: result.ids holds every id that is trashed afterwards, an already trashed one also in result.unchanged (its public copy is removed again), an unknown one is skipped; a store failure for one id does not stop the others: an id that is trashed but whose public copy stayed is in result.copyFailed, and a repeated request removes the copy, an id that could not be moved stays as it was and is in result.failed, and only when no id was trashed and one failed does the step answer with the error",
      reads: [],
      writes: ["result"],
      input: IDS_INPUT,
      output: MOVE_RESULT_SCHEMA,
      errors: { 400: `no ids or more than ${MAX_REQUEST_IDS}` },
    },
    trashFolder: {
      effect: "write",
      summary:
        "Move every ready item in a folder's subtree to the trash, delete its failed and abandoned uploads, and drop the folder rows of that subtree; an upload still under way keeps its folder listed; media.restore recreates the folders of the items it restores; result.ids also holds the items of the subtree already in the trash, named in result.unchanged, so a repeated request reaches them again after the folder is gone; an item that could not be moved stays in the library, keeps the folder listed and is in result.failed, an item whose public copy stayed is in result.copyFailed, as for media.trash",
      reads: ["params.path"],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          path: { type: "string" },
          ids: { type: "array", items: { type: "string" } },
          unchanged: { type: "array", items: { type: "string" } },
          trashVersions: VERSIONS_SCHEMA,
          copyFailed: COPY_FAILED_SCHEMA,
          failed: FAILED_SCHEMA,
        },
        required: ["path", "ids", "unchanged", "trashVersions"],
      },
      errors: { 400: "missing or invalid path", 404: "neither a folder nor a trashed item at this path" },
    },
    restore: {
      effect: "write",
      summary:
        "Bring the trashed items in body.ids back with the same id, key, path, folder and texts; a display name taken meanwhile becomes <stem>-<n>.<ext> (listed in renamed); per-id answer: result.ids holds every id that is ready afterwards, an already ready one also in result.unchanged (its public copy is ensured), an unknown one is skipped; a store failure for one id does not stop the others: an id that is back but whose public copy was not written is in result.copyFailed, and a repeated request writes the copy, an id that could not be brought back stays in the trash and is in result.failed, and only when no id came back and one failed does the step answer with the error",
      reads: [],
      writes: ["result"],
      input: IDS_INPUT,
      output: RESTORE_RESULT_SCHEMA,
      errors: { 400: `no ids or more than ${MAX_REQUEST_IDS}` },
    },
    listTrash: {
      effect: "read",
      summary:
        "The trashed items and those whose delete is not finished, most recently trashed first, with trashedAt and expiresAt and no public path; with texts, q also matches the alt text, title and description",
      reads: [],
      writes: ["result", "searchedFields?"],
      query: {
        q: { type: "string" },
        texts: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: media.listLimits().max },
        offset: { type: "integer", minimum: 0 },
        locale: { type: "string" },
      },
      output: {
        type: "object",
        properties: { items: { type: "array", items: TRASH_ITEM_SCHEMA }, total: { type: "number" } },
        required: ["items", "total"],
      },
      errors: { 400: "unknown locale or limit above maxLimit" },
    },
    selectTrash: {
      effect: "read",
      summary:
        "Select the trashed items among body.ids, and those whose purge stopped halfway, into result.ids for media.purge, reporting the others in result.skipped",
      reads: [],
      writes: ["result"],
      input: PURGE_INPUT,
      output: TRASH_RESULT_SCHEMA,
      errors: { 400: `no ids or more than ${MAX_REQUEST_IDS}` },
    },
    selectAllTrash: {
      effect: "read",
      summary: "Select every trashed item, and every one whose delete is not finished, into result.ids for media.purge",
      reads: [],
      writes: ["result"],
      output: TRASH_RESULT_SCHEMA,
    },
    selectExpiredTrash: {
      effect: "read",
      summary:
        "Select the trashed items whose trashRetentionDays have run out, and every item whose delete is not finished, into result.ids for media.purge",
      reads: [],
      writes: ["result"],
      output: TRASH_RESULT_SCHEMA,
    },
    purge: {
      effect: "write",
      summary: `Delete trashed items for good, each as media.remove: the ids in result.ids when an earlier step selected them (its result.skipped is kept), otherwise body.ids (at most ${MAX_REQUEST_IDS}); an item whose purge stopped halfway is finished, any other id that is not trashed is skipped; an item the store refuses to delete is in result.failed and the others are deleted, and the step stops when the store refuses two in a row or can answer later; when it deleted nothing and one failed, the error has result.failed and result.skipped as details.failed and details.skipped`,
      reads: ["result.ids?", "result.skipped?"],
      writes: ["result"],
      input: { type: "object", properties: PURGE_INPUT.properties, additionalProperties: false },
      output: PURGE_RESULT_SCHEMA,
      errors: { 400: `no ids selected and no body.ids, or more than ${MAX_REQUEST_IDS} body.ids` },
    },
    removeFolder: {
      effect: "write",
      summary: "Delete a folder and everything in it (each item as media.remove)",
      reads: ["params.path"],
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          removed: { type: "number" },
          ids: { type: "array", items: { type: "string" } },
        },
        required: ["ok", "removed", "ids"],
      },
      errors: { 400: "invalid path", 404: "folder not found", 409: "folder not empty or still referenced" },
    },
  }),
});
