import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { routedSite } from "./__fixtures__/routed.ts";
import { routeWith } from "./routes.ts";

const MODEL: ContentModel = {
  locales: ["en"],
  defaultLocale: "en",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        parent: { type: "ref", to: "pages" },
      },
    },
  },
};

describe("site/default: the tree while pages are deleted", () => {
  it("holds every page that is still there, with its label", async () => {
    const store = changedMeanwhile(createFakePersistence(), "pages");
    const { content, paths } = await routedSite({
      model: MODEL,
      routes: { pages: routeWith({ home: "home", parentField: "parent" }) },
      db: store.db,
    });
    const ids: string[] = [];
    for (let n = 0; n < 210; n++)
      ids.push(expectOk(await content.create("pages", { slug: `page-${n}`, title: `Page ${n}` })).id);
    store.start();
    const tree = expectOk(await paths.tree("pages"));
    expect(store.gone).toHaveLength(2);
    const labels = new Map(tree.map(({ id, label }) => [id, label]));
    expect(ids.filter((id, n) => !store.gone.includes(id) && labels.get(id) !== `Page ${n}`)).toEqual([]);
  });
});
