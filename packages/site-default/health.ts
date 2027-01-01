import type { ModuleHealth } from "@michaelthielemann/kestrel/defineModule";
import { progressText } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { SitePaths } from "./paths.ts";

const REPLACED_EXPECTED_MS = 60_000;

/** What `health()` says of the stored paths: how far they are, and what keeps saves or re-renders waiting. */
export function pathHealth(paths: SitePaths | undefined): ModuleHealth {
  const building = paths?.building() ?? null;
  const comparing = paths?.comparing() ?? null;
  if (building === null && paths?.hasOtherRoutes() === true)
    return {
      ok: true,
      note: "this process runs with other routes than the one that stored the paths, so it refuses every save that would store one: finish the update, so that only processes with those routes run, or restart this process when it is the one to stay",
    };
  if (building === null && comparing !== null)
    return {
      ok: true,
      note: comparing.failed
        ? "the stored paths could not be compared with the entries, and the next attempt follows"
        : "the stored paths are being compared with the entries",
      progress: {
        what: "path index",
        done: 0,
        total: 0,
        checking: true,
        ...(comparing.failed ? { failed: true } : {}),
      },
    };
  const replacedFor = paths?.replacedFor() ?? null;
  if (building === null && replacedFor !== null && replacedFor >= REPLACED_EXPECTED_MS)
    return {
      ok: true,
      note: `the stored paths have been replaced by another process for ${Math.round(replacedFor / 1000)} s, so re-renders wait: that process still computes them, or it stopped before it was done; let it finish, and if it no longer runs, start it again or restart this one`,
    };
  if (building === null) return { ok: true };
  const { failed, ...progress } = building;
  return {
    ok: true,
    note: progressText("the path index", building),
    progress: { what: "path index", ...progress, ...(failed ? { failed } : {}) },
  };
}
