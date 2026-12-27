import type { OpsContext } from "./context.ts";
import { Interrupted } from "./interrupt.ts";
import { fixedText } from "./redact.ts";
import type { ObjectStore } from "./store.ts";

/** A clock or protection probe older than this was left behind by a delete that failed; `prune` removes it. */
export const PROBE_MAX_AGE_MS = 60 * 60 * 1000;

const PROBE_DIRS = ["probes/", ".kestrel-clock/"];

/** Removes the probes older than {@link PROBE_MAX_AGE_MS} in the backup location, and below the replica prefix when the backups live in a store of their own; one it cannot list or delete is warned about once. */
export async function removeStaleProbes(ctx: OpsContext, now: number): Promise<void> {
  const places: Array<[ObjectStore, string]> = [[ctx.backups, ctx.location]];
  if (ctx.env.backups.storage !== undefined) places.push([ctx.app, ctx.env.app.replicaPrefix]);
  const left: string[] = [];
  const failure =
    (key: string) =>
    (cause: unknown): void => {
      if (cause instanceof Interrupted) throw cause;
      left.push(key);
    };
  for (const [store, base] of places) {
    for (const dir of PROBE_DIRS) {
      const listed = await store.list(base + dir).catch((cause: unknown) => {
        failure(base + dir)(cause);
        return [];
      });
      for (const info of listed)
        if (now - info.lastModified >= PROBE_MAX_AGE_MS) await store.delete(info.key).catch(failure(info.key));
    }
  }
  if (left.length > 0)
    ctx.out.warn(
      `${left.length} stale probe(s) could not be listed or removed with the tool's credentials, such as ${left[0] ?? ""}; prune went on without them, and they stay in the store`,
      { hint: fixedText`run backup prune with credentials that may list and delete there` },
    );
}
