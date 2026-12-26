import { err, failure, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { textLength } from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { fileNameOf, isLongerThan, LENGTH_LIMITS, tooLong } from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { withoutControlCharacters } from "@michaelthielemann/kestrel-contracts/helpers/text-characters";
import { FOLDERS } from "./constants.ts";
import { folderPath, safeFolder } from "./helpers.ts";
import type { MediaReason } from "./reasons.ts";
import type { Runtime } from "./runtime.ts";
import type { MediaError } from "./types.ts";

const FOLDER_LIMIT = LENGTH_LIMITS.mediaFolder;

/** Refuses to rename an item to a file name over its limit, judged without the folders before it and without its control characters; the name the item has, `held`, passes. */
export function checkFilename(filename: string, held: string): Result<void, MediaError> {
  const name = withoutControlCharacters(fileNameOf(filename));
  return name !== held && isLongerThan(name, LENGTH_LIMITS.fileName) ? err(tooLong("media/default", "filename", name, LENGTH_LIMITS.fileName)) : ok();
}

/** The folder a write names as `field` of its body, as `safeFolder` reads it. A new one has to keep to the limit of a folder; one that exists is taken at any length. */
export async function namedFolder(rt: Runtime, folder: string, field: "folder" | "path"): Promise<Result<string, MediaError>> {
  const path = folderPath(folder);
  if (isLongerThan(path, FOLDER_LIMIT)) {
    const exists = await rt.rows.folderExists(path);
    if (isErr(exists)) return exists;
    if (!exists.value) return err(tooLong("media/default", field, path, FOLDER_LIMIT));
  }
  return safeFolder(path);
}

/** Refuses a new name `target` for the folder `source` under which a folder inside it would get longer than its limit; `inside` are the folders of the items in it. */
export async function checkInnerFolders(rt: Runtime, source: string, target: string, inside: readonly string[]): Promise<Result<void, MediaError>> {
  const grown = textLength(target) - textLength(source);
  if (grown <= 0) return ok();
  let longest = inside.reduce((most, folder) => Math.max(most, textLength(folder)), 0);
  const nested = await rt.rows.eachInSubtree<{ id: string; path: string }>(FOLDERS, "path", source, async ({ path }) => {
    longest = Math.max(longest, textLength(path));
    return ok();
  });
  if (isErr(nested)) return nested;
  const over = longest + grown - FOLDER_LIMIT;
  if (over <= 0) return ok();
  return err(failure("VALIDATION", `media/default: a folder inside ${source} would have ${longest + grown} characters, more than the ${FOLDER_LIMIT} allowed, so nothing was renamed`, { details: { reason: "too-long" satisfies MediaReason, field: "path", limit: FOLDER_LIMIT }, hint: `choose a name that is at least ${over} characters shorter` }));
}
