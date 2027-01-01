import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import {
  progressText,
  RETRY_AFTER_SECONDS,
  type Building,
} from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { SiteReason } from "./reasons.ts";
import { Abort } from "./store.ts";

const BUILDING = "site-paths-building" satisfies SiteReason;
const OTHER_ROUTES = "site-routes-differ" satisfies SiteReason;
const OUTDATED = "rebuild-outdated" satisfies SiteReason;
const UPDATE_SECONDS = 60;

/** The refusal of a save while this process replaces the stored paths. */
export function beingBuilt({ failed, ...progress }: Building): Abort {
  return new Abort(
    failure(
      "TRANSIENT",
      `site/default: the path of the entry cannot be stored: ${progressText("the path index", { failed, ...progress })}`,
      {
        details: {
          reason: BUILDING,
          ...progress,
          ...(failed ? { failed } : {}),
          retryAfterSeconds: RETRY_AFTER_SECONDS,
        },
        hint: failed
          ? 'remove the cause the log line "site/default: the paths could not be computed again" names; the next attempt starts by itself'
          : "wait until the path index is built and save again; `kestrel status` shows how far it is",
      },
    ),
  );
}

/** The refusal of a save while another process replaces the stored paths. */
export function heldElsewhere(): Abort {
  return new Abort(
    failure(
      "TRANSIENT",
      "site/default: the path of the entry cannot be stored: another process of this database is replacing the stored paths",
      {
        details: { reason: BUILDING, retryAfterSeconds: RETRY_AFTER_SECONDS },
        hint: "save again in a few seconds; when the other process has stopped before it was done, start it again, or restart this one",
      },
    ),
  );
}

/** The refusal to store a path while the stored ones are those of other routes. */
export function otherRoutes(): Abort {
  return new Abort(
    failure(
      "TRANSIENT",
      "site/default: no path can be stored: this process runs with other routes than the one that stored the paths",
      {
        details: { reason: OTHER_ROUTES, retryAfterSeconds: UPDATE_SECONDS },
        hint: "finish the update, so that only processes with the routes of the stored paths run, and save there; when this process is the one to stay, restart it",
      },
    ),
  );
}

/** The refusal of a plan that more than `limit` entries were saved since. */
export function outdated(limit: number): Abort {
  return new Abort(
    failure(
      "TRANSIENT",
      `site/default: no path was stored: more than ${limit} entries were saved since site.planRebuild computed the paths`,
      {
        details: { reason: OUTDATED, retryAfterSeconds: RETRY_AFTER_SECONDS },
        hint: "run the pipeline again once the entries are saved",
      },
    ),
  );
}
