import { afterEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { SITE_TEST_MODEL } from "@michaelthielemann/kestrel-contracts/site.contract.test";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { PAGES_ROUTE, recordingEvents } from "./__fixtures__/routed.ts";
import { createSitePaths } from "./paths.ts";
import { routesConfig } from "./routes.ts";
import { RUNS } from "./table.ts";

const BY_NUMBER = declaredIndexName(RUNS, ["seq"]);
const UNANNOUNCED = declaredIndexName(RUNS, ["announced", "seq"]);

let probe: PlanProbe;
afterEach(() => probe.stop());

describe("site/default path run indexes", () => {
  it("a save and its announcement find the newer and the unannounced runs through an index", async () => {
    probe = probePlans();
    const content = await createContentDefault(SITE_TEST_MODEL, probe.db);
    const paths = await createSitePaths(routesConfig({ routes: { pages: PAGES_ROUTE } }), {
      content,
      db: probe.db,
      events: recordingEvents([]),
      logger: silentLogger,
    });
    probe.reset();
    const page = expectOk(await content.create("pages", { slug: "a", title: "A", status: "published" }));
    expectOk(await paths.index("pages", page.id, "run"));
    await paths.announce("run");
    for (const statement of probe.serving(RUNS, "SELECT", '"seq" >').filter((s) => !s.sql.includes('"announced"')))
      expect(statement.indexes).toEqual([BY_NUMBER]);
    for (const statement of probe.serving(RUNS, "SELECT", '"announced" ='))
      expect(statement.indexes).toEqual([UNANNOUNCED]);
  });
});
