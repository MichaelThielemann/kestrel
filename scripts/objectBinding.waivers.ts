export interface TestDisposition {
  kind: "test";
  file: string;
  title: string;
}

export interface WaiverDisposition {
  kind: "waiver";
  reason: string;
  /** A step name (e.g. "authn.requireUser") an example pipeline using this candidate must run first. */
  upstream?: string;
}

export type ObjectBindingDisposition = TestDisposition | WaiverDisposition;

function key(module: string, step: string): string {
  return `${module}#${step}`;
}

export const OBJECT_BINDING_REGISTRY: Record<string, ObjectBindingDisposition> = {
  [key("audit/persistence", "anonymize")]: {
    kind: "waiver",
    reason: "params.id names the only user this step acts on; there is no second object to bind to.",
  },
  [key("authn/multi", "updateUser")]: {
    kind: "waiver",
    reason: "params.id names the only user this step acts on; there is no second object to bind to.",
  },
  [key("authn/multi", "updateImportedUser")]: {
    kind: "test",
    file: "authn-multi/import.test.ts",
    title:
      "authn.updateImportedUser refuses the state of another account for the one params.id names, and changes neither",
  },
  [key("mfa/totp", "forget")]: {
    kind: "waiver",
    reason:
      "params.id or the event payload's id names the only user this step acts on; there is no second object to bind to.",
  },
  [key("authn/multi", "setPassword")]: {
    kind: "waiver",
    reason: "params.id names the only user this step acts on; there is no second object to bind to.",
  },
  [key("authn/multi", "importUser")]: {
    kind: "waiver",
    reason:
      "params.id is the id the new user is created under, not an existing object; a taken id is refused with CONFLICT.",
  },
  [key("authn/multi", "planImport")]: {
    kind: "waiver",
    reason: "params.id names the only user compared with, and the step writes nothing but importCheck.",
  },
  [key("content/default", "createWithId")]: {
    kind: "waiver",
    reason:
      "params.id is the id the new document is created under, not an existing object; a taken id is refused with CONFLICT. With origin=trash the entry of params.entry, checked against the type of the step's argument, names the document.",
  },
  [key("content/default", "planImport")]: {
    kind: "waiver",
    reason: "params.id names the only document compared with, and the step writes nothing but importCheck.",
  },
  [key("media/default", "uploadWithId")]: {
    kind: "waiver",
    reason:
      "params.id is the id the new item is stored under, not an existing object; an id holding another file is refused with CONFLICT.",
  },
  [key("media/default", "planImport")]: {
    kind: "waiver",
    reason: "params.id names the only item compared with, and the step writes nothing but importCheck.",
  },
  [key("references/default", "guard")]: {
    kind: "waiver",
    reason:
      "beside params.id it reads who asks, to leave the referrers the caller may not read out of the refusal, and a number from the query; neither names another object.",
  },
  [key("site/default", "planImport")]: {
    kind: "waiver",
    reason:
      "params.id only keeps the entry's own path from counting as taken; the step reads the path table and writes nothing but importCheck.",
  },
  [key("authn/multi", "deleteUser")]: {
    kind: "test",
    file: "authn-multi/module.test.ts",
    title: "deleteUser keeps the user when the reassign target is unknown, inactive, themselves or not an id",
  },

  [key("content/default", "get")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("content/default", "update")]: {
    kind: "waiver",
    reason:
      "the input schema is the document's own fields; a reference to another document is validated by references-default, not by content itself.",
  },
  [key("content/default", "complete")]: {
    kind: "waiver",
    reason:
      "params.id names the only document judged, and the step writes nothing but the payload and the gaps of its own run.",
  },
  [key("content/default", "planComplete")]: {
    kind: "waiver",
    reason:
      "importCheck, which content.planImport found, names the only document compared with, and the step writes nothing but the gaps of its own run.",
  },
  [key("content/default", "expect")]: {
    kind: "waiver",
    reason: "params.id names the only document compared with, and the step writes nothing.",
  },
  [key("content/default", "translationRefusals")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("content/default", "removeTranslation")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("content/default", "markTranslationCurrent")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("content/default", "requireRestorable")]: {
    kind: "test",
    file: "content-default/trash.test.ts",
    title: "requireRestorable and dropTrash answer 404 for the entry of another type, and leave it in the trash",
  },
  [key("content/default", "dropTrash")]: {
    kind: "test",
    file: "content-default/trash.test.ts",
    title: "requireRestorable and dropTrash answer 404 for the entry of another type, and leave it in the trash",
  },
  [key("content/default", "anonymizeTrashActor")]: {
    kind: "waiver",
    reason:
      "params.id or the event payload's id names the only user this step acts on; there is no second object to bind to.",
  },
  [key("content/default", "trashTranslation")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the locale, not an object id.",
  },

  [key("delivery/static", "unpublish")]: {
    kind: "waiver",
    reason:
      "payload.id is only a fallback used when params.id is absent, in an event-triggered run with no HTTP caller; params.id remains the resource itself, not a second object to bind to.",
  },
  [key("delivery/static", "readData")]: {
    kind: "test",
    file: "delivery-static/data.test.ts",
    title:
      "readData: answers a part only from the collection it names, never from another one or one that is not listed",
  },

  [key("images/default", "serve")]: {
    kind: "test",
    file: "images-default/module.test.ts",
    title: "serve: does not return another media item's variant for the same size name",
  },
  [key("images/default", "setFraming")]: {
    kind: "waiver",
    reason:
      "the input schema is the framing of the item params.id names: rectangles and ratio keys, no id of another object.",
  },
  [key("images/default", "importFraming")]: {
    kind: "waiver",
    reason:
      "the input schema is the framing of the item params.id names: rectangles and ratio keys, no id of another object.",
  },
  [key("media/default", "replace")]: {
    kind: "test",
    file: "media-default/replace.test.ts",
    title: "replace: leaves another item's bytes and row untouched",
  },
  [key("media/default", "serve")]: {
    kind: "test",
    file: "media-default/module.test.ts",
    title: "serve: does not return another media item's file for a different name",
  },

  [key("media/default", "update")]: {
    kind: "waiver",
    reason:
      "beside params.id the query holds the locale and the version of the same item, and the input its name, folder, provenance and texts: no id of another object.",
  },
  [key("media/default", "importTexts")]: {
    kind: "waiver",
    reason:
      "the input schema is a locale with the texts of the item params.id names and their origins: no id of another object.",
  },
  [key("media/default", "get")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("media/default", "renameFolder")]: {
    kind: "waiver",
    reason: "params.path names the folder itself; it is the resource being addressed, not a foreign object's id.",
  },
  [key("media/default", "listFolderItems")]: {
    kind: "waiver",
    reason: "params.path names the folder itself; it is the resource being addressed, not a foreign object's id.",
  },

  [key("site/default", "indexPath")]: {
    kind: "waiver",
    reason:
      "the only request-controlled value beside params.id is the written locale, which picks the locale whose slug rule the save must meet, not an object id.",
  },

  [key("persistence/sqlite", "updateOne")]: {
    kind: "waiver",
    reason:
      "a generic per-collection primitive of the persistence contract, not reachable from an HTTP route on its own; the collection/id pairing is enforced by the module that calls it.",
  },

  [key("revisions/default", "list")]: {
    kind: "waiver",
    reason: "the only request-controlled values beside params.id are the query limit/offset, not object ids.",
  },
  [key("revisions/default", "read")]: {
    kind: "test",
    file: "revisions-default/module.test.ts",
    title: "read, restore and label ignore a revision id that belongs to another document or collection",
  },
  [key("revisions/default", "restore")]: {
    kind: "test",
    file: "revisions-default/module.test.ts",
    title: "read, restore and label ignore a revision id that belongs to another document or collection",
  },
  [key("revisions/default", "label")]: {
    kind: "test",
    file: "revisions-default/module.test.ts",
    title: "read, restore and label ignore a revision id that belongs to another document or collection",
  },
  [key("revisions/default", "saveCopy")]: {
    kind: "waiver",
    reason:
      "a working copy is addressed by collection, params.id and locale only; the payload is the copy's content and names no second object, and a copy of another document is a different key, not a bound id.",
  },
  [key("revisions/default", "readCopy")]: {
    kind: "waiver",
    reason: "a working copy is addressed by collection, params.id and locale only; the query locale is no object id.",
  },
  [key("revisions/default", "applyCopy")]: {
    kind: "waiver",
    reason:
      "a working copy is addressed by collection, params.id and locale only; expectedUpdatedAt is a version, not an object id.",
  },
  [key("revisions/default", "dropCopy")]: {
    kind: "waiver",
    reason:
      "a working copy is addressed by collection, params.id and locale only; expectedUpdatedAt is a version, not an object id.",
  },
  [key("revisions/default", "keepLive")]: {
    kind: "waiver",
    reason:
      "the stored locale is addressed by collection, params.id and locale only; the payload is only inspected for which fields it sets.",
  },
  [key("revisions/default", "removeTranslation")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("revisions/default", "reassignAuthor")]: {
    kind: "waiver",
    reason:
      "reads verifiedUser, the canonical { id, name } authn.verifyUser writes after checking the target exists and is active; the dataflow check at boot requires a preceding writer, so every example pipeline runs authn.verifyUser first.",
    upstream: "authn.verifyUser",
  },

  [key("bulk/default", "job")]: {
    kind: "test",
    file: "bulk-default/account.test.ts",
    title: "does not exist for anyone else, an administrator included, and stays as it was",
  },
  [key("transfer/default", "uploadPart")]: {
    kind: "test",
    file: "transfer-default/impl.test.ts",
    title: "keeps an upload to the user who opened it",
  },
  [key("transfer/default", "check")]: {
    kind: "test",
    file: "transfer-default/import.test.ts",
    title: "keeps checking and confirming a job to the user who created it, and lets another user cancel it",
  },
  [key("transfer/default", "confirm")]: {
    kind: "test",
    file: "transfer-default/import.test.ts",
    title: "keeps checking and confirming a job to the user who created it, and lets another user cancel it",
  },
  [key("transfer/default", "report")]: {
    kind: "test",
    file: "transfer-default/module.test.ts",
    title:
      "answer the report of an export only to the user who started it, and of an import to anyone the route admits",
  },
  [key("transfer/default", "readReport")]: {
    kind: "test",
    file: "transfer-default/module.test.ts",
    title:
      "answer the report of an export only to the user who started it, and of an import to anyone the route admits",
  },
  [key("transfer/default", "exportPart")]: {
    kind: "test",
    file: "transfer-default/export.test.ts",
    title: "lets only the user who started an export download it, and removes a cancelled one at the next sweep",
  },

  [key("workflow/default", "guard")]: {
    kind: "waiver",
    reason:
      "params.id names the document the content write that follows addresses; the payload is that document's own fields and the query only its locale.",
  },
  [key("workflow/default", "apply")]: {
    kind: "waiver",
    reason:
      "beside params.id the request carries only the locale, expectedUpdatedAt and a comment; the transition comes from the step argument, not from the request.",
  },
  [key("workflow/default", "status")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("workflow/default", "history")]: {
    kind: "waiver",
    reason:
      "the only request-controlled values beside params.id are the query locale, limit and offset, not object ids.",
  },
  [key("workflow/default", "schedule")]: {
    kind: "waiver",
    reason:
      "beside params.id the request carries only the locale and a time; the transition comes from the step argument.",
  },
  [key("workflow/default", "unschedule")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("workflow/default", "remove")]: {
    kind: "waiver",
    reason: "the only request-controlled value beside params.id is the query locale, not an object id.",
  },
  [key("workflow/default", "reassignActor")]: {
    kind: "waiver",
    reason:
      "reads verifiedUser, the canonical { id, name } authn.verifyUser writes after checking the target exists and is active; the dataflow check at boot requires a preceding writer, so every example pipeline runs authn.verifyUser first.",
    upstream: "authn.verifyUser",
  },
};
