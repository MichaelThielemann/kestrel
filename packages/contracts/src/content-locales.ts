import { defineContract } from "@michaelthielemann/kestrel/defineContract";
import type { ContentDocument, ContentError, LocaleOptions } from "./content.ts";
import type { Result } from "./errors.ts";

/** The options of {@link ContentLocales.amend}. */
export interface AmendOptions extends LocaleOptions {
  /** The `updatedAt` of the document as the caller read it, for a `patch` that depends on what it read. */
  expectedUpdatedAt?: number;
}

/**
 * Tells in which languages something was saved in a document, and changes a document without saving a language. A
 * provider of `content@1` that keeps a language whose texts were emptied should provide it too.
 */
export interface ContentLocales {
  /**
   * The languages something was saved in, in the order of the content model: every one `_translations` of `content@1`
   * names, and every one that was begun, or that lacks a value the model has required since. `null` when the document does
   * not exist, an empty list for a collection without localized fields. The one document of a `single` needs no `id`.
   */
  storedLocales(type: string, id?: string): Promise<Result<readonly string[] | null, ContentError>>;
  /**
   * `update` of `content@1` for a change nobody makes in an editor, such as a content migration: it does not count as a
   * save of the language it writes. One that {@link storedLocales} did not name before is named afterwards, and is `true`
   * in `_translations`, only where the values alone say so. In a language it did name, a text that changes is a change like
   * that of `update`: a provider that tells whether a translation is up to date tells those based on it as stale.
   *
   * With `expectedUpdatedAt`, a document whose stored `updatedAt` differs is not written: the answer is `CONFLICT` with
   * `details: { reason: "stale", updatedAt }`, the stored value. One that no longer exists is `NOT_FOUND`, as without it.
   * The provider compares and writes in one step, also where another process writes the same store, and gives the
   * document a later `updatedAt` with every change of any of its languages, by `amend` or by `content@1`.
   */
  amend(type: string, id: string, patch: Record<string, unknown>, options?: AmendOptions): Promise<Result<ContentDocument, ContentError>>;
}

export const CONTENT_LOCALES = defineContract<ContentLocales>()("content-locales@1", ["storedLocales", "amend"]);
