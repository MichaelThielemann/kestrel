import type { Blobstore, BlobstoreError } from "../blobstore.ts";
import { err, isErr, type KestrelError, ok, type Result } from "../errors.ts";

/**
 * Whether the cause of a failure lies outside the entry a loop just handled: the code is `TRANSIENT`, or the same call
 * can succeed later. Any other failure belongs to the entry, which the loop records and passes. A loop over entries
 * runs in {@link createEntryLoop}, which also tells one refused entry from a store that refuses all of them.
 */
export function causedOutsideEntry(error: KestrelError): boolean {
  return error.code === "TRANSIENT" || error.retryable;
}

/** What {@link createEntryLoop} needs of a loop. */
export interface EntryLoopOptions<Entry, E extends KestrelError> {
  /** How many writes the store has taken so far, such as {@link countWrites} counts them. An entry during which the number rises has reached the store. */
  writes: () => number;
  /** Records an entry that counts as failed, with its failure; it is called once per failure. */
  failed: (entry: Entry, error: E) => Promise<Result<void, E>>;
}

/** A loop over entries that all use the same store. */
export interface EntryLoop<Entry, E extends KestrelError> {
  /**
   * Handles the next entry with `work`. `Ok` means go on, also after a failure of the entry. `Err` halts the loop: a
   * failure the same call can overcome later, or two different entries in a row that were refused for good. Neither of
   * them counts as failed then, and the error is the one of the first.
   */
  handle(entry: Entry, work: () => Promise<Result<void, E>>): Promise<Result<void, E>>;
  /** Ends a loop without a further entry; an entry still undecided counts as failed. */
  end(): Promise<Result<void, E>>;
  /** Whether the failure of an entry waits for the next entry that reaches the store. A loop that stores its place keeps it before that entry meanwhile. */
  undecided(): boolean;
}

/**
 * Decides for a loop whether a store refused one entry or refuses every entry. After a failure outside the entry that no
 * retry heals, the next entry that reaches the store decides: when a write succeeds, the first entry counts as failed;
 * when it is refused for good too, whatever the reason, the loop halts. An entry with nothing to write, or one that
 * fails for its own reason before a write, decides nothing.
 */
export function createEntryLoop<Entry, E extends KestrelError>({
  writes,
  failed,
}: EntryLoopOptions<Entry, E>): EntryLoop<Entry, E> {
  let suspect: { entry: Entry; error: E } | null = null;
  const settle = async (): Promise<Result<void, E>> => {
    const settled = suspect;
    suspect = null;
    return settled === null ? ok(undefined) : failed(settled.entry, settled.error);
  };
  return {
    async handle(entry, work) {
      const before = writes();
      const done = await work();
      if (isErr(done) && causedOutsideEntry(done.error)) {
        if (done.error.retryable) return done;
        suspect ??= { entry, error: done.error };
        return suspect.entry === entry ? ok(undefined) : err(suspect.error);
      }
      const settled = writes() > before ? await settle() : ok(undefined);
      if (isErr(settled)) return settled;
      return isErr(done) ? failed(entry, done.error) : done;
    },
    end: settle,
    undecided: () => suspect !== null,
  };
}

/** `blobs` with a count of the calls that changed the store, for {@link EntryLoopOptions.writes}. */
export function countWrites(blobs: Blobstore): { blobs: Blobstore; writes: () => number } {
  let count = 0;
  const counted = async (call: Promise<Result<void, BlobstoreError>>): Promise<Result<void, BlobstoreError>> => {
    const answer = await call;
    if (!isErr(answer)) count += 1;
    return answer;
  };
  return {
    blobs: {
      put: (key, data, options) => counted(blobs.put(key, data, options)),
      get: (key) => blobs.get(key),
      remove: (key) => counted(blobs.remove(key)),
      move: (from, to) => counted(blobs.move(from, to)),
      list: (prefix) => blobs.list(prefix),
    },
    writes: () => count,
  };
}
