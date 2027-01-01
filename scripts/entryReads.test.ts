import { beforeAll, describe, expect, it } from "vitest";
import type { Config, GateWarning } from "../packages/authz-roles/impl.ts";
import { restrictedReads } from "../packages/authz-roles/reading.ts";
import { KEPT_FIELD_STEPS } from "../test-fixtures/keptFieldSteps.ts";
import { shippedManifest } from "./shippedManifest.ts";
import { descriptionOf, shippedSteps, type ShippedSteps } from "./shippedSteps.ts";

const of = (module: string, steps: string): string[] => steps.split(" ").map((step) => `${module}.${step}`);

const CUT_AT_THE_END = [
  ...of("content", "get list"),
  ...of("persistence", "findOne findMany"),
  ...of("media", "get list listTrash update upload uploadWithId replace"),
  ...of("authn", "getUser listUsers createUser createUserWithRoles updateUser"),
  "images.setFraming",
  "revisions.listCopies",
  "site.resolve",
];
const CUT_AT_THE_END_WHERE_THE_GRANT_ASKS = of("images", "generate refresh");
const CUT_IN_THE_STEP = [...of("revisions", "read readCopy"), "content.listTrash"];
const CUT_IN_THE_STEP_WHERE_THE_GRANT_ASKS = [
  ...of("revisions", "list label"),
  ...of("site", "readTree previewPath"),
  ...of("workflow", "status history"),
];
const SHOWS_EVERY_TYPE = [
  ...of("references", "referrers referrersMany report"),
  "links.report",
  "insights.readStats",
  "events.listDead",
  "site.applyRebuild",
  "delivery.servedPaths",
];
const SHOWS_ONE_TYPE = of("delivery", "readStatus readTypeStatus");
const HELD_AS_A_WRITE = [
  ...of("content", "create createWithId set update removeTranslation dropTrash"),
  ...of("persistence", "createOne updateOne"),
  ...of("revisions", "saveCopy reportRestore reportCopy"),
  ...of("workflow", "apply schedule unschedule"),
];

const SHOWS_NO_FIELD: Readonly<Record<string, readonly string[]>> = {
  "answers what it did, with ids, counts and times": [
    ...of("content", "remove purgeTrash anonymizeTrashActor"),
    ...of("persistence", "deleteOne snapshot"),
    ...of(
      "media",
      "remove removeTrashed trash trashFolder purge reconcile reconcileDelete stripStored export removeFolder",
    ),
    ...of("images", "register plan sync resume retryFailed prune"),
    ...of("revisions", "reassignAuthor prune"),
    "site.resumePaths",
    ...of("references", "scan rebuild"),
    ...of("links", "check rebuild"),
    ...of("delivery", "publishAll checkBuild resumeStale"),
    ...of("workflow", "emitDue reassignActor"),
    ...of("events", "retryDead abandon purgeDone"),
    ...of("migrations", "list apply"),
    ...of("audit", "anonymize prune"),
    "ratelimit.sweep",
  ],
  "answers ids and why some are left out": [
    ...of("content", "selectTrash selectAllTrash selectExpiredTrash"),
    ...of("media", "selectTrash selectAllTrash selectExpiredTrash listFolderItems"),
    "references.reportScope",
    "links.reportScope",
  ],
  "answers when a locale changed and what it is based on": of(
    "content",
    "translationState translationStates markTranslationCurrent",
  ),
  "answers the model or the wiring of the site, the same for every entry": [
    "content.describeModel",
    "images.listSizes",
    "images.readStatus",
    "insights.readManifest",
    "insights.readLoad",
  ],
  "answers folder names and the new name of a file, which stand in its public address": of(
    "media",
    "listFolders createFolder renameFolder restore",
  ),
  "answers a file, which authz.fields cuts by its headers": ["media.download", "media.serve", "images.serve"],
  "answers what the public site serves, or how many of its files are behind": [
    ...of("delivery", "readStaleStatus readIndexFile readSearchIndex readData"),
    ...of("redirects", "match coveredPaths render listAuto"),
  ],
  "adds to the answer in front of it what the cut behind it covers, or ends the run without one": [
    ...[
      "authz.fields",
      "authz.describePipelineAccess",
      "authz.listRoles",
      "replication.checkRestored",
      "backup.checkRestored",
      "mfa.check",
    ],
    ...[
      "events.relay",
      "media.syncPublic",
      "images.reframe",
      "images.attach",
      "images.syncPublic",
      "images.export",
      "content.translationRefusals",
      "content.dropUndeclared",
      "revisions.markCopies",
      "references.dropReferenced",
      "references.nameMissing",
    ],
    ...of("site", "resolveLinks refusals translationRefusals planRebuild omitHiddenBlocks attachPaths route"),
    ...of(
      "delivery",
      "markPaths publish exportIndexes exportLlmsFull exportSearchIndex exportData markDependents markMoved markAll retryStale",
    ),
    ...of("redirects", "recordMoves lookup export skipCurrent"),
    ...of("workflow", "translationRefusals applyScheduled emitMissed loadMissed"),
  ],
  "runs for an import, an export or an event, whose run answers nobody": [
    "delivery.republishOutput",
    "media.importTexts",
    "images.importFraming",
    "authn.importUser",
    ...of("authn", "updateImportedUser activateImportedUser deactivateImportedUser"),
    "bulk.loadEntry",
    "transfer.loadExportChunk",
    "transfer.loadEntry",
  ],
  "answers a job, a file or a report to the account that started it": [
    ...of("bulk", "start list job cancel retry remove advance removeUser"),
    ...of(
      "transfer",
      "createUpload uploadPart stage job running sweep check confirm cancel retry report readJob cancelJob readReport readRunning advance startExport describeExport exportPart",
    ),
  ],
  "answers the caller's own account, sessions or factors, or that one of another account changed": [
    ...of(
      "authn",
      "login loadIdentity logout loadSession checkRecipient deleteUser setPassword changePassword deactivateUser activateUser cleanupSessions endSessions listSessions endSession endOtherSessions confirmPassword",
    ),
    ...of("mfa", "startSetup reset listEnrolled listFactorStates"),
  ],
  "answers who is at work, which events happened and what the site sent itself as a message, without a value of an entry":
    [
      ...of("presence", "touch peek leave"),
      "audit.list",
      ...of("inbox", "deliver list unread markRead remove removeUser prune"),
    ],
  "answers the state of the server": [
    ...of("replication", "sync snapshot listPoints readStatus prepareRestore"),
    ...of("backup", "run restore listVersions"),
    ...of("events", "readDeliveryStatus readQueueStatus listRunning"),
  ],
};

const KINDS = ["media", "users"];
const GRANTS: Config = {
  roles: { editor: ["pages.*"] },
  roleClaim: "roles",
  anonymous: [],
  fields: { editor: Object.fromEntries(["pages", ...KINDS].map((resource) => [resource, ["id"]])) },
};
const SIGNED = ["authn.requireUser", "authz.require:pages.read"];
const CUT = {
  getPage: [...SIGNED, "content.get:pages", "authz.fields:pages?shape=item"],
  getMedia: [...SIGNED, "media.get", "authz.fields:media?shape=item"],
  getUser: [...SIGNED, "authn.getUser", "authz.fields:users?shape=item"],
};

let shipped: ShippedSteps;
beforeAll(async () => {
  shipped = await shippedSteps();
}, 120_000);

const answering = () =>
  shipped.steps.filter((step) => descriptionOf(step).writes.some((path) => /^result\b/.test(path)));
const found = (...specs: string[]): { problems: string[]; warnings: GateWarning[] } =>
  restrictedReads(GRANTS, shippedManifest(shipped, { read: [...SIGNED, ...specs], ...CUT }));

function heldBy(name: string, spec: string): string {
  const { problems, warnings } = found(spec);
  const [says = ""] = [...problems, ...warnings.map(({ message }) => message)];
  if (says.includes("without authz.fields:")) return `${problems.length} cut at the end`;
  if (says.includes("does not run authz.keepFields:pages")) return `${problems.length} cut in the step`;
  return says.includes(`runs ${spec}, which`) ? "uncut" : says;
}

describe("every step that gives an answer, taken from the step descriptions", () => {
  it("is held to the grant by the check of authz-roles, or says here why it shows no field of an entry", () => {
    const names = [...new Set(answering().map(({ name }) => name))].sort();
    const listed = [
      CUT_AT_THE_END,
      CUT_AT_THE_END_WHERE_THE_GRANT_ASKS,
      CUT_IN_THE_STEP,
      CUT_IN_THE_STEP_WHERE_THE_GRANT_ASKS,
      SHOWS_EVERY_TYPE,
      SHOWS_ONE_TYPE,
      HELD_AS_A_WRITE,
      ...Object.values(SHOWS_NO_FIELD),
    ].flat();
    expect(names.length).toBeGreaterThan(200);
    expect(names.filter((name) => !listed.includes(name))).toEqual([]);
    expect(listed.filter((name, index) => !names.includes(name) || listed.indexOf(name) !== index)).toEqual([]);
  });

  it("is found by the check as the list says, with the description its module ships", () => {
    const outcome = new Map(
      answering().map((step) => [
        step.name,
        heldBy(step.name, typeof step.describe === "function" ? `${step.name}:pages` : step.name),
      ]),
    );
    const having = (held: string): string[] => [...outcome].flatMap(([name, is]) => (is === held ? [name] : [])).sort();
    expect(having("1 cut at the end")).toEqual([...CUT_AT_THE_END].sort());
    expect(having("0 cut at the end")).toEqual([...CUT_AT_THE_END_WHERE_THE_GRANT_ASKS].sort());
    expect(having("1 cut in the step")).toEqual([...CUT_IN_THE_STEP].sort());
    expect(having("0 cut in the step")).toEqual([...CUT_IN_THE_STEP_WHERE_THE_GRANT_ASKS].sort());
    expect(having("uncut")).toEqual([...SHOWS_EVERY_TYPE, ...SHOWS_ONE_TYPE].sort());
    expect(having("")).toEqual([...HELD_AS_A_WRITE, ...Object.values(SHOWS_NO_FIELD).flat()].sort());
  });

  it("leaves out what the caller may not see itself where the check asks for authz.keepFields in front of it", () => {
    const honouring = Object.values(KEPT_FIELD_STEPS).flat();
    expect(
      [...CUT_IN_THE_STEP, ...CUT_IN_THE_STEP_WHERE_THE_GRANT_ASKS].filter(
        (name) => !honouring.includes(name.split(".")[1] ?? ""),
      ),
    ).toEqual([]);
  });

  it("asks nothing of any of them once the step stands there", () => {
    const spec = (name: string): string =>
      typeof shipped.steps.find((step) => step.name === name)?.describe === "function" ? `${name}:pages` : name;
    const kind = (name: string): string =>
      name.startsWith("authn.") ? "users" : /^(?:media|images)\./.test(name) ? "media" : "pages";
    for (const name of [...CUT_AT_THE_END, ...CUT_AT_THE_END_WHERE_THE_GRANT_ASKS])
      expect(found(spec(name), `authz.fields:${kind(name)}?shape=item`), name).toEqual({ problems: [], warnings: [] });
    for (const name of [...CUT_IN_THE_STEP, ...CUT_IN_THE_STEP_WHERE_THE_GRANT_ASKS])
      expect(found("authz.keepFields:pages", spec(name)), name).toEqual({ problems: [], warnings: [] });
  });
});
