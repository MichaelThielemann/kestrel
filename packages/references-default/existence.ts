import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { MediaView } from "@michaelthielemann/kestrel-contracts/media-view";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import type { ReferencesError, Target } from "./impl.ts";

const PAGE = 100;

/** Where the documents and files a reference may name are looked up. */
export interface ExistenceSources {
  content: Content;
  db: Pick<Persistence, "findMany">;
  media: MediaFiles | undefined;
  mediaView: MediaView | undefined;
  target: (name: string) => Target;
}

/** The target and id of a reference. */
export interface TargetId {
  toTarget: string;
  toId: string;
}

/** Tells which documents and files exist: `existing` among ids of one target, `existingOf` for references to several. */
export function createExistence({ content, db, media, mediaView, target }: ExistenceSources) {
  const { types } = content.model();
  const presentAmong = async (at: Target, ids: readonly string[]): Promise<Result<string[], ReferencesError>> => {
    if ("media" in at && mediaView !== undefined) {
      const visible = await mediaView.viewsOf(ids);
      return isErr(visible) ? visible : ok(visible.value.map(({ id }) => id));
    }
    if ("media" in at) {
      const files = await media!.files(ids);
      return isErr(files) ? files : ok(files.value.map(({ id }) => id));
    }
    if ("content" in at) {
      if (types[at.content]?.kind === "single") {
        const doc = await content.get(at.content);
        return isErr(doc) ? doc : ok(doc.value === null ? [] : [doc.value.id]);
      }
      const page = await content.list(at.content, { id: { in: ids } }, { limit: ids.length });
      return isErr(page) ? page : ok(page.value.items.map(({ id }) => id));
    }
    const page = await db.findMany(at.collection, { id: { in: ids } });
    return isErr(page) ? page : ok(page.value.items.map(({ id }) => id));
  };

  const existing = async (name: string, ids: readonly string[]): Promise<Result<Set<string>, ReferencesError>> => {
    const at = target(name);
    const wanted = [...new Set(ids)];
    const found = new Set<string>();
    for (let from = 0; from < wanted.length; from += PAGE) {
      const present = await presentAmong(at, wanted.slice(from, from + PAGE));
      if (isErr(present)) return present;
      for (const id of present.value) found.add(id);
    }
    return ok(found);
  };

  const existingOf = async (
    refs: ReadonlyArray<TargetId>,
  ): Promise<Result<(ref: TargetId) => boolean, ReferencesError>> => {
    const wanted = new Map<string, Set<string>>();
    for (const { toTarget, toId } of refs) wanted.set(toTarget, (wanted.get(toTarget) ?? new Set<string>()).add(toId));
    const found = new Map<string, Set<string>>();
    for (const [name, ids] of wanted) {
      const present = await existing(name, [...ids]);
      if (isErr(present)) return present;
      found.set(name, present.value);
    }
    return ok(({ toTarget, toId }) => found.get(toTarget)?.has(toId) === true);
  };

  return { existing, existingOf };
}
