import { beforeAll, describe, expect, it } from "vitest";
import type { Config } from "../packages/authz-roles/impl.ts";
import { restrictedWrites } from "../packages/authz-roles/writing.ts";
import { shippedManifest, type StartedBy } from "./shippedManifest.ts";
import { shippedSteps, type ShippedSteps } from "./shippedSteps.ts";

let shipped: ShippedSteps;
beforeAll(async () => {
  shipped = await shippedSteps();
}, 120_000);

const KEEP = "authz.keepFields:pages";
const CUT = "authz.fields:pages?shape=item";
const SIGNED = ["authn.requireUser", "authz.require:pages.write"];

const config = (more: Partial<Config> = {}): Config => ({
  roles: { admin: ["*"], editor: ["pages.*"], reader: ["pages.read"] },
  roleClaim: "roles",
  anonymous: [],
  fields: { editor: { pages: ["id", "title", "restore"] } },
  ...more,
});

function found(
  steps: string[],
  {
    trigger = "http",
    grants = config(),
    others = [],
  }: { trigger?: StartedBy; grants?: Config; others?: string[][] } = {},
): { problems: string[]; warnings: string[] } {
  const manifest = shippedManifest(
    shipped,
    { save: steps, ...Object.fromEntries(others.map((specs, index) => [`other${index}`, specs])) },
    trigger,
  );
  const { problems, warnings } = restrictedWrites(grants, manifest);
  return { problems, warnings: warnings.map(({ message, hint }) => `${message} | ${hint}`) };
}

const NONE = { problems: [], warnings: [] };

describe("restrictedWrites", () => {
  it("refuses a write a role with a field grant is sure to reach without one of the two steps, and names what follows and the fix", () => {
    expect(found([...SIGNED, "content.update:pages", CUT])).toEqual({
      problems: [
        'authz/roles: pipeline "save" does not run authz.keepFields:pages before content.update:pages, so such a caller can change a field it does not see, or a refusal can name one: fields.editor.pages keeps fields of "pages" from a caller – run authz.keepFields:pages before content.update:pages',
      ],
      warnings: [],
    });
    expect(found([...SIGNED, KEEP, "content.update:pages"])).toEqual({
      problems: [
        'authz/roles: pipeline "save" answers the entry without authz.fields:pages?shape=item, so such a caller receives every field of it: fields.editor.pages keeps fields of "pages" from a caller – end it with authz.fields:pages?shape=item',
      ],
      warnings: [],
    });
    expect(found([...SIGNED, "content.create:pages"]).problems).toHaveLength(2);
    expect(found([...SIGNED, KEEP, "content.update:pages", CUT])).toEqual(NONE);
  });

  it.each([
    "references.check:pages",
    "validate.check:pages.body",
    "workflow.guard:pages",
    "content.loadTrash:pages?kind=document",
  ])("refuses the step behind %s, which would name a field in its refusal", (first) => {
    expect(found([...SIGNED, first, KEEP, "content.update:pages", CUT]).problems).toEqual([
      expect.stringContaining(`does not run ${KEEP} before ${first}`),
    ]);
    expect(found([...SIGNED, KEEP, first, "content.update:pages", CUT])).toEqual(NONE);
  });

  it.each([
    ["media.update", "media"],
    ["media.upload", "media"],
    ["media.replace", "media"],
    ["images.setFraming", "media"],
    ["authn.updateUser", "users"],
    ["authn.createUser", "users"],
  ])("refuses %s where a role with a grant for the item reaches it without authz.keepFields in front", (step, kind) => {
    const read = kind === "media" ? "media.get" : "authn.getUser";
    const given = {
      grants: config({ fields: { editor: { [kind]: ["id"] } } }),
      others: [[...SIGNED, read, `authz.fields:${kind}?shape=item`]],
    };
    expect(found([...SIGNED, step], given)).toEqual({
      problems: [
        `authz/roles: pipeline "save" does not run authz.keepFields:${kind} before ${step}, so such a caller can change a field it does not see: fields.editor.${kind} keeps fields of "${kind}" from a caller – run authz.keepFields:${kind} before ${step}`,
      ],
      warnings: [],
    });
    expect(found([...SIGNED, `authz.keepFields:${kind}`, step], given)).toEqual(NONE);
    expect(found([...SIGNED, step])).toEqual(NONE);
  });

  it("lets a step that only rewrites ids stand in front, as an import runs it", () => {
    expect(
      found([
        "authn.requireUser",
        "references.remap:pages",
        "authz.require:pages.write",
        KEEP,
        "content.update:pages",
        CUT,
      ]),
    ).toEqual(NONE);
  });

  it.each([
    ["workflow.apply:pages?transition=publish", 2],
    ["revisions.saveCopy:pages", 1],
    ["workflow.schedule:pages?transition=publish", 1],
    ["workflow.unschedule:pages?transition=publish", 1],
    ["persistence.createOne:pages", 2],
    ["persistence.updateOne:pages", 2],
    ["content.removeTranslation:pages", 2],
  ])("covers %s", (write, count) => {
    expect(found([...SIGNED, write]).problems).toHaveLength(count);
    expect(found([...SIGNED, KEEP, write, CUT])).toEqual(NONE);
  });

  it.each([
    "content.get:pages",
    "content.list:pages",
    "site.resolve:pages?home=home",
    "persistence.findOne:pages",
    "revisions.listCopies:pages",
  ])("asks for the cut where %s answers the entry behind the write", (read) => {
    expect(found([...SIGNED, KEEP, "content.update:pages", read]).problems).toEqual([
      expect.stringMatching(/without authz\.fields:pages\?shape=(?:item|list)/),
    ]);
    expect(found([...SIGNED, KEEP, "content.update:pages", read, CUT])).toEqual(NONE);
  });

  it.each([
    "site.attachPaths:pages",
    "site.omitHiddenBlocks:pages?field=body",
    "site.resolveLinks:pages.body",
    "images.attach",
    "revisions.record:pages",
    "events.emit:page.updated",
  ])("asks for the cut where %s stands behind the write and hands its answer on", (behind) => {
    expect(found([...SIGNED, KEEP, "content.update:pages", behind]).problems).toEqual([
      expect.stringContaining("without authz.fields:pages?shape=item"),
    ]);
    expect(found([...SIGNED, KEEP, "content.update:pages", behind, CUT])).toEqual(NONE);
  });

  it("refuses a step that names a resource the role has no grant for, which keeps nothing from it", () => {
    const steps = [...SIGNED, "authz.keepFields:shown", "content.update:pages", "authz.fields:shown?shape=item"];
    expect(found(steps).problems).toEqual([
      expect.stringMatching(
        /does not run authz\.keepFields:pages .* or name what may be seen in fields\.editor\.shown$/,
      ),
      expect.stringMatching(
        /without authz\.fields:pages\?shape=item.* or name what may be seen in fields\.editor\.shown$/,
      ),
    ]);
    expect(found(steps, { grants: config({ fields: { editor: { pages: ["id"], shown: ["id"] } } }) })).toEqual(NONE);
  });

  it("asks nothing of a deletion, of a read, or of an answer another step replaced", () => {
    expect(found([...SIGNED, "content.remove:pages"])).toEqual(NONE);
    expect(found([...SIGNED, "content.get:pages"])).toEqual(NONE);
    expect(found([...SIGNED, KEEP, "content.update:pages", "content.translationState:pages"])).toEqual(NONE);
  });

  it.each(["events", "crons"] as const)(
    "asks for no cut where only %s start the pipeline, since nobody is answered",
    (trigger) => {
      expect(found([...SIGNED, KEEP, "content.update:pages"], { trigger })).toEqual(NONE);
      expect(found([...SIGNED, "content.update:pages"], { trigger }).problems).toHaveLength(1);
    },
  );

  it("asks nothing where no role with a field grant gets, where no grant stands, and where nobody is identified", () => {
    const write = [...SIGNED, "content.update:pages"];
    expect(found(write, { grants: config({ fields: { reader: { pages: ["id"] } } }) })).toEqual(NONE);
    expect(found(write, { grants: config({ fields: { editor: { media: ["id"] } } }) })).toEqual(NONE);
    expect(found(write, { grants: config({ fields: {} }) })).toEqual(NONE);
    expect(found(write, { grants: config({ fields: {}, anonymousFields: { pages: ["id"] } }) })).toEqual(NONE);
    expect(found(["content.update:pages"])).toEqual(NONE);
  });

  it("counts a permission anonymous callers have as held", () => {
    const grants = config({ roles: { editor: ["pages.write"] }, anonymous: ["site.read"] });
    expect(found([...SIGNED, "authz.require:site.read", "content.update:pages"], { grants }).problems).toHaveLength(2);
  });

  it("only warns where several such roles together hold the permissions", () => {
    const grants = config({
      roles: { writer: ["pages.write"], publisher: ["pages.publish"] },
      fields: { writer: { pages: ["id"] }, publisher: { pages: ["id"] } },
    });
    const { problems, warnings } = found([...SIGNED, "authz.require:pages.publish", "content.update:pages", CUT], {
      grants,
    });
    expect(problems).toEqual([]);
    expect(warnings).toEqual([
      expect.stringMatching(
        /fields\.writer\.pages and fields\.publisher\.pages keep fields of "pages" from a caller that holds these roles together \| run authz\.keepFields:pages before content\.update:pages$/,
      ),
    ]);
  });

  it("only warns where the grant names the type by the word its reads are cut with", () => {
    const grants = config({ fields: { editor: { page: ["id"] } } });
    const others = [[...SIGNED, "content.get:pages", "authz.fields:page?shape=item"]];
    const { problems, warnings } = found([...SIGNED, "content.update:pages"], { grants, others });
    expect(problems).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining('if the grants for "page" are meant for it | run authz.keepFields:page before'),
      expect.stringContaining("| end it with authz.fields:page?shape=item"),
    ]);
    expect(
      found([...SIGNED, "authz.keepFields:page", "content.update:pages", "authz.fields:page?shape=item"], {
        grants,
        others,
      }),
    ).toEqual(NONE);
    expect(
      found([...SIGNED, KEEP, "content.update:pages", CUT], {
        grants: config({ fields: { editor: { page: ["id"], pages: ["id"] } } }),
        others,
      }),
    ).toEqual(NONE);
  });

  it("warns where the cut takes away what a restore says about the fields it left", () => {
    const steps = [...SIGNED, KEEP, "revisions.restore:pages", "content.update:pages", "revisions.reportRestore", CUT];
    expect(found(steps)).toEqual(NONE);
    expect(found(steps, { grants: config({ fields: { editor: { pages: ["id"] } } }) })).toEqual({
      problems: [],
      warnings: [
        expect.stringMatching(/cuts "restore" out of its answer.* \| add "restore" to fields\.editor\.pages$/),
      ],
    });
    const apply = [
      ...SIGNED,
      KEEP,
      "revisions.applyCopy:pages",
      "content.update:pages",
      "revisions.dropCopy:pages",
      "revisions.reportCopy",
      CUT,
    ];
    expect(found(apply, { grants: config({ fields: { editor: { pages: ["id", "_appliedCopy"] } } }) })).toEqual(NONE);
    expect(found(apply)).toEqual({
      problems: [],
      warnings: [
        expect.stringMatching(
          /cuts "_appliedCopy" out of its answer.* \| add "_appliedCopy" to fields\.editor\.pages$/,
        ),
      ],
    });
  });

  it.each([
    ["revisions.restore:pages", "revisions.reportRestore"],
    ["revisions.applyCopy:pages", "revisions.reportCopy"],
  ])("warns where %s runs without %s, which tells such a caller what became of the other fields", (step, report) => {
    expect(found([...SIGNED, KEEP, step, "content.update:pages", CUT])).toEqual({
      problems: [],
      warnings: [
        expect.stringMatching(
          new RegExp(`does not say that .* \\| run ${report} at its end, before authz\\.fields:pages$`),
        ),
      ],
    });
  });

  describe("a version the role does not see", () => {
    const required = "?expectedUpdatedAt=required";
    const update = [...SIGNED, KEEP, `content.update:pages${required}`, CUT];

    it("warns once for a role, whichever of its pipelines ask for it", () => {
      const others = [
        [...SIGNED, KEEP, "content.expect:pages", "workflow.apply:pages?transition=publish", CUT],
        [...SIGNED, "content.expect:pages", "content.remove:pages"],
      ];
      expect(found(update)).toEqual({
        problems: [],
        warnings: [
          'authz/roles: pipeline "save" refuses a change without expectedUpdatedAt, the updatedAt as read, which fields.editor.pages does not name, so the role "editor" cannot make it | add "updatedAt" to fields.editor.pages',
        ],
      });
      expect(found(update, { others })).toEqual({
        problems: [],
        warnings: [
          expect.stringMatching(
            /^authz\/roles: pipelines "save", "other0", "other1" refuse a change without expectedUpdatedAt/,
          ),
        ],
      });
    });

    it("asks nothing where a role or every caller sees it, and of a pipeline that takes a change without it", () => {
      expect(found(update, { grants: config({ fields: { editor: { pages: ["id", "updatedAt"] } } }) })).toEqual(NONE);
      expect(found(update, { grants: config({ anonymousFields: { pages: ["id", "updatedAt"] } }) })).toEqual(NONE);
      expect(found(update, { grants: config({ fields: { reader: { pages: ["id"] } } }) })).toEqual(NONE);
      expect(found([...SIGNED, KEEP, "content.update:pages", CUT])).toEqual(NONE);
      expect(found([...SIGNED, KEEP, "content.expect:pages?optional", "content.update:pages", CUT])).toEqual(NONE);
    });

    it("judges the word the pipeline keeps the fields by", () => {
      const others = [[...SIGNED, "content.get:pages", "authz.fields:page?shape=item"]];
      const steps = [
        ...SIGNED,
        "authz.keepFields:page",
        `content.update:pages${required}`,
        "authz.fields:page?shape=item",
      ];
      expect(found(steps, { grants: config({ fields: { editor: { page: ["id"] } } }), others }).warnings).toEqual([
        expect.stringMatching(/\| add "updatedAt" to fields\.editor\.page$/),
      ]);
    });

    describe("of a file", () => {
      const texts = [
        ...SIGNED,
        "authz.keepFields:media",
        "media.expectTexts",
        "media.update",
        "authz.fields:media?shape=item",
      ];
      const media = (...fields: string[]) => ({ grants: config({ fields: { editor: { media: fields } } }) });

      it.each(["alt", "title", "description"])("warns a role that sees the text %s", (text) => {
        expect(found(texts, media("id", text))).toEqual({
          problems: [],
          warnings: [expect.stringMatching(/\| add "updatedAt" to fields\.editor\.media$/)],
        });
        expect(found(texts, media("id", text, "updatedAt"))).toEqual(NONE);
      });

      it("warns a role that sees a text because every caller does", () => {
        expect(
          found(texts, {
            grants: config({ fields: { editor: { media: ["folder"] } }, anonymousFields: { media: ["id", "alt"] } }),
          }).warnings,
        ).toHaveLength(1);
      });

      it("asks nothing of a role that sees no text and so sends none", () => {
        expect(found(texts, media("id", "filename", "folder"))).toEqual(NONE);
        expect(found(texts, media("id", "alt.de"))).toEqual(NONE);
      });

      it("asks nothing for the framing, whose version is a part of the field a role has to see whole to change it", () => {
        const framing = [
          ...SIGNED,
          "authz.keepFields:media",
          "images.expectFraming",
          "images.setFraming",
          "authz.fields:media?shape=item",
        ];
        for (const fields of [["id"], ["id", "framing.focus"], ["id", "framing"]])
          expect(found(framing, media(...fields))).toEqual(NONE);
      });
    });
  });
});
