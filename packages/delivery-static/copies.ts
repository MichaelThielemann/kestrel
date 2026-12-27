import { err, isErr, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import type { DeliveryError, StateRow } from "./types.ts";
import { COPIES, COPY_SOURCE, COPY_SUFFIX, STATE } from "./constants.ts";
import { reservedMatch, transientOnly } from "./helpers.ts";
import type { Runtime } from "./runtime.ts";

export function createCopies(rt: Runtime) {
  const { config, blobs, db, now, claimTtlMs, state } = rt.env;
  const { dbFailure, writeState } = rt.base;

  const recordCopies = async (): Promise<Result<void, DeliveryError>> => {
    const recorded = await writeState(COPIES, JSON.stringify({ at: now() }));
    if (isErr(recorded)) return recorded;
    state.copiesRecorded = true;
    return ok();
  };
  const copiesReady = async (): Promise<Result<void, DeliveryError>> => (state.copiesRecorded ? ok() : recordCopies());

  const copiesLeft = async (): Promise<Result<boolean, DeliveryError>> => {
    const row = await db.findOne<StateRow>(STATE, { id: COPIES });
    return isErr(row) ? err(dbFailure(row.error)) : ok(row.value !== null);
  };

  const recordedAt = (raw: string | null | undefined): number => {
    try {
      const parsed: unknown = JSON.parse(raw ?? "");
      return isRecord(parsed) && typeof parsed.at === "number" ? parsed.at : 0;
    } catch {
      return 0;
    }
  };

  const settleCopies = async (): Promise<Result<void, DeliveryError>> => {
    if (config.precompress) return recordCopies();
    const row = await db.findOne<StateRow>(STATE, { id: COPIES });
    if (isErr(row)) return err(dbFailure(row.error));
    if (row.value === null) return ok();
    const listed = await blobs.list(config.prefix);
    if (isErr(listed)) return err(transientOnly(listed.error, "blobstore@1"));
    const keys = new Set(listed.value.map((entry) => entry.key));
    const otherSites = rt.orphans.otherSitesIn(keys);
    const outdated: string[] = [];
    for (const key of keys) {
      const source = key.slice(0, -COPY_SUFFIX.length);
      if (!key.endsWith(COPY_SUFFIX) || !keys.has(source) || !COPY_SOURCE.test(source)) continue;
      const path = `/${source.slice(config.prefix.length)}`;
      if (reservedMatch(path, config.reservedPaths) !== undefined || reservedMatch(path, otherSites) !== undefined)
        continue;
      outdated.push(key);
    }
    const removed = await rt.removal.removeKeys(outdated);
    if (isErr(removed)) return removed;
    if (now() - recordedAt(row.value.value) <= claimTtlMs) return ok();
    const cleared = await db.deleteMany(STATE, { id: COPIES });
    return isErr(cleared) ? err(dbFailure(cleared.error)) : ok();
  };

  return { recordCopies, copiesReady, copiesLeft, recordedAt, settleCopies };
}
