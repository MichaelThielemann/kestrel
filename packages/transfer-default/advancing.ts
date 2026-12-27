import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Result } from "@michaelthielemann/kestrel/result";
import {
  createAdvancing as advancingOf,
  type Advancing,
} from "@michaelthielemann/kestrel-contracts/helpers/jobs.advancing";

/** Runs `pass` over the running imports or exports, one pass at a time, for `transfer.advance` and in the background. */
export function createAdvancing(
  logger: Logger | undefined,
  what: "jobs" | "exports",
  pass: () => Promise<Result<{ jobs: number; cut: boolean }, KestrelError>>,
): Advancing {
  return advancingOf(
    logger,
    {
      failed: `transfer/default: advancing the ${what} failed`,
      next: "the next transfer.advance tries again",
      held: "transfer.advance tries again after stuckAfterSeconds",
    },
    pass,
  );
}
