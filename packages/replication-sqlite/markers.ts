import type { Blobstore, BlobstoreError } from "@michaelthielemann/kestrel-contracts/blobstore";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Superseded } from "./supersedes.ts";

/** A file next to a generation's snapshot under `<prefix>gen/<generation>/`: `origin.json`, `applied.json`, `sealed.json`, `synced.json`, `supersedes.json` or `abandoned.json`. */
export type GenerationMarker = "origin" | "applied" | "sealed" | "synced" | "supersedes" | "abandoned";

/** Whether `name` is that of a marker file, without `.json`. */
export const isMarker = (name: string | undefined): name is GenerationMarker =>
  name === "origin" ||
  name === "applied" ||
  name === "sealed" ||
  name === "synced" ||
  name === "supersedes" ||
  name === "abandoned";

/** The key of a marker file of `generation`. */
export function markerKey(prefix: string, generation: string, marker: GenerationMarker): string {
  return `${prefix}gen/${generation}/${marker}.json`;
}

/** Reads a marker file of `generation`: null when it is missing, an empty object when it holds no JSON object. */
export async function readMarker(
  blobs: Blobstore,
  prefix: string,
  generation: string,
  marker: GenerationMarker,
): Promise<Result<Record<string, unknown> | null, BlobstoreError>> {
  const blob = await blobs.get(markerKey(prefix, generation, marker));
  if (isErr(blob)) return blob;
  if (blob.value === null) return ok(null);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(blob.value));
    return ok(isRecord(parsed) ? parsed : {});
  } catch {
    return ok({});
  }
}

/** `value` when it is a time in epoch milliseconds, else null. */
export const timeOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** How many WAL segments the `sealed.json` of `generation` names; null when it has none or that file names no number. */
export async function readSealedSegments(
  blobs: Blobstore,
  prefix: string,
  generation: string,
): Promise<Result<number | null, BlobstoreError>> {
  const seal = await readMarker(blobs, prefix, generation, "sealed");
  if (isErr(seal)) return seal;
  const segments = seal.value?.segments;
  return ok(typeof segments === "number" && Number.isSafeInteger(segments) && segments >= 0 ? segments : null);
}

/** Reads what a `supersedes.json` over `generation` says from the `sealed.json` of that generation; null when it has none. */
export async function readSealed(
  blobs: Blobstore,
  prefix: string,
  generation: string,
): Promise<Result<Superseded | null, BlobstoreError>> {
  const seal = await readMarker(blobs, prefix, generation, "sealed");
  if (isErr(seal)) return seal;
  return ok(seal.value === null ? null : { generation, sealedAt: timeOrNull(seal.value.at) });
}
