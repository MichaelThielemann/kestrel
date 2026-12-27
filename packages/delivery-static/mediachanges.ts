import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { errorData } from "@michaelthielemann/kestrel/logger";
import { unobserved } from "@michaelthielemann/kestrel/reads";
import { DATA_OUTCOME, MARK_CHUNK } from "./constants.ts";
import type { MediaField } from "./dataplan.ts";
import { chunks, unread } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";
import type { DeliveryError } from "./types.ts";

const REST_PER_EXPORT = 10;
const LONGEST_REST_MS = 300_000;

/** The type under which a change in the media library is recorded for the data files of `collection`. */
export function mediaChange(collection: string): string {
  return `_media/${collection}`;
}

/** The type under which a render records, as the id of a document, which state of the data files of `collection` it read. */
export function dataState(collection: string): string {
  return `_state/${collection}`;
}

/** What a change in the media library asks of the data files. */
export interface MediaChanges {
  /**
   * Tells that files of the media library changed: asks for the data files of every collection with a public entry, its
   * own or a referenced one, that names one of them, and marks the outputs that read those. A file the public may no
   * longer see, and the first change after a rest, is told at once. Other changes wait until ten times the duration of
   * the collection's last export has passed since its end, five minutes at most, and are then told together.
   * What cannot be read counts as shown and as withdrawn, so nothing is held back; the first such failure is answered
   * once every collection has had its turn.
   */
  mediaChanged: (ids: readonly string[]) => Promise<Result<{ marked: number }, DeliveryError>>;
  /** Tells what still waits. */
  flush: () => Promise<void>;
}

export function createMediaChanges(rt: Runtime): MediaChanges {
  const { content, now, deliveredLocales, data: sources, mediaView, logger, state } = rt.env;
  const waiting = new Map<string, NodeJS.Timeout>();
  const toldAt = new Map<string, number>();

  const isShown = async (
    { plan, field }: MediaField,
    ids: readonly string[],
  ): Promise<Result<boolean, DeliveryError>> => {
    const inLocale = [field, ...Object.keys(plan.filter)].some((name) => plan.localized.has(name));
    for (const chunk of chunks(ids, MARK_CHUNK)) {
      for (const locale of inLocale ? deliveredLocales : [""]) {
        const page = await unobserved(() =>
          content.list(
            plan.type,
            { ...plan.filter, [field]: { in: chunk } },
            { ...(locale === "" ? {} : { locale }), limit: 1 },
          ),
        );
        if (isErr(page))
          return err(
            unread(
              page.error,
              "content@1",
              `which entries of ${plan.type} name the changed files of the media library`,
            ),
          );
        if (page.value.items.length > 0) return ok(true);
      }
    }
    return ok(false);
  };

  const showing = async (ids: readonly string[]): Promise<{ collections: string[]; failed: DeliveryError | null }> => {
    const asked = new Map<string, Result<boolean, DeliveryError>>();
    const collections: string[] = [];
    let failed: DeliveryError | null = null;
    for (const [collection, { media }] of sources) {
      for (const field of media) {
        const key = `${field.plan.type}.${field.field}`;
        const shown = asked.get(key) ?? (await isShown(field, ids));
        asked.set(key, shown);
        if (isErr(shown)) failed ??= shown.error;
        else if (!shown.value) continue;
        collections.push(collection);
        break;
      }
    }
    return { collections, failed };
  };

  const tell = async (collection: string): Promise<Result<{ marked: number }, DeliveryError>> => {
    clearTimeout(waiting.get(collection));
    waiting.delete(collection);
    toldAt.set(collection, now());
    const requested = await rt.scheduler.requestData([collection]);
    const marked = await rt.dependents.markReaders(mediaChange(collection), []);
    return isErr(requested) ? requested : marked;
  };

  const tellLater = async (collection: string): Promise<void> => {
    const failed = (error: unknown): void =>
      logger.error(
        "delivery/static: a change in the media library did not reach the data files, the next delivery.resumeStale exports them",
        { collection, ...errorData(error) },
      );
    await tell(collection).then((told) => {
      if (isErr(told)) failed(told.error);
    }, failed);
  };

  const restOf = async (collection: string): Promise<Result<number, DeliveryError>> => {
    const last = await rt.exportfiles.readRecorded(`${DATA_OUTCOME}${collection}`);
    if (isErr(last)) return last;
    const rest = Math.min(LONGEST_REST_MS, REST_PER_EXPORT * (last.value?.ms ?? 0));
    return ok(Math.min(rest, Math.max(last.value?.at ?? 0, toldAt.get(collection) ?? 0) + rest - now()));
  };

  const isWithdrawn = async (ids: readonly string[]): Promise<Result<boolean, DeliveryError>> => {
    if (mediaView === undefined) return ok(false);
    const seen = await unobserved(() => mediaView.viewsOf(ids));
    if (isErr(seen))
      return err(
        unread(seen.error, "media-view@1", "whether the public may still see the changed files of the media library"),
      );
    return ok(seen.value.length < ids.length);
  };

  const mediaChanged: MediaChanges["mediaChanged"] = async (changed) => {
    const ids = [...new Set(changed)];
    const shown = await showing(ids);
    let { failed } = shown;
    const settled = <T>(result: Result<T, DeliveryError>, otherwise: T): T => {
      if (!isErr(result)) return result.value;
      failed ??= result.error;
      return otherwise;
    };
    let withdrawn: boolean | undefined;
    let marked = 0;
    for (const collection of shown.collections) {
      const rest = settled(await restOf(collection), 0);
      if (rest > 0 && !state.stopping) {
        withdrawn ??= settled(await isWithdrawn(ids), true);
        if (!withdrawn) {
          if (!waiting.has(collection))
            waiting.set(collection, setTimeout(() => void tellLater(collection), rest).unref());
          continue;
        }
      }
      marked += settled(await tell(collection), { marked: 0 }).marked;
    }
    return failed === null ? ok({ marked }) : err(failed);
  };

  return {
    mediaChanged,
    flush: async () => {
      for (const collection of [...waiting.keys()]) await tellLater(collection);
    },
  };
}
