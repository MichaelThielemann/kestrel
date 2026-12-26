import type { KestrelError } from "@michaelthielemann/kestrel/errors";

/** Thrown for a file that is refused as it is: `failure` says why, and which limit it is over. */
export class SvgRefused extends Error {
  readonly failure: KestrelError;

  constructor(failure: KestrelError) {
    super(failure.message);
    this.name = "SvgRefused";
    this.failure = failure;
  }
}
