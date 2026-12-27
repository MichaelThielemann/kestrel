import { afterEach, describe, expect, it } from "vitest";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { COLLECTION, createAuditPersistence } from "./impl.ts";

const AT_INDEX = declaredIndexName(COLLECTION, ["at"]);
const DAY = 86_400_000;
const NOW = 100 * DAY;

let probe: PlanProbe;
afterEach(() => probe.stop());

async function filledAudit() {
  probe = probePlans();
  const audit = await createAuditPersistence(probe.db, () => NOW);
  for (let i = 0; i < 4; i += 1)
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.loggedIn",
        at: NOW - i * 30 * DAY,
        identityId: "admin",
        params: {},
      }),
    );
  probe.reset();
  return audit;
}

describe("audit/persistence indexes", () => {
  it("lists a time range newest first through the time index", async () => {
    const audit = await filledAudit();
    expectOk(await audit.list({ to: NOW, limit: 10, offset: 0 }));
    const listing = probe.serving(COLLECTION, '"at" <=', 'ORDER BY "at" DESC');
    expect(listing.length).toBeGreaterThan(0);
    for (const statement of listing) expect(statement.indexes).toContain(AT_INDEX);
  });

  it("counts the entries older than the retention through the time index", async () => {
    const audit = await filledAudit();
    expect(expectOk(await audit.countOlderThan(45))).toBe(2);
    for (const statement of probe.serving(COLLECTION, '"at" <')) expect(statement.indexes).toContain(AT_INDEX);
  });

  it("removes the entries older than the retention through the time index", async () => {
    const audit = await filledAudit();
    expect(expectOk(await audit.prune(45))).toBe(2);
    for (const statement of probe.serving(COLLECTION, "DELETE", '"at" <'))
      expect(statement.indexes).toContain(AT_INDEX);
  });
});
