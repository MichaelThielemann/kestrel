import { errorData } from "./errorData.ts";
import type { Logger } from "./logger.ts";

/** Calls every function of `stoppers` once and empties the list; one that throws is logged and keeps neither the others nor the caller from going on. */
export function detachAll(stoppers: Array<() => void>, logger: Logger): void {
  for (const stop of stoppers.splice(0)) {
    try {
      stop();
    } catch (error) {
      logger.error("a module's detach function threw", errorData(error));
    }
  }
}
