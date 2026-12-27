import { describe, expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { COLLECTION, createAuditPersistence, type Audit } from "./impl.ts";

describe("audit/persistence: anonymising while other entries come and go", () => {
  it("clears the user from every entry, although two are pruned and one is recorded meanwhile", async () => {
    const entry = (at: number) => ({ eventId: null, event: "auth.loggedIn", at, identityId: "u1", params: {} });
    const db = createFakePersistence();
    const store = changedMeanwhile(db, COLLECTION, () =>
      db.createOne(COLLECTION, { ...entry(5_000), id: "0", ip: null }),
    );
    const audit = await createAuditPersistence(store.db, () => 5_000);
    for (let at = 1; at <= 230; at++) expectOk(await audit.record(entry(at)));
    store.start();
    expect(expectOk(await audit.anonymize("u1"))).toBeGreaterThanOrEqual(228);
    expect(store.gone).toHaveLength(2);
    expect(expectOk(await db.count(COLLECTION, { identityId: "u1" }))).toBe(0);
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(229);
  });

  it("clears the user from entries that are recorded meanwhile for runs that began earlier", async () => {
    const entry = (at: number) => ({ eventId: null, event: "auth.loggedIn", at, identityId: "u1", params: {} });
    const db = createFakePersistence();
    const store = changedMeanwhile(db, COLLECTION, async () => {
      for (let n = 0; n < 20; n++) expectOk(await audit.record(entry(n)));
    });
    const audit: Audit = await createAuditPersistence(store.db, () => 5_000);
    for (let at = 1; at <= 230; at++) expectOk(await audit.record(entry(at)));
    store.start();
    expectOk(await audit.anonymize("u1"));
    expect(store.gone).toHaveLength(2);
    expect(expectOk(await db.count(COLLECTION, { identityId: "u1" }))).toBe(0);
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(248);
  });
});
