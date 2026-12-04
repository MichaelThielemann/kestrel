/** The user an event run acts for, named by the step that loaded the run's work; no trigger can supply it. */
export interface Actor {
  userId: string;
}

/** How a run rewrites the ids of the references in the entry it writes. */
export interface Remap {
  /** The new id per `<target>:<old id>` (for example `pages:<id>`); an id that is not listed stays as it is. */
  ids: Readonly<Record<string, string>>;
  /** The `ref` fields this run writes empty because a cycle of references is cut there; a later run writes them. */
  defer?: readonly string[];
}

/** One reference found in an entry, before any rewrite. */
export interface FoundRef {
  /** The reference target as configured for the references module (`pages`, `media`, …). */
  target: string;
  id: string;
  /** The field that holds it. */
  field: string;
  /** `"field"` for a `ref` field, which a save checks; `"body"` for a position inside a `json` field, which it does not. */
  via: "field" | "body";
  /** Whether the field is a required `ref` field; always `false` for `"body"`. */
  required: boolean;
}

/** What a stored entry means for an entry about to be written: absent, the same, different, or in the way. */
export type ImportCheckStatus = "new" | "unchanged" | "changed" | "conflict";

/** The public path an entry would get, and what blocks it. */
export interface ImportPathCheck {
  /** `null` when the path cannot be computed before the write, e.g. because the parent does not exist yet. */
  path: string | null;
  /** What keeps the path from being written: a short reason and, when another document holds it, its id. */
  conflict: { reason: string; id?: string } | null;
  /** The id the route's parent field holds, when the route has one and the entry sets it; tells apart same slugs under different parents while `path` is `null`. */
  parent?: string;
}

/** The verdict of the check steps on one entry; they write nothing else. */
export interface ImportCheck {
  status: ImportCheckStatus;
  /** The stored entry the verdict compares with, when there is one. */
  existingId?: string;
  /** Why the status is `changed` or `conflict`, as a short machine-readable word. */
  reason?: string;
  path?: ImportPathCheck;
}

/** A line a step adds to the job report about the entry its run writes. */
export interface TransferReportLine {
  /** A short machine-readable word, e.g. `state-not-kept`. */
  reason: string;
  /** The id of the document the line is about. */
  document: string;
  locale?: string;
  /** The field of the entry the line is about. */
  field?: string;
  /** The value of the file that was not written. */
  value?: string;
  /** The value written instead. */
  written?: string;
}

/** Which kind of job a run belongs to, and where its steps report what they did not take from the file. */
export interface TransferJob {
  /** `"migration"` keeps the source ids; any other value, like an absent member, means an import. */
  mode: "import" | "migration";
  /** Adds a line to the report of the entry this run writes; the line is kept only when the run succeeds. */
  report(line: TransferReportLine): void;
}

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The user an event run acts for; written only by the step that loads the run's work. */
      actor?: Actor;
      /** The job of an event run; written only by the step that loads the run's work, never by a trigger. */
      transferJob?: TransferJob;
      /** The id table a run rewrites references with. */
      remap?: Remap;
      /** Every reference the rewriting step saw in the entry. */
      foundRefs?: FoundRef[];
      /** The verdict of the check steps on the entry. */
      importCheck?: ImportCheck;
    }
  }
}
