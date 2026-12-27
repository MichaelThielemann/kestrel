import { beforeAll, describe, expect, it } from "vitest";
import { fieldGrantProblems, type Config } from "../packages/authz-roles/impl.ts";
import { restrictedReads } from "../packages/authz-roles/reading.ts";
import { shippedManifest, type StartedBy } from "./shippedManifest.ts";
import { shippedSteps, type ShippedSteps } from "./shippedSteps.ts";

let shipped: ShippedSteps;
beforeAll(async () => {
  shipped = await shippedSteps();
}, 120_000);

const SIGNED = ["authn.requireUser", "authz.require:pages.read"];
const KEEP = "authz.keepFields:pages";
const CUT = "authz.fields:pages?shape=item";
const NONE = { problems: [], warnings: [] };

const config = (more: Partial<Config> = {}): Config => ({
  roles: { admin: ["*"], editor: ["pages.*"] },
  roleClaim: "roles",
  anonymous: [],
  fields: { editor: { pages: ["id", "title"] } },
  ...more,
});
const grants = (pages: Record<string, string[]>): Config => config({ fields: { editor: pages } });

function found(
  steps: string[],
  {
    trigger = "http",
    given = config(),
    others = [],
  }: { trigger?: StartedBy; given?: Config; others?: string[][] } = {},
): { problems: string[]; warnings: string[] } {
  const manifest = shippedManifest(
    shipped,
    { read: steps, ...Object.fromEntries(others.map((specs, index) => [`other${index}`, specs])) },
    trigger,
  );
  const { problems, warnings } = restrictedReads(given, manifest);
  return { problems, warnings: warnings.map(({ message, hint }) => `${message} | ${hint}`) };
}

const settled = (steps: string[]): boolean[] =>
  restrictedReads(
    config(),
    shippedManifest(shipped, { read: steps, other: [...SIGNED, "content.get:pages", CUT] }),
  ).warnings.map(({ note }) => note !== true);

describe("restrictedReads", () => {
  it("refuses a pipeline that answers the entry whole, and names what follows and the fix", () => {
    expect(found([...SIGNED, "content.get:pages"])).toEqual({
      problems: [
        'authz/roles: pipeline "read" answers the entry without authz.fields:pages?shape=item, so such a caller receives every field of it: fields.editor.pages keeps fields of "pages" from a caller – end it with authz.fields:pages?shape=item',
      ],
      warnings: [],
    });
    expect(found([...SIGNED, "content.get:pages", CUT])).toEqual(NONE);
    expect(found([...SIGNED, "content.list:pages"]).problems).toEqual([
      expect.stringContaining("end it with authz.fields:pages?shape=list"),
    ]);
  });

  it("asks for the cut also where a step behind the read hands its answer on", () => {
    expect(
      found([...SIGNED, "content.get:pages", "site.attachPaths:pages", "site.resolveLinks:pages.body"]).problems,
    ).toEqual([expect.stringContaining("without authz.fields:pages?shape=item")]);
  });

  it("refuses a step that shows an entry in a form of its own without authz.keepFields in front", () => {
    expect(found([...SIGNED, "revisions.read:pages"])).toEqual({
      problems: [
        'authz/roles: pipeline "read" does not run authz.keepFields:pages before revisions.read:pages, which shows such a caller every field of an entry: fields.editor.pages keeps fields of "pages" from a caller – run authz.keepFields:pages before revisions.read:pages',
      ],
      warnings: [],
    });
    expect(found([...SIGNED, KEEP, "revisions.read:pages"])).toEqual(NONE);
    expect(found([...SIGNED, "revisions.read:pages", KEEP]).problems).toHaveLength(1);
    expect(found([...SIGNED, "authz.keepFields:shown", "revisions.read:pages"]).problems).toEqual([
      expect.stringMatching(
        / – run authz\.keepFields:pages before revisions\.read:pages, or name what may be seen in fields\.editor\.shown$/,
      ),
    ]);
  });

  it("only warns where the step shows a field the grant may name", () => {
    expect(found([...SIGNED, "workflow.status:pages"])).toEqual({
      problems: [],
      warnings: [
        'authz/roles: pipeline "read" does not run authz.keepFields:pages before workflow.status:pages, which shows such a caller the state of an entry and the names of its empty required fields, also from a field it does not see: fields.editor.pages keeps fields of "pages" from a caller | run authz.keepFields:pages before workflow.status:pages',
      ],
    });
  });

  it("only warns of a step that shows fields of every type, which no other step cuts", () => {
    const others = [[...SIGNED, "content.get:pages", CUT]];
    expect(found([...SIGNED, "links.report"], { others })).toEqual({
      problems: [],
      warnings: [
        'authz/roles: pipeline "read" runs links.report, which names the fields of entries of every type and the addresses in them, also those fields.editor.pages keeps from a caller | give the permission of the pipeline only to roles without a field grant for a content type',
      ],
    });
    expect(found(["authn.requireUser", "authz.require:reports.read", "links.report"], { others })).toEqual(NONE);
    expect(found([...SIGNED, "site.applyRebuild"], { others }).warnings).toEqual([
      expect.stringContaining("site.applyRebuild, which names the addresses entries of every type would have"),
    ]);
  });

  it("only notes what no other step cuts, and warns of what one does and of what can show a withheld value", () => {
    for (const uncut of ["references.report", "delivery.readStatus:pages", "references.guard:pages"])
      expect(settled([...SIGNED, uncut]), uncut).toEqual([false]);
    for (const shown of ["workflow.status:pages", "links.report", "insights.readStats", "events.listDead"])
      expect(settled([...SIGNED, shown]), shown).toEqual([true]);
  });

  it.each(["delivery.readStatus", "delivery.readTypeStatus"])(
    "only warns of %s, whose addresses no other step cuts, for the type it names",
    (step) => {
      const others = [
        [...SIGNED, "content.get:pages", CUT],
        [...SIGNED, "content.get:notes", "authz.fields:notes?shape=item"],
      ];
      expect(found([...SIGNED, KEEP, `${step}:pages`, CUT], { others }).warnings).toEqual([
        expect.stringMatching(
          new RegExp(
            `runs ${step.replace(".", "\\.")}:pages, which names the address.*, also those fields\\.editor\\.pages keeps from a caller`,
          ),
        ),
      ]);
      expect(found([...SIGNED, `${step}:notes`], { others })).toEqual(NONE);
    },
  );

  it("only warns of a delete that references.guard refuses with the fields that refer to the entry", () => {
    const guarded = [...SIGNED, "references.guard:pages", "content.remove:pages"];
    expect(found(guarded, { others: [[...SIGNED, "content.get:pages", CUT]] })).toEqual({
      problems: [],
      warnings: [
        expect.stringContaining(
          "runs references.guard:pages, which names in its refusal the fields of entries of every type that refer to the item, also those fields.editor.pages keeps from a caller",
        ),
      ],
    });
    expect(found(guarded, { given: grants({}) })).toEqual(NONE);
  });

  it("holds media items and accounts to the grant they are cut with", () => {
    const given = grants({ media: ["id"], users: ["id"] });
    expect(found([...SIGNED, "media.update"], { given }).problems).toEqual([]);
    const others = [
      [...SIGNED, "media.get", "authz.fields:media?shape=item"],
      [...SIGNED, "authn.getUser", "authz.fields:users?shape=item"],
    ];
    expect(found([...SIGNED, "media.update"], { given, others }).problems).toEqual([
      expect.stringContaining("answers the item without authz.fields:media?shape=item"),
    ]);
    expect(found([...SIGNED, "authn.listUsers"], { given, others }).problems).toEqual([
      expect.stringContaining("answers the item without authz.fields:users?shape=array"),
    ]);
  });

  it("leaves a pipeline that writes the type to the check of the writes, and asks nothing where nobody is answered, identified or kept from a field", () => {
    expect(found([...SIGNED, "content.update:pages", "content.get:pages"])).toEqual(NONE);
    for (const trigger of ["events", "crons"] as const)
      expect(found([...SIGNED, "content.get:pages"], { trigger })).toEqual(NONE);
    expect(found(["content.get:pages"])).toEqual(NONE);
    expect(found([...SIGNED, "content.get:pages"], { given: grants({}) })).toEqual(NONE);
    expect(found(["authn.requireUser", "authz.require:settings.read", "content.get:pages"])).toEqual(NONE);
  });

  it("only warns where several such roles together hold the permissions", () => {
    const given = config({
      roles: { reader: ["pages.read"], checker: ["reports.read"] },
      fields: { reader: { pages: ["id"] }, checker: { pages: ["id"] } },
    });
    expect(found([...SIGNED, "authz.require:reports.read", "content.get:pages"], { given })).toEqual({
      problems: [],
      warnings: [
        expect.stringContaining(
          "from a caller that holds these roles together | end it with authz.fields:pages?shape=item",
        ),
      ],
    });
  });
});

describe("an upload that ends the run itself, since the file was there already", () => {
  const problems = (...specs: string[]) =>
    fieldGrantProblems(
      grants({ media: ["id", "filename"] }),
      shippedManifest(shipped, { upload: [...SIGNED, ...specs, "authz.fields:media?shape=item"] }),
    );

  it.each(["media.upload", "media.uploadWithId", "media.replace"])(
    "may answer a caller that sees the item in part once authz.keepFields stands in front of %s",
    (step) => {
      expect(problems(step)[0]).toMatch(
        new RegExp(
          `can end at ${step} before authz\\.fields:media, and that answer .* – run authz\\.keepFields:media before ${step}, which then leaves it out itself$`,
        ),
      );
      expect(problems("authz.keepFields:media", step)).toEqual([]);
    },
  );
});
