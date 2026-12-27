import { afterEach, describe, expect, it } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import type { Site } from "@michaelthielemann/kestrel-contracts/site";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createDeliveryStatic, STATUS } from "./impl.ts";
import { configSchema } from "./module.ts";

const STATUS_INDEX = declaredIndexName(STATUS, ["type", "docId"]);

const model: ContentModel = {
  locales: ["de"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: "text",
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};

const content = boundaryCast<Content>({ model: () => model }, "host");
const site = boundaryCast<Site>({}, "host");
const renderer = boundaryCast<Renderer>({ formats: () => ["html"] }, "host");
const blobs: Blobstore = boundaryCast<Blobstore>({ list: async () => ok([]) }, "host");
const config = configSchema.parse({
  types: { pages: { slugField: "slug", statusField: "status", publishedValue: "published", home: "home" } },
  prefix: "site/",
});

let probe: PlanProbe;
afterEach(() => probe.stop());

describe("delivery/static indexes", () => {
  it("reads the status of one document through the type and document index", async () => {
    probe = probePlans();
    const delivery = await createDeliveryStatic(config, {
      content,
      site,
      renderer,
      blobs,
      db: probe.db,
      logger: silentLogger,
    });
    expect(expectOk(await delivery.status("pages", "p1"))).toEqual([]);
    for (const statement of probe.serving(STATUS, '"type" = ?', '"docId" = ?'))
      expect(statement.indexes).toContain(STATUS_INDEX);
  });
});
