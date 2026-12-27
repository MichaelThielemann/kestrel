import { afterEach, describe, expect, it } from "vitest";
import type { Content, ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createLinksDefault, INDEX, type Config, type Links } from "./impl.ts";

const OWNER_INDEX = declaredIndexName(INDEX, ["fromType", "fromId"]);
const CONFIG: Config = {
  timeoutMs: 20,
  concurrency: 2,
  recheckAfterSeconds: 3600,
  userAgent: "test",
  allowPrivate: false,
  maxLinksPerDocument: 1000,
  checkBudgetSeconds: 3600,
};

const model: ContentModel = {
  locales: ["de"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { title: "text" } } },
};

const docs: Record<string, Record<string, unknown>> = {
  p1: { id: "p1", title: "https://a.example" },
  p2: { id: "p2", title: "https://b.example" },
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

async function extractedLinks(): Promise<Links> {
  probe = probePlans();
  const links = await createLinksDefault(CONFIG, content, probe.db);
  expectOk(await links.extract("pages", "p1"));
  expectOk(await links.extract("pages", "p2"));
  return links;
}

describe("links/default indexes", () => {
  it("rewrites the links of one document through the owner index", async () => {
    const links = await extractedLinks();
    expectOk(await links.extract("pages", "p1"));
    for (const statement of probe.serving(INDEX, "SELECT", '"fromType" = ?', '"fromId" = ?'))
      expect(statement.indexes).toContain(OWNER_INDEX);
  });

  it("drops the links of one document through the owner index", async () => {
    const links = await extractedLinks();
    expectOk(await links.unextract("pages", "p1"));
    for (const statement of probe.serving(INDEX, "DELETE", '"fromType" = ?', '"fromId" = ?'))
      expect(statement.indexes).toContain(OWNER_INDEX);
  });
});
