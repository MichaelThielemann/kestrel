/**
 * Per package directory the steps that honour `keptFields` of the context. `describe.scan.test.ts` holds the list to
 * the sources: a step that reads the key and is missing here fails it, and so does one that stands here and does not.
 */
export const KEPT_FIELD_STEPS: Readonly<Record<string, readonly string[]>> = {
  "authn-multi": ["createUser", "createUserWithRoles", "importUser", "planImport", "updateImportedUser", "updateUser"],
  "content-default": ["complete", "create", "createWithId", "dropTrash", "listTrash", "loadTrash", "planComplete", "planImport", "requireRestorable", "set", "update", "validate"],
  "images-default": ["importFraming", "setFraming"],
  "media-default": ["importTexts", "planImport", "replace", "update", "upload", "uploadWithId"],
  "migrations-default": ["upgrade"],
  "persistence-sqlite": ["createOne", "updateOne"],
  "redirects-default": ["validate"],
  "references-default": ["check"],
  "revisions-default": ["applyCopy", "dropCopy", "keepLive", "label", "list", "read", "readCopy", "reportCopy", "reportRestore", "restore", "saveCopy"],
  "site-default": ["indexMounts", "indexPath", "planImport", "previewPath", "readTree"],
  "transfer-default": ["appendExport"],
  "validate-jsonschema": ["check", "sanitize", "sanitizeHtml"],
  "workflow-default": ["apply", "guard", "history", "schedule", "status", "unschedule"],
};
