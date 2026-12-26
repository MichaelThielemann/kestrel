import type { KestrelError, Result } from "./errors.ts";

/** One document in one language, as `site.pathsMoved` names it; `locale` is `""` without languages. */
export interface DocumentLocale {
  type: string;
  docId: string;
  locale: string;
}

/**
 * Where a delivery stores one document in one language for the public. `delivered` is `false` for a type or a
 * language the delivery does not store at all, so nothing can be waited for. Otherwise `path` is the address whose
 * files are the last ones stored for it, `null` while it has none.
 */
export type DeliveredPath = { delivered: false } | { delivered: true; path: string | null };

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * Asks the delivery of this run where it serves the given documents at the moment of the call, one answer per
       * entry in their order. A step that publishes an address for one of them, such as the target of a redirect,
       * leaves it out while the document is not served there. `Err` when the delivery cannot say; the step then
       * publishes nothing, since a list by half would drop what it does not know.
       */
      deliveredPaths?: (documents: readonly DocumentLocale[]) => Promise<Result<DeliveredPath[], KestrelError<"TRANSIENT">>>;
    }
  }
}
