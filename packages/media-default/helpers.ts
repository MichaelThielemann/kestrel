import { createHash } from "node:crypto";
import { extname, resolve as resolvePath } from "node:path";
import type { PipelineManifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import type { MediaFile, MediaFilesError, MediaFilter } from "@michaelthielemann/kestrel-contracts/media";
import { storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import {
  mediaTypeEssence,
  mediaTypeMatches,
  sniffMediaType,
} from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { isLongerThan, LENGTH_LIMITS, tooLong } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import type { Filter } from "@michaelthielemann/kestrel-contracts/persistence2";
import { err, failure, type KestrelError, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import type { MediaError, MediaItem, MediaKind, MetadataState, Origin, Provenance, SortField } from "./types.ts";
import {
  AVAILABLE,
  METADATA_FORMATS,
  NAMING_STEPS,
  ORIGINS,
  READY,
  REMOVING,
  SANITIZE_STEP,
  STORE_HINT,
  STRIPPABLE_TYPES,
  TRASHED,
  UPDATE_ATTEMPTS,
  UPLOAD_STEPS,
} from "./constants.ts";
import type { MediaReason } from "./reasons.ts";
import type { StripResult } from "./stripMetadata.ts";
import { safeName } from "./names.ts";
import { publishedFileOf } from "./publicNames.ts";

/** Whether an item's content type belongs to `kind`, `image`/`video` matching that top-level type, `other` matching neither. */
export function matchesMediaKind(contentType: string, kind: MediaKind): boolean {
  if (kind === "other") return !mediaTypeMatches("image/*", contentType) && !mediaTypeMatches("video/*", contentType);
  return mediaTypeMatches(`${kind}/*`, contentType);
}

export function isReady(row: Readonly<Record<string, unknown>>): boolean {
  return row.status === READY.status;
}

export function isAvailable(row: Readonly<Record<string, unknown>>): boolean {
  return row.status === READY.status || row.status === TRASHED;
}

export function isLive(row: Readonly<Record<string, unknown>>): boolean {
  return row.status !== REMOVING && row.status !== TRASHED;
}

/** The `updatedAt` of a change made at `now` to an item whose last one was `stored`: always later, so two changes within one millisecond are two versions. */
export function nextUpdatedAt(now: number, stored: number | null | undefined): number {
  return Math.max(now, (stored ?? 0) + 1);
}

/** The failure of a call that read an item again and again, because other calls changed it each time. */
export function changedMeanwhile(id: string, what: string): MediaError {
  return failure(
    "TRANSIENT",
    `media/default: ${what}, because other calls changed ${id} during each of ${UPDATE_ATTEMPTS} attempts`,
    { details: { reason: "stale" satisfies MediaReason }, hint: "repeat the call once the others are done" },
  );
}

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function transientOnly(error: KestrelError): MediaFilesError {
  if (error.code !== "TRANSIENT")
    throw new Error(`media/default: unexpected store error ${error.code}: ${error.message}`);
  return failure("TRANSIENT", error.message, { cause: error });
}

export function mediaFileOf(item: MediaItem): MediaFile {
  return {
    id: item.id,
    contentType: item.contentType,
    publishedType: publishedFileOf(item).contentType,
    size: item.size,
    width: item.width ?? null,
    height: item.height ?? null,
    folder: item.folder,
    filename: item.filename,
    createdAt: item.createdAt,
  };
}

export function countableByStore(filter: MediaFilter): Filter | null {
  if ((filter.excludeTypes ?? []).length > 0) return null;
  const types = filter.types ?? ["*"];
  if (types.length !== 1) return null;
  const where: Filter = { ...AVAILABLE };
  if (filter.createdSince !== undefined) where.createdAt = { gte: filter.createdSince };
  const pattern = types[0]!;
  if (pattern.trim() === "*") return where;
  const essence = mediaTypeEssence(pattern);
  if (essence === null || /[%_]/.test(essence)) return null;
  const [type = "", subtype = ""] = essence.split("/");
  if (type === "*") return subtype === "*" ? where : null;
  if (subtype === "*") return { ...where, contentType: { like: `${type}/%` } };
  if (subtype.includes("*") || type === "text") return null;
  return { ...where, contentType: essence };
}

export function sortItems(
  items: MediaItem[],
  sortBy: SortField | undefined,
  direction: "asc" | "desc" | undefined,
): MediaItem[] {
  const field = sortBy ?? "createdAt";
  const sign = (direction ?? (sortBy === undefined ? "desc" : "asc")) === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    const av = a[field];
    const bv = b[field];
    if (av < bv) return -sign;
    if (av > bv) return sign;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function keyFor(folder: string, filename: string): string {
  return folder === "" ? filename : `${folder}/${filename}`;
}

export function parentsOf(folder: string): string[] {
  const parts = folder.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

export function isUploadStep(step: PipelineStepManifest): boolean {
  return step.module === "media/default" && UPLOAD_STEPS.has(step.name);
}

export function isNamingStep(step: PipelineStepManifest): boolean {
  return step.module === "media/default" && NAMING_STEPS.has(step.name);
}

export function writeRootOf(path: string): string {
  const dot = path.indexOf(".");
  const root = dot === -1 ? path : path.slice(0, dot);
  return root.endsWith("?") ? root.slice(0, -1) : root;
}

export function writesFiles(step: PipelineStepManifest): boolean {
  return step.description.writes.some((path) => writeRootOf(path) === "files");
}

export function unsanitisedUpload(
  pipeline: PipelineManifest,
  isStep: (step: PipelineStepManifest) => boolean = isUploadStep,
): string | null {
  const steps = pipeline.steps;
  for (const [at, step] of steps.entries()) {
    if (!isStep(step)) continue;
    let sanitizer = -1;
    for (const [index, earlier] of steps.slice(0, at).entries()) if (earlier.name === SANITIZE_STEP) sanitizer = index;
    if (sanitizer === -1) return `runs ${step.name} without ${SANITIZE_STEP} before it`;
    const writer = steps.slice(sanitizer + 1, at).find(writesFiles);
    if (writer !== undefined)
      return `runs ${writer.name} between ${SANITIZE_STEP} and ${step.name}, which writes the uploaded files again`;
  }
  return null;
}

export interface Unstrippable {
  message: string;
  hint: string;
  details: { reason: "metadata-format"; format: string } | { reason: "metadata-unreadable" };
}

export function unstrippableMessage(
  filename: string,
  stripped: StripResult,
  essence: string,
  data: Uint8Array,
): Unstrippable | null {
  const name = safeName(filename);
  if (stripped.kind === "malformed")
    return {
      message: `media/default: ${name} could not be read to its end, so its metadata, such as the place it was taken, cannot be removed and it was not stored`,
      hint: `save or export it again as JPEG, PNG, WebP or GIF and upload that, ${STORE_HINT}`,
      details: { reason: "metadata-unreadable" },
    };
  if (stripped.kind !== "unsupported") return null;
  const type = essence in METADATA_FORMATS ? essence : (sniffMediaType(data) ?? "");
  const format = METADATA_FORMATS[type];
  return format === undefined
    ? null
    : {
        message: `media/default: ${name} is ${format} and its metadata, such as the place it was taken, cannot be removed, so it was not stored`,
        hint: `convert it to JPEG or PNG and upload that, ${STORE_HINT}`,
        details: { reason: "metadata-format", format: type },
      };
}

export function metadataStateOf(
  stripping: boolean,
  stripped: StripResult,
  essence: string,
  data: Uint8Array,
): MetadataState | null {
  if (STRIPPABLE_TYPES.includes(essence)) {
    if (!stripping) return "pending";
    return stripped.kind === "stripped" ? "cleaned" : "uncleanable";
  }
  const format = METADATA_FORMATS[essence] ?? METADATA_FORMATS[sniffMediaType(data) ?? ""];
  return format === undefined ? null : "uncleanable";
}

export function isOrigin(value: string): value is Origin {
  return ORIGINS.has(value);
}

export function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A provenance as a form field carries it: the object when the text is one in JSON, otherwise what was sent. */
export function sentProvenance(value: unknown): unknown {
  return typeof value === "string" && value.startsWith("{") ? (parsedJson(value) ?? value) : value;
}

export function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The provenance a write sends, as an object, its JSON or an origin alone. A tool or a model over its limit is refused, except the one `held` has already. */
export function parseProvenance(value: unknown, held?: unknown): Result<Provenance, MediaError> {
  if (value === undefined || value === null || value === "") return ok({ origin: "unknown" });
  const sent = sentProvenance(value);
  const raw: unknown = typeof sent !== "string" ? sent : sent.startsWith("{") ? undefined : { origin: sent };
  if (!isNonNullObject(raw))
    return err(failure("VALIDATION", "media/default: provenance must be an object, its JSON or an origin string"));
  const p = storableTexts(raw);
  if (typeof p.origin !== "string" || !isOrigin(p.origin))
    return err(failure("VALIDATION", "media/default: provenance.origin must be human, ai, mixed or unknown"));
  const out: Provenance = { origin: p.origin };
  for (const member of ["tool", "model"] as const) {
    const name = p[member];
    if (name === undefined || name === "") continue;
    if (typeof name !== "string")
      return err(failure("VALIDATION", `media/default: provenance.${member} must be a text`));
    if (isLongerThan(name, LENGTH_LIMITS.aiTool) && !(isNonNullObject(held) && held[member] === name))
      return err(tooLong("media/default", `provenance.${member}`, name, LENGTH_LIMITS.aiTool));
    out[member] = name;
  }
  if (p.at !== undefined) {
    if (typeof p.at !== "number" || !Number.isFinite(p.at))
      return err(failure("VALIDATION", "media/default: provenance.at must be a number, the milliseconds since 1970"));
    out.at = p.at;
  }
  return ok(out);
}

export function checkPlainText(field: string, value: string): Result<void, MediaError> {
  if (isLongerThan(value, LENGTH_LIMITS.mediaText))
    return err(tooLong("media/default", field, value, LENGTH_LIMITS.mediaText));
  return ok();
}

export function folderPath(folder: string): string {
  return folder
    .split("/")
    .filter((p) => p !== "")
    .join("/");
}

export function safeFolder(folder: string): Result<string, MediaError> {
  const path = folderPath(folder);
  const parts = path === "" ? [] : path.split("/");
  if (parts.some((p) => p === "." || p === ".." || !/^[A-Za-z0-9._-]+$/.test(p)))
    return err(failure("VALIDATION", `media/default: invalid folder ${JSON.stringify(folder)}`));
  return ok(path);
}

export function exportTargetPath(
  base: string,
  folder: string,
  filename: string,
  used: Set<string>,
): { path: string; conflict: boolean } {
  const ext = extname(filename);
  const stem = ext === "" ? filename : filename.slice(0, -ext.length);
  let candidate = filename;
  let attempt = 1;
  while (used.has(resolvePath(base, folder, candidate))) {
    attempt += 1;
    candidate = `${stem}-${attempt}${ext}`;
  }
  const path = resolvePath(base, folder, candidate);
  used.add(path);
  return { path, conflict: attempt > 1 };
}
