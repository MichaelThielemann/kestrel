import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { binaryResult, type BinaryResult, type Context } from "@michaelthielemann/kestrel/context";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { MovedPath, SearchIndexFile, WithheldReason } from "./impl.ts";

export function documentId(ctx: Context): string | null {
  const result = boundaryCast<{ id?: unknown } | undefined>(ctx.result, "host");
  if (typeof result?.id === "string") return result.id;
  return typeof ctx.payload.id === "string" ? ctx.payload.id : null;
}

export const WITHHELD_REASONS: readonly WithheldReason[] = ["redirected", "gone"];

export function isWithheldReason(value: string): value is WithheldReason {
  return WITHHELD_REASONS.some((reason) => reason === value);
}

export function changedIds(payload: Record<string, unknown>): string[] {
  const ids = Array.isArray(payload.ids) ? payload.ids.filter((v): v is string => typeof v === "string") : [];
  if (typeof payload.id === "string") ids.push(payload.id);
  return [...new Set(ids)];
}

export function isMovedPath(value: unknown): value is MovedPath {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    typeof value.id === "string" &&
    typeof value.locale === "string" &&
    (value.from === null || typeof value.from === "string") &&
    (value.to === null || typeof value.to === "string")
  );
}

export function previousResult(ctx: Context): Record<string, unknown> {
  return isRecord(ctx.result) ? ctx.result : {};
}

export function exportedFile(file: SearchIndexFile): BinaryResult {
  const result = binaryResult(file.data, file.contentType, file.name);
  result.headers = { etag: `"${file.sha256}"`, "cache-control": "no-cache" };
  return result;
}
