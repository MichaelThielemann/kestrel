/**
 * Per package directory the steps that honour `keptFields` of the context. `describe.scan.test.ts` holds the list to
 * the sources: a step that reads the key and is missing here fails it, and so does one that stands here and does not.
 */
export const KEPT_FIELD_STEPS: Readonly<Record<string, readonly string[]>> = {
  "content-default": ["complete", "create", "createWithId", "dropTrash", "loadTrash", "planComplete", "planImport", "requireRestorable", "set", "update", "validate"],
  "migrations-default": ["upgrade"],
  "persistence-sqlite": ["createOne", "updateOne"],
  "redirects-default": ["validate"],
  "references-default": ["check"],
  "revisions-default": ["applyCopy", "dropCopy", "keepLive", "reportCopy", "reportRestore", "restore", "saveCopy"],
  "site-default": ["indexMounts", "indexPath", "planImport"],
  "validate-jsonschema": ["check", "sanitize", "sanitizeHtml"],
  "workflow-default": ["apply", "guard", "schedule", "unschedule"],
};
