import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { logWarn } from "@michaelthielemann/kestrel/logger";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { Runtime } from "./runtime.ts";
import type { Images, Variant } from "./types.ts";
import { PAGE, REPAIR_SAMPLE } from "./helpers.ts";
import { VARIANTS } from "./collections.ts";

/** The pictures whose original was replaced: bringing their sizes to the new bytes, and finding those whose sizes still show the earlier ones. A size without a noted checksum counts as unknown, never as behind. */
export function createOriginals(rt: Runtime) {
  const { db, logger, views } = rt.env;
  const { state } = rt;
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

  async function behind(mediaIds: string[]): Promise<Result<string[], KestrelError>> {
    const stored = await rt.store.variantsOf(mediaIds);
    if (isErr(stored)) return stored;
    const declared = new Set(state.effective.map((size) => size.name));
    const noted = new Map<string, Set<string>>();
    for (const [mediaId, rows] of stored.value) {
      const hashes = rows.flatMap((row) =>
        declared.has(row.size) && typeof row.originalHash === "string" ? [row.originalHash] : [],
      );
      if (hashes.length > 0) noted.set(mediaId, new Set(hashes));
    }
    const held = new Map<string, readonly string[]>();
    if (views !== undefined && noted.size > 0) {
      const known = await views.checksumsOf([...noted.keys()]);
      if (isErr(known)) return known;
      for (const { id, checksums } of known.value) held.set(id, checksums);
    }
    return ok(
      [...noted].flatMap(([mediaId, hashes]) => {
        const checksums = held.get(mediaId);
        return [...hashes].some((hash) => hash === "" || checksums?.includes(hash) === false) ? [mediaId] : [];
      }),
    );
  }

  async function nextBehind(): Promise<Result<string[], KestrelError>> {
    const declared = { in: state.effective.map((size) => size.name) };
    const mixed = await db.findMany<Variant>(
      VARIANTS,
      { size: declared, originalHash: "" },
      { limit: REPAIR_SAMPLE, sort: { updatedAt: "asc" } },
    );
    if (isErr(mixed)) return mixed;
    const ids = mixed.value.items.map((row) => row.mediaId);
    if (views === undefined) return ok([...new Set(ids)]);
    const page = await db.findMany<Variant>(
      VARIANTS,
      { size: declared, originalHash: { ne: null }, mediaId: { gt: cursor } },
      { limit: PAGE, sort: { mediaId: "asc", id: "asc" } },
    );
    if (isErr(page)) return page;
    const noted = [...new Set(page.value.items.map((row) => row.mediaId))];
    const more = page.value.items.length === PAGE;
    if (more && noted.length > 1) noted.pop();
    const found = await behind(noted);
    if (isErr(found)) return found;
    cursor = more ? (noted.at(-1) ?? "") : "";
    return ok([...new Set([...ids, ...found.value])]);
  }

  return { refresh, behind, nextBehind };
}
