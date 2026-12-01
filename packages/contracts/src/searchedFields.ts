declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /**
       * The fields of the listed items, besides the name, that a search of this run matched against, set by a
       * list step when the request asked to search them; absent otherwise. A step after it that withholds fields
       * from the caller can refuse a search over a field it withholds, because the order and the count of the
       * answer would show it.
       */
      searchedFields?: string[];
    }
  }
}

export {};
