import type { AttachContext } from "@michaelthielemann/kestrel";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import type { ImageVariants } from "@michaelthielemann/kestrel-contracts/images";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Document, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Result } from "@michaelthielemann/kestrel/result";
import type { z } from "zod";
import type { StampedFramingView } from "./framed.ts";
import type { FramingRefit } from "./refit.ts";
import type { Framing, Rect } from "./framing.ts";
import type { Renderer } from "./generate.ts";
import type { Decoder } from "./session.ts";
import type { ImageFailureCode } from "./failureCodes.ts";
import type { SizeRow } from "./sizes.ts";
import type { configSchema } from "./module.ts";

export type Config = Omit<z.output<typeof configSchema>, "storageMigrations">;

export type VariantState = "planned" | "pending" | "done" | "error" | "failed";

export interface Variant extends Document {
  mediaId: string;
  size: string;
  /** `<mediaId>/<size>`; unique, so the store holds at most one row per item and size. */
  slot: string;
  spec: string;
  width: number;
  height: number;
  format: string;
  key: string;
  /** The byte size of the render at `key`; `0` while the row has none, and its path then answers the original's bytes even if `key` holds a render. */
  bytes: number;
  state: VariantState;
  error: string | null;
  /** The code of `error`, an {@link ImageFailureCode}; `null` while there is no error and for rows stored before the code was recorded. */
  errorCode: string | null;
  attempts: number;
  updatedAt: number;
  /** The crop the row renders with, as `"left,top,width,height"` on the oriented original; `""` or `null` cuts from the centre. */
  crop: string | null;
  /** The crop of the bytes the last finished render left at the path, in the form of `crop`; `""` or `null` for the centre or no render yet. */
  renderedCrop: string | null;
  /** How many renders of the row left their bytes at its path (marked `done`, or a failed attempt whose bytes could not be taken back), counting one more when the row was placed at a path that held bytes before, raised to at least `2` when `syncPublic` rewrites a public copy of another byte size, and raised by one when `syncPublic` finds other bytes at its key than the row records and renders it again; `0` or `null` for none. From `2` on, the variant's public URL carries `?v=`. */
  renders: number | null;
  /** The width of the original after its EXIF orientation, as the row was planned; `0` or `null` when it is not known. */
  originalWidth: number | null;
  /** The height of the original after its EXIF orientation, as the row was planned; `0` or `null` when it is not known. */
  originalHeight: number | null;
  /** The sha256 of the original the row was planned and, once it is `done`, rendered from; `""` when the two differ, so the size has to be planned again; `null` when it is not known, as for a row stored before it was recorded, which is up to date as long as the file was never replaced. */
  originalHash: string | null;
}

export interface Retired extends Document {
  mediaId: string;
  file: string;
  /** `<mediaId>/<file>`; unique, so a file is retired at most once. */
  slot: string;
  retiredAt: number;
}

/** A path `images.prune` removed: it answers nothing, and only remembers that it held bytes, so a size registered again at it starts its render count at one. */
export interface Pruned extends Document {
  mediaId: string;
  file: string;
  /** `<mediaId>/<file>`; unique. */
  slot: string;
  prunedAt: number;
}

/** Whether a media item's variants are hidden: without public copies, not served and not exported until it is shown again. */
export interface Hidden extends Document {
  mediaId: string;
  hidden: boolean;
  /** The trash version of the move that set `hidden`; a hide or show with a lower version is ignored. */
  version: number;
  updatedAt: number;
}

/** The framing of one media item, with the oriented dimensions of the original it was last set or fitted to; a row without focus and crops is a reset one, kept for its `updatedAt`. */
export interface FramingRow extends Document {
  mediaId: string;
  focus: Rect | null;
  crops: Record<string, Rect>;
  width: number;
  height: number;
  updatedAt: number;
  /** The hash of the original the framing was last set on or fitted to, marked while that original could not be decoded; `null` for a row stored without it. */
  originalHash: string | null;
}

/** The lease on one media item: only its holder places, renders or writes the paths of the item's variants. */
export interface ItemLease extends Document {
  mediaId: string;
  /** The holder, or `""` while nobody holds the item. */
  writer: string;
  /** Until when the holder's lease runs; a lease past this time can be taken over. */
  writerUntil: number;
  /** `""`, or the mark of a request the holder has to serve by placing and rendering the item again before it lets go. A caller that finds it `""` leaves its own mark and may clear that mark with its own work; one that relies on a request already open gives it a new mark, so it is only cleared by serving it in full. */
  request: string;
  /** Whether a holder lost the lease while it wrote, so every rendered size of the item renders again. */
  redo: boolean;
  updatedAt: number;
}

export interface Job extends Document {
  state: "running" | "paused" | "done" | "error";
  total: number;
  done: number;
  failed: number;
  cursor: string;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  error: string | null;
  /** The `details.reason` of the failure that stopped the job, such as a `StorageReason`; `null` when it named none, absent on a row stored before reasons were recorded. */
  reason?: string | null;
}

export interface FailedVariant {
  mediaId: string;
  size: string;
  attempts: number;
  error: string | null;
  /** The stable code of `error`; `unknown` for a row stored before codes were recorded. */
  code: ImageFailureCode;
  updatedAt: number;
}

/** Effective sizes tallied by state for one media item; a `planned` row counts as pending. All zero for a non-eligible item. */
export interface VariantCounts {
  done: number;
  pending: number;
  error: number;
  failed: number;
}

export interface ImagesStatus {
  sizes: Array<SizeRow & { used: boolean; variants: { done: number; pending: number; error: number; failed: number } }>;
  job: Job | null;
  orphaned: { sizes: string[]; variants: number };
  registrySeen: boolean;
  failed: { variants: number; recent: FailedVariant[] };
}

export interface VariantBlob {
  data: Uint8Array;
  contentType: string;
  fallback: boolean;
  variant: "done" | "original";
}

export interface RetiredFailures {
  variants: number;
  media: number;
  job: Job | null;
}

export interface PublicSync {
  written: number;
  removed: number;
  planned: number;
  /** Copies whose source bytes are missing, and items the store refused while it took others. */
  missing: number;
}

export interface RunOptions {
  /** Whether an HTTP request waits for the answer. Its run waits ahead of the others, and while no slot is free the call leaves the run to the background and answers the stored rows, those still to render as `pending`. */
  fromRequest?: boolean;
  /** Told what {@link Images.refresh} changed of the stored framing, when the new original made it change. */
  reframed?: (refit: FramingRefit) => void;
}

export interface Images extends ImageVariants {
  register(sizes: unknown): Promise<Result<SizeRow[], KestrelError>>;
  sizes(): Promise<SizeRow[]>;
  exists(mediaId: string): Promise<Result<boolean, KestrelError>>;
  plan(mediaIds: string[]): Promise<Result<void, KestrelError>>;
  /** Renders the sizes of an item that wait for it, once a slot is free (see `renderConcurrency`). */
  generate(mediaId: string, options?: RunOptions): Promise<Result<Variant[], KestrelError>>;
  /** Fits the stored framing to the original as {@link Images.reframe} does, plans the stored rows of an item again from its original's current bytes (dimensions, crops, public placeholders) and renders every variant again at its path; for an original whose bytes were replaced. An item without rows is rendered as `generate` does. */
  refresh(mediaId: string, options?: RunOptions): Promise<Result<Variant[], KestrelError>>;
  sync(): Promise<Result<Job, KestrelError>>;
  resume(): Promise<Result<Job | null, KestrelError>>;
  retryFailed(mediaId?: string, options?: RunOptions): Promise<Result<RetiredFailures, KestrelError>>;
  /** Deletes the variants of undeclared sizes with their paths: the row, the private blob, the public copy and every retired path of the size. The paths then answer 404. */
  prune(names: string[]): Promise<Result<{ sizes: number; variants: number }, KestrelError>>;
  status(): Promise<Result<ImagesStatus, KestrelError>>;
  remove(mediaId: string): Promise<Result<number, KestrelError>>;
  variantsOf(mediaIds: string[]): Promise<Result<Map<string, Variant[]>, KestrelError>>;
  variantCounts(mediaIds: string[]): Promise<Result<Map<string, VariantCounts>, KestrelError>>;
  read(mediaId: string, file: string): Promise<Result<VariantBlob | null, KestrelError>>;
  exportTo(dir: string): Promise<Result<{ written: number; skipped: number }, KestrelError>>;
  /** The variant's public URL, `<publicPath>/<id>/variants/<file>`; from the row's second finished render on (`renders` from `2` on, a count a format change keeps, or raises by one when the new path held bytes before, and that `syncPublic` raises when it rewrites a public copy of another byte size or renders a row again whose key holds other bytes), followed by `?v=<token>`, which no other render of that path is given. */
  publicPath(mediaId: string, variant: Variant): string;
  publicCopyEnabled(): boolean;
  syncPublic(): Promise<Result<PublicSync, KestrelError>>;
  /** Withdraws the public copies of each known item's variants and retired paths; they are not served, exported or copied again until {@link Images.show}. Rows and private variants stay. Unknown ids are ignored. With `versions` (the media item's trash version per id), an id whose last hide or show carried a higher version is left alone, so the move that happened last decides; an entry that is not a whole number of at least zero counts as missing. */
  hide(mediaIds: string[], versions?: Readonly<Record<string, number>>): Promise<Result<void, KestrelError>>;
  /** Lifts {@link Images.hide} and writes the public copies of each item again; `versions` as for {@link Images.hide}. */
  show(mediaIds: string[], versions?: Readonly<Record<string, number>>): Promise<Result<void, KestrelError>>;
  /** The ids among `mediaIds` that are hidden. */
  hidden(mediaIds: string[]): Promise<Result<Set<string>, KestrelError>>;
  /** Replaces the framing of an eligible, ready, not hidden item (`NOT_FOUND` otherwise; `VALIDATION` for an invalid one, see `parseFraming`; `CONFLICT` with `details` `{ reason: "stale", updatedAt }` when `expectedUpdatedAt` names another version than the stored one, `0` for none, and the content differs) and re-plans the item: each `cover` size whose crop changes renders again at its path. An empty framing removes the stored one. */
  setFraming(
    mediaId: string,
    input: unknown,
    options?: { expectedUpdatedAt?: number },
  ): Promise<Result<{ id: string; framing: Framing & { updatedAt: number | null } }, KestrelError>>;
  /** For a replaced original: brings the stored dimensions to the new picture, narrows each crop that does not fit it to the picture or removes it, and raises the stamp; once per original, and without reading it where nothing is stored. `null` when no crop changed. With `bestEffort` a failure is logged and answers `null` too. */
  reframe(mediaId: string, options?: { bestEffort?: boolean }): Promise<Result<FramingRefit | null, KestrelError>>;
  /** The framing of each id with one entry per ratio of the effective `cover` sizes; an id without a stored framing gets the empty one. */
  framingsOf(mediaIds: string[]): Promise<Result<Map<string, StampedFramingView>, KestrelError>>;
  attach(kestrel: AttachContext): void;
  /** Starts no further render, sync job or repair. A render under way finishes; one that waits ends without an attempt, and its request stays on the item for {@link Images.resume}. */
  quiesce(): void;
  close(): Promise<void>;
}

export type NewVariant = Pick<
  Variant,
  | "mediaId"
  | "size"
  | "slot"
  | "spec"
  | "width"
  | "height"
  | "format"
  | "key"
  | "bytes"
  | "state"
  | "error"
  | "errorCode"
  | "attempts"
  | "updatedAt"
  | "crop"
  | "renderedCrop"
  | "renders"
  | "originalWidth"
  | "originalHeight"
  | "originalHash"
>;

export interface Lease {
  mediaId: string;
  token: string;
  request: string;
  redo: boolean;
}

export type CopyOutcome = "written" | "skipped" | "missing";

export interface Content {
  data: Uint8Array;
  contentType: string;
  rendered: boolean;
}

export interface Owner {
  row: Variant | null;
  retired: Retired | null;
}

export interface RenderSignals {
  touch: () => void;
  recrop: () => void;
}

export interface Original {
  data: Uint8Array;
  publishedType: string;
  /** The sha256 of `data`. */
  hash: string;
}

export interface ImagesDeps {
  blobs: Blobstore;
  db: Persistence;
  media: MediaFiles;
  /** Tells which bytes an original has, so {@link Images.sync} and {@link Images.resume} find the pictures whose sizes show an earlier original. */
  views?: MediaView;
  logger: Logger;
  render?: Renderer;
  /** Decodes an original once for a run; unused when `render` is given. */
  decode?: Decoder;
  /** The file a render process runs, with `isolation.process`; the module's own by default. */
  renderFile?: string;
  events?: Events;
  /** A start on a copy of the data: `attach` and `register` start no work of their own, which leaves the files of the deployed app alone. */
  localStart?: boolean;
}
