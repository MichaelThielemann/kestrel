import { afterEach, describe, expect, it } from "vitest";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { bootSite, stopSites } from "./__fixtures__/site.ts";
import { ENTRIES } from "./store.ts";

let probe: PlanProbe | undefined;
afterEach(async () => {
  await stopSites();
  probe?.stop();
  probe = undefined;
});

describe("bulk/default indexes", () => {
  it("finds the last position of a job through an index when an entry goes to the end of the order", async () => {
    const plans = probePlans();
    probe = plans;
    const site = await bootSite({ delivery: "direct" });
    const [root] = await site.addPages(["Root"]);
    const [child] = await site.addPages(["Child"], { parent: root?.id });
    const pages = [root, child].flatMap((page) => (page === undefined ? [] : [page]));
    const { id } = await site.start("startDeletePages", "owner", pages);
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
    for (const statement of plans.serving(ENTRIES, '"state" = ?', 'ORDER BY "position" ASC'))
      expect(statement.indexes).toEqual([declaredIndexName(ENTRIES, ["jobId", "state", "position"])]);
    for (const statement of plans.serving(ENTRIES, 'ORDER BY "position" DESC'))
      expect(statement.plan).toEqual([
        `SEARCH ${ENTRIES} USING INDEX ${declaredIndexName(ENTRIES, ["jobId", "position"])} (jobId=?)`,
      ]);
  });
});
