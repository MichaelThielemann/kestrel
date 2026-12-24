import { errorData } from "./errorData.ts";
import type { Logger } from "./logger.ts";

/** What ends the work a module began in `attach`, or for its event triggers. */
export interface Stopper {
  /** The name of that module. */
  module: string;
  stop: () => void;
}

/** Calls every one of `stoppers` once and empties the list; one that throws is logged with its module and keeps neither the others nor the caller from going on. */
export function detachAll(stoppers: Stopper[], logger: Logger): void {
  for (const { module, stop } of stoppers.splice(0)) {
    try {
      stop();
    } catch (error) {
      logger.error(`detach failed for module "${module}"`, { module, ...errorData(error) });
    }
  }
}
