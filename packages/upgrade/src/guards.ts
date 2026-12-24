import { STORAGE_REASONS, storageReasonOf } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

export { storageErrorText as errorText } from "@michaelthielemann/kestrel-contracts/helpers/storage-reason";

/** The line with the fix below the message of a full disk or an exhausted quota, by default the one of `storage-full`; nothing for any other thrown value. */
export function spaceHint(thrown: unknown, fix = STORAGE_REASONS["storage-full"].hint): string {
  return storageReasonOf(thrown) === "storage-full" ? `\nhint: ${fix ?? ""}` : "";
}

/** The line with the fix below the message of any failure: its own `hint`, or the one of {@link spaceHint}. */
export function hintLine(failure: unknown): string {
  const hint = isRecord(failure) ? failure.hint : undefined;
  return typeof hint === "string" ? `\nhint: ${hint}` : spaceHint(failure);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number";
}
