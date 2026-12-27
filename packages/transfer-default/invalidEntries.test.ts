import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { userEntrySchema } from "./format.ts";
import { createInvalidEntries } from "./invalidEntries.ts";
import { ENTRIES, ENTRIES_SCHEMA, type EntryRow } from "./store.ts";

describe("the entries an export cannot write", () => {
  it("keeps its message short, however many entries it cannot write and however much is wrong with each", async () => {
    const db = createFakePersistence();
    expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
    const invalid = createInvalidEntries(db);
    const roles = Array.from({ length: 30 }, () => "r".repeat(201));
    const refused = userEntrySchema.safeParse({ id: randomUUID(), username: "c".repeat(320), roles, active: true });
    if (refused.success) throw new Error("the entry was taken");
    for (let n = 0; n < 2000; n += 1) {
      const row = expectOk(
        await db.createOne<EntryRow>(ENTRIES, { jobId: "job", area: "users", sourceId: `account-${n}` }),
      );
      expectOk(await invalid.add(row, "users.jsonl", refused.error));
    }
    const { message } = invalid.refusal();
    expect(message.length).toBeLessThan(5000);
    expect(message).toMatch(
      /^2000 entries would not be read back: users\.jsonl account-0: username: has 320 characters, more than the 200 allowed; roles\.0: has 201 characters, more than the 200 allowed; roles\.1: .* allowed; and 28 more fields; users\.jsonl account-1: /,
    );
    expect(message).toContain("users.jsonl account-19: ");
    expect(message).not.toContain("account-20");
    expect(message.endsWith("; and 1980 more, which the report names")).toBe(true);
    const noted = expectOk(await db.findMany<EntryRow>(ENTRIES, { jobId: "job", sourceId: "account-1999" })).items;
    expect(noted[0]?.failure).toMatchObject({
      reason: "invalid-entry",
      fields: expect.arrayContaining([expect.objectContaining({ field: "roles.18", limit: 200 })]) as unknown,
    });
  });

  it("cuts what is wrong with a field when it is long, and leaves it whole in the report", async () => {
    const db = createFakePersistence();
    expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
    const invalid = createInvalidEntries(db);
    const refused = userEntrySchema.safeParse({
      id: randomUUID(),
      username: "a",
      roles: [],
      active: true,
      ["k".repeat(5000)]: 1,
    });
    if (refused.success) throw new Error("the entry was taken");
    const row = expectOk(await db.createOne<EntryRow>(ENTRIES, { jobId: "job", area: "users", sourceId: "one" }));
    expectOk(await invalid.add(row, "users.jsonl", refused.error));
    expect(invalid.refusal().message).toMatch(/^users\.jsonl: the entry one would not be read back: .{200}\u2026$/u);
    expect(expectOk(await db.findOne<EntryRow>(ENTRIES, { id: row.id }))?.failure?.message).toContain("k".repeat(5000));
  });
});
