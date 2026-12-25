/** An entry of the trash that holds a translation of a document. */
export interface DetachedTranslation {
  /** The id of the trash entry, which a pipeline that restores a translation takes. */
  id: string;
  /** The language of the translation; `null` where the entry names none. */
  locale: string | null;
}

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * The translations of the document this run brought back from the trash that are still in it, in the order of the
       * site's languages; empty when the run brought back a translation.
       */
      detachedTranslations?: readonly DetachedTranslation[];
    }
  }
}
