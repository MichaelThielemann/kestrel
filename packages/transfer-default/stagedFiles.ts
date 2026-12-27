import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { stagedPrefix } from "./staging.ts";
import { ENTRIES, type EntryRow, type Refusal } from "./store.ts";

const PAGE = 500;

/** Why the import of job `jobId` cannot start: the blobstore lacks a file its staging wrote, as after a restore, since a backup leaves those files out. `null` when every one is there. */
export async function missingStagedFiles(
  db: Persistence,
  blobs: Blobstore,
  prefix: string,
  jobId: string,
): Promise<Result<Refusal | null, KestrelError>> {
  let held: Set<string> | null = null;
  let staged = 0;
  let missing = 0;
  for (let offset = 0; ; offset += PAGE) {
    const page = await db.findMany<EntryRow>(
      ENTRIES,
      { jobId, collection: null, area: "media" },
      { sort: { sourceId: "asc" }, limit: PAGE, offset },
    );
    if (isErr(page)) return page;
    if (held === null && page.value.items.length > 0) {
      const listed = await blobs.list(stagedPrefix(prefix, jobId));
      if (isErr(listed)) return listed;
      held = new Set(listed.value.map((blob) => blob.key));
    }
    for (const row of page.value.items) {
      if (row.file === null) continue;
      staged++;
      if (row.file.some((key) => held?.has(key) !== true)) missing++;
    }
    if (page.value.items.length < PAGE) break;
  }
  if (missing === 0) return ok(null);
  return ok({
    reason: "file-missing",
    message: `the staged files of ${missing} of ${staged} media items are missing from the blobstore, so nothing was imported`,
  });
}
