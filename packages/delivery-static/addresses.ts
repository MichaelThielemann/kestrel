import { err, failure, ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { RETRY_AFTER_SECONDS } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import { SITE } from "@michaelthielemann/kestrel-contracts/site";
import type { Introspection, ModuleProgress } from "@michaelthielemann/kestrel/defineModule";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { PublishAllReason } from "./reasons.ts";
import type { DeliveryError } from "./types.ts";

const POLL_MS = 100;
const LIMIT_MS = 10 * 60_000;

/** Waits until the addresses of the pages are complete, for a render of every page of a type. */
export interface AddressWait {
  /** Resolves once the addresses are complete; an error when they are not within the limit, when computing them failed, or when the process stops. */
  complete: (type: string) => Promise<Result<void, DeliveryError>>;
  /** Ends every wait, so that a stop need not wait for the addresses. */
  end: () => void;
}

/** Reads from the health of the booted instance whether the module behind `site@1` still computes or compares addresses. */
export function createAddressWait(
  { describe, health }: Pick<Introspection, "describe" | "health">,
  logger: Logger,
  limitMs = LIMIT_MS,
): AddressWait {
  const providers = new Set(
    describe()
      .modules.filter((module) => module.provides.includes(SITE.name))
      .map(({ name }) => name),
  );
  let isEnding = false;

  const unfinished = (): { module: string; progress: ModuleProgress } | undefined => {
    for (const entry of health().modules)
      if (entry.ok && entry.progress !== undefined && providers.has(entry.module))
        return { module: entry.module, progress: entry.progress };
    return undefined;
  };

  const refused = (type: string, reason: PublishAllReason, cause: string, hint: string): Result<never, DeliveryError> =>
    err(
      failure("TRANSIENT", `delivery/static: no entry of ${type} was rendered: ${cause}`, {
        details: { reason, retryAfterSeconds: RETRY_AFTER_SECONDS },
        hint,
      }),
    );

  return {
    async complete(type) {
      const since = performance.now();
      for (let isFirst = true; ; isFirst = false) {
        const found = unfinished();
        if (found === undefined) return ok(undefined);
        const { module, progress } = found;
        if (progress.failed === true)
          return refused(
            type,
            "paths-failed",
            `the module ${module} could not bring the addresses of the pages up to date, and its next attempt follows`,
            `remove the cause the log lines of ${module} name, then run it again`,
          );
        if (isEnding)
          return refused(
            type,
            "paths-stopping",
            "the process stops, and the addresses of the pages are not up to date yet",
            "run it again after the next start and let it end before the process stops",
          );
        if (performance.now() - since >= limitMs) {
          const done = progress.total > 0 ? `, ${progress.done} of ${progress.total} entries are done` : "";
          return refused(
            type,
            "paths-building",
            `the module ${module} did not bring the addresses of the pages up to date within ${Math.round(limitMs / 60_000)} minutes${done}`,
            "run it again once `kestrel status` names no path index any more",
          );
        }
        if (isFirst)
          logger.info(
            `delivery/static: rendering every entry of ${type} waits until the addresses of the pages are up to date`,
            { module, type },
          );
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    },

    end() {
      isEnding = true;
    },
  };
}
