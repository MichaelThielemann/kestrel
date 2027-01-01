import type { MediaChecksums } from "@michaelthielemann/kestrel-contracts/media-view";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, Original, Variant } from "./types.ts";
import { PAGE, REPAIR_SAMPLE } from "./helpers.ts";
import { VARIANTS } from "./collections.ts";

/** How long `images.resume` leaves a picture alone whose stored original was not the one its item records, while the item records the same. */
export const RECHECK_MS = 60 * 60 * 1000;

/** The pictures whose original was replaced: bringing their sizes to the new bytes, and finding those whose sizes still show the earlier ones. A size without a noted checksum was made before checksums were noted, so it shows an earlier original exactly when the file was ever replaced; where that is not known, it is left alone. */
export function createOriginals(rt: Runtime) {
  const { db, logger, now, views } = rt.env;
  const { state } = rt;
  const refused = new Map<string, { hash: string; recorded: string; at: number }>();
  let cursor = "";

  const refresh: Images["refresh"] = async (mediaId, options = {}) => {
    const refit = await rt.admin.reframe(mediaId);
    if (isErr(refit)) return refit;
    if (refit.value !== null) {
      const { limited, removed } = refit.value;
      logWarn(
        logger,
        `images: the new original of media/${mediaId} does not match the shape of stored crops, so they were narrowed (${limited.join(", ") || "none"}) or removed (${removed.join(", ") || "none"}); the earlier rectangles are not kept`,
        {
          mediaId,
          limited,
          removed,
          hint: "add images.reframe behind media.replace, so that the answer of the replacement names them, or check the crops of the item in the media library",
        },
      );
      options.reframed?.(refit.value);
    }
    return rt.runs.refresh(mediaId, options);
  };

  const waits = (mediaId: string, known: MediaChecksums | undefined): boolean => {
    const last = refused.get(mediaId);
    return last !== undefined && last.recorded === known?.checksums.join() && now() - last.at < RECHECK_MS;
  };

  async function behind(
    mediaIds: string[],
    { patient = false }: { patient?: boolean } = {},
  ): Promise<Result<string[], KestrelError>> {
    const stored = await rt.store.variantsOf(mediaIds);
    if (isErr(stored)) return stored;
    const declared = new Set(state.effective.map((size) => size.name));
    const noted = new Map<string, Array<string | null>>();
    for (const [mediaId, rows] of stored.value) {
      const hashes = rows.flatMap((row) => (declared.has(row.size) ? [row.originalHash ?? null] : []));
      if (hashes.length > 0) noted.set(mediaId, hashes);
    }
    const held = new Map<string, MediaChecksums>();
    if (views !== undefined && noted.size > 0) {
      const known = await views.checksumsOf([...noted.keys()]);
      if (isErr(known)) return known;
      for (const entry of known.value) held.set(entry.id, entry);
    }
    const lags = (hash: string | null, known: MediaChecksums | undefined): boolean => {
      if (hash === "") return true;
      if (known === undefined) return false;
      return hash === null ? known.replaced : !known.checksums.includes(hash);
    };
    return ok(
      [...noted].flatMap(([mediaId, hashes]) =>
        hashes.some((hash) => lags(hash, held.get(mediaId))) && !(patient && waits(mediaId, held.get(mediaId)))
          ? [mediaId]
          : [],
      ),
    );
  }

  async function nextBehind(): Promise<Result<{ ids: string[]; mixed: Variant[] }, KestrelError>> {
    const declared = { in: state.effective.map((size) => size.name) };
    const mixed = await db.findMany<Variant>(
      VARIANTS,
      { size: declared, originalHash: "" },
      { limit: REPAIR_SAMPLE, sort: { updatedAt: "asc" } },
    );
    if (isErr(mixed)) return mixed;
    const rows = mixed.value.items;
    const noted = views === undefined ? ok([]) : await nextNoted(declared);
    if (isErr(noted)) return noted;
    const found = await behind([...new Set([...rows.map((row) => row.mediaId), ...noted.value])], { patient: true });
    return isErr(found) ? found : ok({ ids: found.value, mixed: rows });
  }

  async function nextNoted(declared: { in: string[] }): Promise<Result<string[], KestrelError>> {
    const page = await db.findMany<Variant>(
      VARIANTS,
      { size: declared, mediaId: { gt: cursor } },
      { limit: PAGE, sort: { mediaId: "asc", id: "asc" } },
    );
    if (isErr(page)) return page;
    const ids = [...new Set(page.value.items.map((row) => row.mediaId))];
    const more = page.value.items.length === PAGE;
    if (more && ids.length > 1) ids.pop();
    cursor = more ? (ids.at(-1) ?? "") : "";
    return ok(ids);
  }

  async function asRecorded(mediaId: string, { hash }: Original): Promise<Result<boolean, KestrelError>> {
    if (views === undefined) return ok(true);
    const known = await views.checksumsOf([mediaId]);
    if (isErr(known)) return known;
    const [recorded] = known.value;
    if (recorded === undefined) return ok(true);
    if (recorded.checksums.includes(hash)) {
      refused.delete(mediaId);
      return ok(true);
    }
    const last = refused.get(mediaId);
    const current = { hash, recorded: recorded.checksums.join(), at: now() };
    if (last?.hash === hash && last.recorded === current.recorded) {
      refused.set(mediaId, current);
      return ok(false);
    }
    const again = await rt.copies.loadOriginal(mediaId);
    if (isErr(again)) return again;
    if (again.value?.hash !== hash) return ok(false);
    refused.set(mediaId, current);
    logWarn(
      logger,
      `images: the stored original of media/${mediaId} is not the one its item records, so its sizes are not rendered again`,
      {
        mediaId,
        reason: "original-not-as-recorded",
        stored: hash,
        recorded: recorded.checksums,
        hint: "send the right file with media.replace, or put the original with a recorded checksum back into the blob store",
      },
    );
    return ok(false);
  }

  return { refresh, behind, nextBehind, asRecorded, isRefused: (mediaId: string) => refused.has(mediaId) };
}
