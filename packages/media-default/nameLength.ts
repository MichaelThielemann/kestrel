import { extensionIn } from "./extensions.ts";

const MAX_NAME_BYTES = 200;

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const firstBytes = (text: string, count: number): string => String.fromCharCode(...bytesOf(text).subarray(0, count));

/** `name`, cut in front of its extension to the name length limit. */
export function capName(name: string): string {
  if (bytesOf(name).length <= MAX_NAME_BYTES) return name;
  const ext = extensionIn(name);
  const stem = ext === "" ? name : name.slice(0, -ext.length);
  return firstBytes(stem, MAX_NAME_BYTES - bytesOf(ext).length) + ext;
}

/** `<stem>-<attempt>.<ext>`, kept within the name length limit. */
export function suffixedName(filename: string, attempt: number): string {
  const ext = extensionIn(filename);
  const stem = ext === "" ? filename : filename.slice(0, -ext.length);
  const tail = `-${attempt}${ext}`;
  return `${firstBytes(stem, Math.max(MAX_NAME_BYTES - bytesOf(tail).length, 1))}${tail}`;
}
