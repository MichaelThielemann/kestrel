import { describe, expect, it } from "vitest";
import type { ContentModel, TypeDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { configSchema, expandDefinitions, expandWorkflows } from "./definitions.ts";

const status = (options: string[], localized = false) => ({ type: "enum" as const, options, localized });
const model = (
  fields: TypeDefinition["fields"] = { status: status(["draft", "published"]) },
  kind: "single" | "multi" = "multi",
): ContentModel => ({
  locales: ["de", "en"],
  defaultLocale: "de",
  types: { pages: { kind, fields: { title: { type: "text", required: true }, ...fields } } },
});

describe("expandDefinitions", () => {
  it("expands the default template to publish and unpublish under <c>.publish, schedulable", () => {
    expect(expandDefinitions({ collections: { pages: "default" } }, model()).pages).toEqual({
      field: "status",
      initial: "draft",
      states: { draft: { live: false, locked: false }, published: { live: true, locked: false } },
      transitions: {
        publish: { from: ["draft"], to: "published", permission: "pages.publish", schedulable: true, comment: "none" },
        unpublish: {
          from: ["published"],
          to: "draft",
          permission: "pages.publish",
          schedulable: true,
          comment: "none",
        },
      },
    });
  });

  it("adds finish and reopen under <c>.write when the field has a finished option", () => {
    const pages = expandDefinitions(
      { collections: { pages: "default" } },
      model({ status: status(["draft", "finished", "published"]) }),
    ).pages;
    expect(Object.keys(pages?.transitions ?? {})).toEqual(["publish", "unpublish", "finish", "reopen"]);
    expect(pages?.transitions.publish?.from).toEqual(["draft", "finished"]);
    expect(pages?.transitions.finish?.permission).toBe("pages.write");
  });

  it("expands the review template with a locked review state and its conditions", () => {
    const expanded = expandWorkflows(
      configSchema.parse({ collections: { pages: "review" } }),
      model({ status: status(["draft", "review", "published"]) }),
    ).pages;
    expect(expanded?.definition.states.review).toEqual({ live: false, locked: true });
    expect(expanded?.definition.transitions.reject).toMatchObject({ permission: "pages.approve", comment: "required" });
    expect(expanded?.when.approve).toEqual([{ notBy: ["submit"] }]);
  });

  it("lets a definition lock the live state, drop a template transition and add its own", () => {
    const pages = expandDefinitions(
      {
        collections: {
          pages: {
            template: "default",
            states: { published: { locked: true } },
            transitions: { unpublish: false, retract: { from: "published", to: "draft", comment: "required" } },
          },
        },
      },
      model(),
    ).pages;
    expect(pages?.states.published).toEqual({ live: true, locked: true });
    expect(Object.keys(pages?.transitions ?? {})).toEqual(["publish", "retract"]);
    expect(pages?.transitions.retract).toEqual({
      from: ["published"],
      to: "draft",
      permission: "pages.retract",
      schedulable: false,
      comment: "required",
    });
  });

  it("names the collection and the cause of every definition error", () => {
    const fails =
      (collections: Record<string, unknown>, content: ContentModel = model()) =>
      () =>
        expandDefinitions({ collections: configSchema.parse({ collections }).collections }, content);
    expect(fails({ news: "default" })).toThrow(/"news" is not a type/);
    expect(fails({ pages: "default" }, model(undefined, "single"))).toThrow(/"pages" is a single type/);
    expect(fails({ pages: "default" }, model({ status: { type: "text" } }))).toThrow(/is a text, not an enum/);
    expect(fails({ pages: "review" })).toThrow(/template "review", which needs/);
    expect(fails({ pages: { transitions: { go: { from: "idea", to: "published" } } } })).toThrow(
      /transition "go" names "idea"/,
    );
    expect(fails({ pages: { transitions: { go: { from: [], to: "published" } } } })).toThrow(/starts from no state/);
    expect(
      fails({
        pages: { transitions: { go: { from: "draft", to: "published", when: [{ defaultLocaleIn: ["published"] }] } } },
      }),
    ).toThrow(/is not localized/);
    expect(
      fails({ pages: { transitions: { go: { from: "draft", to: "published", when: [{ notBy: ["send"] }] } } } }),
    ).toThrow(/"send" in notBy/);
    expect(fails({ pages: { template: "default", transitions: { archive: false } } })).toThrow(
      /removes the transition "archive"/,
    );
    expect(
      fails({
        pages: { transitions: { go: { from: "draft", to: "published", schedulable: true, comment: "required" } } },
      }),
    ).toThrow(/"go" is schedulable and requires a comment/);
    expect(
      fails({ pages: { states: { gone: { locked: true } }, transitions: { go: { from: "draft", to: "published" } } } }),
    ).toThrow(/sets flags on "gone"/);
  });
});
