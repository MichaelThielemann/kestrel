import { beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../packages/authz-roles/impl.ts";
import { restrictedWrites } from "../packages/authz-roles/writing.ts";
import { KEPT_FIELD_STEPS } from "../test-fixtures/keptFieldSteps.ts";
import { shippedManifest } from "./shippedManifest.ts";
import { descriptionOf, shippedSteps, type ShippedSteps } from "./shippedSteps.ts";

const FOLLOWS_A_WRITE =
  "stands behind a write of the same entry in its pipeline, which the check of authz-roles holds to the grant";
const FILLS_THE_BODY =
  "puts a stored entry into the payload for the write behind it, which the check of authz-roles holds to the grant";
const CLEANS = "cleans the payload of the write behind it, which the check of authz-roles holds to the grant";
const HONOURS_ON_ITS_OWN: Readonly<Record<string, string>> = {
  "content.dropTrash": FOLLOWS_A_WRITE,
  "site.indexPath": FOLLOWS_A_WRITE,
  "content.loadTrash": FILLS_THE_BODY,
  "content.requireRestorable":
    "takes parts of the stored entry out of the payload of the write behind it, which the check of authz-roles holds to the grant",
  "content.complete": "judges the write behind it, which the check of authz-roles holds to the grant",
  "validate.sanitize": CLEANS,
  "validate.sanitizeHtml": CLEANS,
  "workflow.guard": "judges the write behind it, which the check of authz-roles holds to the grant",
  "revisions.restore": FILLS_THE_BODY,
  "migrations.upgrade": FILLS_THE_BODY,
  "redirects.validate": "judges the redirects field of the write behind it, and names no type in its argument",
  "revisions.label":
    "names a version, and shows the state in it only to a caller that sees it, which the check of authz-roles asks for as a read",
  "transfer.appendExport": "refuses an export that would lack the fields",
  "site.indexMounts": "judges the paths a write in front of it changed, and names no type in its argument",
};

const REMOVES = "takes an entry, a translation or a version away as a whole and sets no field of one";
const OWN_RECORDS = "keeps records of its module about stored entries, and changes no entry";
const WHOLE_STOCK =
  "runs over the whole stock with what the site declares, and takes no field of an entry from the request";
const STARTS_RUNS =
  "starts, continues or notes runs of pipelines that identify the caller themselves, which the check of authz-roles holds to the grant one by one";
const NO_ENTRY = "handles jobs, plans, uploads or accounts, and no field of an entry";

const WRITES_NO_FIELD: Readonly<Record<string, readonly string[]>> = {
  [REMOVES]: [
    "content.remove",
    "content.removeTranslation",
    "content.trash",
    "content.trashTranslation",
    "content.purgeTrash",
    "persistence.deleteOne",
    "revisions.remove",
    "revisions.removeTrashed",
    "revisions.removeTranslation",
    "workflow.remove",
  ],
  [OWN_RECORDS]: [
    ...[
      "content.markTranslationCurrent",
      "content.anonymizeTrashActor",
      "revisions.record",
      "revisions.reassignAuthor",
      "revisions.prune",
      "workflow.reassignActor",
    ],
    ...[
      "site.announcePaths",
      "site.resumePaths",
      "site.planRebuild",
      "site.applyRebuild",
      "references.index",
      "references.unindex",
      "references.recheck",
      "references.scan",
      "references.rebuild",
      "links.extract",
      "links.unextract",
      "links.check",
      "links.rebuild",
    ],
    ...["redirects.recordMoves", "redirects.export", "redirects.requestRefresh", "redirects.removeAuto"],
    ...[
      "markPaths",
      "markWithheld",
      "publish",
      "unpublish",
      "publishAll",
      "exportIndexes",
      "exportLlmsFull",
      "exportSearchIndex",
      "exportData",
      "markDependents",
      "markMoved",
      "markAll",
      "checkBuild",
      "republishOutput",
      "requestIndexes",
      "resumeStale",
      "retryStale",
    ].map((step) => `delivery.${step}`),
  ],
  [WHOLE_STOCK]: ["migrations.apply", "persistence.checkpoint", "persistence.snapshot"],
  [STARTS_RUNS]: [
    ...["start", "retry", "advance", "loadEntry", "recordWrite", "recordCorrectedWrite", "recordRestore"].map(
      (step) => `bulk.${step}`,
    ),
    ...[
      "check",
      "confirm",
      "retry",
      "advance",
      "startExport",
      "loadExportChunk",
      "loadEntry",
      "recordWrite",
      "recordAccount",
      "recordCheck",
    ].map((step) => `transfer.${step}`),
  ],
  [NO_ENTRY]: [
    "bulk.cancel",
    "bulk.remove",
    "bulk.removeUser",
    "transfer.createUpload",
    "transfer.uploadPart",
    "transfer.stage",
    "transfer.sweep",
    "transfer.cancel",
    "transfer.cancelJob",
    "workflow.emitDue",
    "workflow.emitMissed",
    "workflow.loadMissed",
  ],
  "runs a plan that workflow.schedule made, which refuses one of a state its caller does not see": [
    "workflow.applyScheduled",
  ],
  "changes only what the request sends, and is followed by the write": ["redirects.correct", "references.remap"],
};

const ANSWERS_THE_ENTRY = [
  "content.create",
  "content.createWithId",
  "content.set",
  "content.update",
  "persistence.createOne",
  "persistence.updateOne",
  "workflow.apply",
];
const ANSWERS_WITHOUT_IT: Readonly<Record<string, string>> = {
  "media.replace": "answers a media item, which the check of authz-roles asks to be cut as a read",
  "media.upload": "answers media items, which the check of authz-roles asks to be cut as a read",
  "media.uploadWithId": "answers a media item, which the check of authz-roles asks to be cut as a read",
  "authn.createUser": "answers an account, which the check of authz-roles asks to be cut as a read",
  "authn.createUserWithRoles": "answers an account, which the check of authz-roles asks to be cut as a read",
  "authn.importUser": "runs for an import, whose run answers nobody",
  "authn.updateImportedUser": "runs for an import, whose run answers nobody",
  "authn.updateUser": "answers an account, which the check of authz-roles asks to be cut as a read",
  "images.importFraming": "runs for an import, whose run answers nobody",
  "images.setFraming": "answers a media item, which the check of authz-roles asks to be cut as a read",
  "media.importTexts": "runs for an import, whose run answers nobody",
  "media.update": "answers a media item, which the check of authz-roles asks to be cut as a read",
  "revisions.label": "answers the version it named",
  "revisions.saveCopy": "leaves the fields out of its answer itself",
  "workflow.schedule": "answers the plan",
  "workflow.unschedule": "answers how many plans it took back",
};

const HELD_AS_ITEMS: Readonly<Record<string, readonly string[]>> = {
  media: [
    "images.importFraming",
    "images.setFraming",
    "media.importTexts",
    "media.replace",
    "media.update",
    "media.upload",
    "media.uploadWithId",
  ],
  users: [
    "authn.createUser",
    "authn.createUserWithRoles",
    "authn.importUser",
    "authn.updateImportedUser",
    "authn.updateUser",
  ],
};

const GRANTS: Config = {
  roles: { editor: ["pages.*"] },
  roleClaim: "roles",
  anonymous: [],
  fields: { editor: { pages: ["id", "title"], media: ["id"], users: ["id"] } },
};

let shipped: ShippedSteps;
beforeAll(async () => {
  shipped = await shippedSteps();
}, 120_000);

const OWN_COLLECTIONS: Readonly<Record<string, string>> = {
  "audit/persistence": "writes audit entries",
  "authn/multi":
    "writes accounts, sessions and login records, and of an account only what the request sends and its caller sees",
  "events/queue": "writes queued events",
  "images/default": "writes variants and framings, whole as the request sends them, for a caller that sees them",
  "inbox/default": "writes messages",
  "media/default": "writes media items and folders, and of an item only what the request sends and its caller sees",
  "mfa/totp": "writes second factors",
};

const storesWithoutContent = (mod: ShippedSteps["modules"][number]): boolean =>
  !reachesContent(mod) &&
  [...(mod.requires ?? []), ...(mod.optional ?? [])].some(({ name }) => name.startsWith("persistence@"));

const reachesContent = ({ provides = [], requires = [], optional = [] }: ShippedSteps["modules"][number]): boolean =>
  provides.some(({ name }) => name === "content@1" || name.startsWith("persistence@")) ||
  [...requires, ...optional].some(({ name }) => name === "content@1");

const PREFIXES: Readonly<Record<string, string>> = {
  "authn-multi": "authn",
  "images-default": "images",
  "content-default": "content",
  "media-default": "media",
  "migrations-default": "migrations",
  "persistence-sqlite": "persistence",
  "redirects-default": "redirects",
  "references-default": "references",
  "revisions-default": "revisions",
  "site-default": "site",
  "transfer-default": "transfer",
  "validate-jsonschema": "validate",
  "workflow-default": "workflow",
};
const honouring = new Set(
  Object.entries(KEPT_FIELD_STEPS).flatMap(([dir, steps]) => steps.map((step) => `${PREFIXES[dir] ?? dir}.${step}`)),
);

describe("every step that writes an entry or makes another one write it, by what its description declares: one that declares read or none and writes all the same is not seen", () => {
  it("belongs to a module that reaches the content, and every other module with a store says here what it writes", () => {
    expect(
      shipped.modules
        .filter(storesWithoutContent)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(Object.keys(OWN_COLLECTIONS).sort());
  });

  it("honours keptFields, or says here why no field of an entry comes from its caller", () => {
    const modules = new Set(shipped.modules.filter(reachesContent).map(({ name }) => name));
    const candidates = new Set(
      shipped.steps.flatMap((step) => {
        const { effect, writes } = descriptionOf(step);
        const changes =
          (effect !== "none" && effect !== "read") || writes.some((path) => /^(body|payload)\b/.test(path));
        return modules.has(step.owner) && changes ? [step.name] : [];
      }),
    );
    const explained = Object.values(WRITES_NO_FIELD).flat();
    expect(modules.size).toBeGreaterThan(8);
    expect([...candidates].filter((name) => !honouring.has(name) && !explained.includes(name))).toEqual([]);
    expect(explained.filter((name) => !candidates.has(name) || honouring.has(name))).toEqual([]);
  });

  const ITEMS = {
    getMedia: ["authn.requireUser", "media.get", "authz.fields:media?shape=item"],
    getUser: ["authn.requireUser", "authn.getUser", "authz.fields:users?shape=item"],
  };
  const problemsOf = (...specs: string[]): string[] =>
    restrictedWrites(GRANTS, shippedManifest(shipped, { save: ["authn.requireUser", ...specs], ...ITEMS })).problems;
  const writing = () =>
    shipped.steps.flatMap((step) => {
      const { effect, writes } = descriptionOf(step);
      if (
        !honouring.has(step.name) ||
        ((effect === "none" || effect === "read") && !writes.some((path) => /^(body|payload)\b/.test(path)))
      )
        return [];
      return [{ name: step.name, spec: typeof step.describe === "function" ? `${step.name}:pages` : step.name }];
    });

  it("is held to the grant by the check of authz-roles where it names the type it writes", () => {
    const unchecked = writing().flatMap(({ name, spec }) =>
      problemsOf(spec).some((problem) => problem.includes("authz.keepFields:pages")) ? [] : [name],
    );
    expect(unchecked.sort()).toEqual(
      [...Object.keys(HONOURS_ON_ITS_OWN), ...Object.values(HELD_AS_ITEMS).flat()].sort(),
    );
  });

  it("is held to the grant of the media items or the accounts where it changes one", () => {
    for (const [kind, names] of Object.entries(HELD_AS_ITEMS)) {
      const missing = `does not run authz.keepFields:${kind} before`;
      expect(
        names.filter(
          (name) => !problemsOf("authz.require:pages.write", name).some((problem) => problem.includes(missing)),
        ),
      ).toEqual([]);
      expect(names.flatMap((name) => problemsOf(`authz.keepFields:${kind}`, name))).toEqual([]);
    }
  });

  it("is asked for the cut of its answer by the check of authz-roles where it answers the entry", () => {
    const cut = writing().flatMap(({ name, spec }) =>
      problemsOf("authz.keepFields:pages", spec).some((problem) => problem.includes("without authz.fields:pages"))
        ? [name]
        : [],
    );
    expect(cut.sort()).toEqual(ANSWERS_THE_ENTRY);
    const answering = shipped.steps
      .filter(
        (step) => descriptionOf(step).writes.includes("result") && writing().some(({ name }) => name === step.name),
      )
      .map(({ name }) => name);
    expect(answering.filter((name) => !cut.includes(name)).sort()).toEqual(Object.keys(ANSWERS_WITHOUT_IT).sort());
  });
});
