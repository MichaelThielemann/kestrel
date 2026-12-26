import type { Gaps, UndeclaredLoss } from "./completeness.ts";

/** The required places an entry to import would leave empty in content that stands live, and what its import does instead. */
export interface ImportGaps {
  /**
   * `"offline"`: the entry is written in a state that is not live. `"skip"`: it is not written and what is stored stays,
   * because a live document would get the gaps or the type has no state that is not live.
   */
  action: "offline" | "skip";
  /** Present when the languages of the document share their state: the whole document then stays offline. */
  shared?: true;
  /** One entry per language with gaps; `locale` is missing where the content model has no languages. */
  gaps: (Gaps & { locale?: string })[];
  /** The totals of all languages added up. */
  total: number;
}

/** What the file holds of the document of the entry a run writes. */
export interface ImportedDocument {
  /** The languages the file brings the document in, the one of the entry included. The check counts on their entries, a write does not: one may still fail. */
  locales: readonly string[];
  /** Whether the check found a gap, in any of these languages, that keeps the whole document offline. */
  offline: boolean;
}

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The gaps the check of an entry to import found; missing when it has none that matter. */
      importGaps?: ImportGaps;
      /** What writing the entry over the stored one deletes there because the site no longer declares it, as the check found it; missing when it deletes none of it. */
      importLoss?: UndeclaredLoss;
      /** The creator of the job agreed that its writes delete what the site no longer declares of the stored entries; written only by the step that loads the run's work. */
      removeUndeclared?: true;
      /** The document of the entry an event run writes; written only by the step that loads the run's work. */
      importedDocument?: ImportedDocument;
    }
  }
}
