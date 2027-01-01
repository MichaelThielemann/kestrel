import { createHash } from "node:crypto";
import { publicFormOf } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { STORAGE_REASONS, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";
import { failure, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Config, Original, Variant, VariantState } from "./types.ts";
import type { Framing, Rect } from "./framing.ts";
import { type Size, sizeSchema } from "./sizes.ts";

export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_RENDER_TIMEOUT_MS = 30000;

export const FAILURE_SAMPLE = 20;
export const PLACEMENT_CONCURRENCY = 4;
export const REPAIR_SAMPLE = 200;
/** How often a holder that leaves the render to a later run places an item again for requests that keep coming, before it lets the item go with the request open. */
export const SERVE_ROUNDS = 5;
export const NEW_ITEM_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PAGE = 500;
export const EVENT_CHUNK = 200;
export const VARIANTS_CHANGED = "images.variantsChanged";
export const UNDECODABLE = "cannot decode";
export const TIMED_OUT = "render timed out";
export const NO_ATTEMPTS_LEFT = "no attempts left; the last render did not finish";
export const RENDERABLE: ReadonlySet<VariantState> = new Set<VariantState>(["planned", "pending", "error"]);

export function publicTypeOf(contentType: string): string {
  return publicFormOf(contentType).contentType;
}

/** The failure that `what` could not be read, for a contract that knows only `TRANSIENT`; any other code of its cause is a defect and throws. */
export function unread(error: KestrelError, what: string): KestrelError<"TRANSIENT"> {
  if (error.code !== "TRANSIENT")
    throw new Error(`images/default: unexpected store error ${error.code}: ${error.message}`, { cause: error });
  const reason = storageReasonOf(error);
  return failure(
    "TRANSIENT",
    `images/default: could not read ${what}${reason === "storage-unknown" ? "" : `: ${STORAGE_REASONS[reason].text}`}`,
    { cause: error },
  );
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function parseSize(raw: unknown): Result<Size, KestrelError> {
  const parsed = sizeSchema.safeParse(raw);
  if (parsed.success) return ok(parsed.data);
  const issue = parsed.error.issues[0];
  return err(failure("VALIDATION", `images: ${issue?.path.join(".") ?? "size"}: ${issue?.message ?? "invalid size"}`));
}

export function fileOf(variant: Pick<Variant, "key">): string {
  const slash = variant.key.lastIndexOf("/");
  return slash === -1 ? variant.key : variant.key.slice(slash + 1);
}

export function slotOf(mediaId: string, name: string): string {
  return `${mediaId}/${name}`;
}

export function sizeNameOf(file: string): string {
  const dot = file.indexOf(".");
  return dot === -1 ? file : file.slice(0, dot);
}

export function takeTurns(lists: string[][], limit: number): string[] {
  const ids = new Set<string>();
  for (let i = 0; ids.size < limit && lists.some((list) => i < list.length); i += 1) {
    for (const list of lists) {
      const id = list[i];
      if (id !== undefined && ids.size < limit) ids.add(id);
    }
  }
  return [...ids];
}

export async function pool<T>(
  tasks: Array<() => Promise<Result<T, KestrelError>>>,
  limit: number,
): Promise<Result<T[], KestrelError>> {
  const results: T[] = [];
  let index = 0;
  let failureError: KestrelError | undefined;
  async function worker(): Promise<void> {
    for (;;) {
      const i = index++;
      if (i >= tasks.length || failureError !== undefined) return;
      const outcome = await tasks[i]!();
      if (isErr(outcome)) {
        failureError = outcome.error;
        return;
      }
      results.push(outcome.value);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => worker()));
  return failureError !== undefined ? err(failureError) : ok(results);
}

export function cropOf(row: Pick<Variant, "crop">): string {
  return row.crop ?? "";
}

export function renderedCropOf(row: Pick<Variant, "renderedCrop">): string {
  return row.renderedCrop ?? "";
}

export function versionToken(id: string, renders: number): string {
  let hash = 0x811c9dc5;
  for (const char of `${id}:${renders}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function sameRect(a: Rect | null, b: Rect | null): boolean {
  if (a === null || b === null) return a === b;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** The `originalHash` of a row once the bytes at its path are a render of `original`. */
export function hashOfRender(row: Variant, original: Original): string | null {
  const planned = row.originalHash ?? null;
  return planned === null || planned === original.hash ? planned : "";
}

/** The hash that tells one original from another, marked for one that was not decoded, so that it never counts as the one a framing is fitted to once it can be. */
export function originalHashOf(data: Uint8Array, decodable: boolean): string {
  const hash = sha256(data);
  return decodable ? hash : `undecoded:${hash}`;
}

/** How often a write of a framing reads it again when another call changed it in between. */
export const FRAMING_ATTEMPTS = 20;

export function sameFraming(a: Framing, b: Framing): boolean {
  const keys = Object.keys(a.crops);
  return (
    sameRect(a.focus, b.focus) &&
    keys.length === Object.keys(b.crops).length &&
    keys.every((key) => sameRect(a.crops[key] ?? null, b.crops[key] ?? null))
  );
}

export function isEmptyFraming(framing: Framing): boolean {
  return framing.focus === null && Object.keys(framing.crops).length === 0;
}

export function trashVersionOf(
  versions: Readonly<Record<string, number>> | undefined,
  mediaId: string,
): number | undefined {
  const version = versions?.[mediaId];
  return version !== undefined && Number.isSafeInteger(version) && version >= 0 ? version : undefined;
}

export function publicTreeOf(config: Config): string {
  return `${config.publicCopy?.prefix ?? ""}${config.publicPath.slice(1)}/`;
}
