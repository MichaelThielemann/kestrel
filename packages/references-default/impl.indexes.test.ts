import { afterEach, describe, expect, it } from "vitest";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createReferencesDefault, INDEX, type References } from "./impl.ts";

const OWNER_INDEX = declaredIndexName(INDEX, ["fromType", "fromId"]);
const TARGET_INDEX = declaredIndexName(INDEX, ["toTarget", "toId"]);

const model: ContentModel = {
  locales: ["de"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { title: "text", hero: { type: "ref", to: "media" } } } },
};

const docs: Record<string, Record<string, unknown>> = {
  p1: { id: "p1", type: "pages", title: "one", hero: "m1" },
  p2: { id: "p2", type: "pages", title: "two", hero: "m1" },
};

const content = boundaryCast<Content>(
  {
    model: () => model,
    get: async (_type: string, id: string) => ok(boundaryCast<ContentDocument | null>(docs[id] ?? null, "host")),
  },
  "host",
);

let probe: PlanProbe;
afterEach(() => probe.stop());

async function indexedReferences(): Promise<References> {
  probe = probePlans();
  const refs = createReferencesDefault(
    { targets: { media: { collection: "asset_rows" }, pages: { content: "pages" } } },
    content,
    probe.db,
  );
  expectOk(await refs.index("pages", "p1"));
  expectOk(await refs.index("pages", "p2"));
  return refs;
}

describe("references/default indexes", () => {
  it("rewrites the entries of one document through the owner index", async () => {
    const refs = await indexedReferences();
    expectOk(await refs.index("pages", "p1"));
    for (const statement of probe.serving(INDEX, "SELECT", '"fromType" = ?', '"fromId" = ?'))
      expect(statement.indexes).toContain(OWNER_INDEX);
  });

  it("drops the entries of one document through the owner index", async () => {
    const refs = await indexedReferences();
    expectOk(await refs.unindex("pages", "p1"));
    for (const statement of probe.serving(INDEX, "DELETE", '"fromType" = ?', '"fromId" = ?'))
      expect(statement.indexes).toContain(OWNER_INDEX);
  });

  it("finds the referrers of a target through the target index", async () => {
    const refs = await indexedReferences();
    expect(expectOk(await refs.referrers("media", "m1"))).toHaveLength(2);
    for (const statement of probe.serving(INDEX, '"toTarget" = ?', '"toId" = ?'))
      expect(statement.indexes).toContain(TARGET_INDEX);
  });
});
