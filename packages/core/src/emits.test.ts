import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineModule } from "./defineModule.ts";
import { moduleEventsFromConfig } from "./emits.ts";

const importer = defineModule({
  name: "importer/fake",
  provides: [],
  requires: [],
  configSchema: z.object({ kinds: z.array(z.string()) }).strict(),
  emitsFromConfig: (config) => config.kinds.map((k) => `importer.${k}.due`),
  async setup() {
    return {};
  },
});

describe("moduleEventsFromConfig", () => {
  it("computes the names from the entry's config merged with its defaults", () => {
    expect(moduleEventsFromConfig(importer, { config: { kinds: ["news"] } })).toEqual({
      events: ["importer.news.due"],
    });
    expect(
      moduleEventsFromConfig(importer, { defaults: { from: "host", values: { kinds: ["pages", "pages"] } } }),
    ).toEqual({ events: ["importer.pages.due"] });
  });

  it("yields no names for a module without emitsFromConfig", () => {
    const plain = defineModule({
      name: "plain/fake",
      provides: [],
      requires: [],
      configSchema: z.object({}),
      setup: async () => ({}),
    });
    expect(moduleEventsFromConfig(plain, { config: { unknown: true } })).toEqual({ events: [] });
  });

  it("answers with the text boot fails with for an invalid config, a throw or names that are not event names", () => {
    const invalid = moduleEventsFromConfig(importer, { config: { kinds: "news" } });
    expect("error" in invalid ? invalid.error : "").toMatch(/^invalid config: kinds/);
    expect(
      moduleEventsFromConfig(
        {
          ...importer,
          emitsFromConfig: () => {
            throw new Error("no kinds");
          },
        },
        { config: { kinds: [] } },
      ),
    ).toEqual({ error: "emitsFromConfig() threw: no kinds" });
    expect(moduleEventsFromConfig({ ...importer, emitsFromConfig: () => [""] }, { config: { kinds: [] } })).toEqual({
      error: "emitsFromConfig() must return an array of non-empty event names",
    });
  });
});
