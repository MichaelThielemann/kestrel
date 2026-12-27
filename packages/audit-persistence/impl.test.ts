import { describe, it, expect } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Context } from "@michaelthielemann/kestrel/context";
import { failure, type CoreCode, type KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, isErr, type Err } from "@michaelthielemann/kestrel/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { COLLECTION, createAuditPersistence, entryFromEventData } from "./impl.ts";
import module from "./module.ts";

describe("audit/persistence", () => {
  it("records entries in its own collection", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 1, identityId: "admin", params: {} }));
    expect(expectOk(await db.count(COLLECTION, { event: "auth.loggedIn", identityId: "admin" }))).toBe(1);
  });

  it("skips a record whose eventId was already stored", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const entry = { eventId: "e1", event: "auth.loggedIn", at: 1, identityId: "admin", params: {} };
    expectOk(await audit.record(entry));
    expectOk(await audit.record(entry));
    expect(expectOk(await db.count(COLLECTION, { eventId: "e1" }))).toBe(1);
  });

  it("recordOnce reports whether it wrote a row, and record answers the same either way", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const entry = { eventId: "e1", event: "auth.loggedIn", at: 1, identityId: "admin", params: {} };
    expect(expectOk(await audit.recordOnce(entry))).toEqual({ created: true });
    expect(expectOk(await audit.recordOnce(entry))).toEqual({ created: false });
    expect(expectOk(await audit.recordOnce({ ...entry, eventId: null }))).toEqual({ created: true });
    expect(expectOk(await audit.record(entry))).toBeUndefined();
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(2);
  });

  it("stores every record when the events carry no eventId", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 1, identityId: "admin", params: {} }));
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 2, identityId: "admin", params: {} }));
    expect(expectOk(await db.count(COLLECTION, { event: "auth.loggedIn" }))).toBe(2);
  });

  it("propagates a transient persistence failure from record()", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    db.failNext("TRANSIENT");
    const result = await audit.record({
      eventId: null,
      event: "auth.loggedIn",
      at: 1,
      identityId: "admin",
      params: {},
    });
    if (!isErr(result)) throw new Error("expected an Err");
    expect(result.error.code).toBe("TRANSIENT");
    expect(result.error.status).toBe(503);
    expect(result.error.retryable).toBe(true);
  });

  it("anonymises a user's entries without touching the event, the time or other users", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 1, identityId: "u1", params: {} }));
    expectOk(
      await audit.record({ eventId: null, event: "user.deleted", at: 2, identityId: "admin", params: { id: "u1" } }),
    );
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 3, identityId: "u2", params: {} }));

    expect(expectOk(await audit.anonymize("u1"))).toBe(2);
    expect(expectOk(await db.count(COLLECTION, { identityId: "u1" }))).toBe(0);
    expect(expectOk(await db.count(COLLECTION, { event: "auth.loggedIn", at: 1 }))).toBe(1);
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { at: 2 }))?.params,
    ).toEqual({});
    expect(expectOk(await db.count(COLLECTION, { identityId: "u2" }))).toBe(1);
  });

  it("removes the user's id from params.ids and keeps the other ids", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    expectOk(
      await audit.record({
        eventId: null,
        event: "user.bulkChanged",
        at: 1,
        identityId: "admin",
        params: { ids: JSON.stringify(["u2", "u1", "u3"]) },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "user.bulkChanged",
        at: 2,
        identityId: "admin",
        params: { ids: JSON.stringify(["u1"]), scope: "all" },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "media.trashed",
        at: 3,
        identityId: "admin",
        params: { ids: JSON.stringify(["m1"]) },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "custom",
        at: 4,
        identityId: "admin",
        params: { ids: "not json u1" },
      }),
    );

    expect(expectOk(await audit.anonymize("u1"))).toBe(2);
    const paramsAt = async (at: number) =>
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { at }))?.params;
    expect(await paramsAt(1)).toEqual({ ids: '["u2","u3"]' });
    expect(await paramsAt(2)).toEqual({ scope: "all" });
    expect(await paramsAt(3)).toEqual({ ids: '["m1"]' });
    expect(await paramsAt(4)).toEqual({ ids: "not json u1" });
    expect(expectOk(await audit.anonymize("u1"))).toBe(0);
  });

  it("drops every param that holds the user's id whatever its name, and keeps params with other values", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const user = "3f1c8a52-7d0e-4b6a-9c41-2e5f0a8b6d17";
    const other = "9b2e4d60-1a3c-4f87-8e55-6c0d7a1b3f29";
    expectOk(
      await audit.record({
        eventId: null,
        event: "member.updated",
        at: 1,
        identityId: "admin",
        params: { uid: user, user, userID: user, userId: user, id: user, author_id: user, slug: "team" },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "member.updated",
        at: 2,
        identityId: "admin",
        params: { uid: other, pipeline: "update" },
      }),
    );

    expect(expectOk(await audit.anonymize(user))).toBe(1);
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { at: 1 }))?.params,
    ).toEqual({ slug: "team" });
    expect(
      expectOk(await db.findOne<{ id: string; params: Record<string, string> }>(COLLECTION, { at: 2 }))?.params,
    ).toEqual({ uid: other, pipeline: "update" });
  });

  it("drops the login name of the deleted user from sign-in entries and keeps other names", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const signIn = { pipeline: "login", step: "authn.login", code: "UNAUTHENTICATED" };
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.failed",
        at: 1,
        identityId: null,
        params: { ...signIn, username: "m.example" },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.secondFactorRequested",
        at: 2,
        identityId: null,
        params: { ...signIn, code: "SECOND_FACTOR_REQUIRED", username: "m.example" },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.failed",
        at: 3,
        identityId: null,
        params: { ...signIn, username: "M.Example" },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.failed",
        at: 4,
        identityId: null,
        params: { ...signIn, username: "someone-else" },
      }),
    );

    expect(expectOk(await audit.anonymize("u1", "m.example"))).toBe(2);
    const rows = expectOk(
      await db.findMany<{ id: string; at: number; params: Record<string, string> }>(
        COLLECTION,
        {},
        { sort: { at: "asc" } },
      ),
    ).items;
    expect(rows.map((row) => row.params.username)).toEqual([undefined, undefined, "M.Example", "someone-else"]);
    expect(rows[0]?.params).toEqual(signIn);
    expect(expectOk(await audit.anonymize("u1", "m.example"))).toBe(0);
    expect(expectOk(await audit.anonymize("u2"))).toBe(0);
  });

  it("matches the login name as the sign-in entry kept it, shortened and with control characters replaced", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const long = `${"n".repeat(300)}\u0007`;
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.failed",
        at: 1,
        identityId: null,
        params: { username: "n".repeat(256) },
      }),
    );
    expectOk(
      await audit.record({
        eventId: null,
        event: "auth.failed",
        at: 2,
        identityId: null,
        params: { username: "tab name" },
      }),
    );
    expect(expectOk(await audit.anonymize("u1", long))).toBe(1);
    expect(expectOk(await audit.anonymize("u2", "tab\tname"))).toBe(1);
  });

  it("changes nothing on a second anonymise of the same user", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 1, identityId: "u1", params: {} }));
    expect(expectOk(await audit.anonymize("u1"))).toBe(1);
    expect(expectOk(await audit.anonymize("u1"))).toBe(0);
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(1);
  });

  it("never moves an entry to another user", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    expectOk(await audit.record({ eventId: null, event: "auth.loggedIn", at: 1, identityId: "u1", params: {} }));
    expectOk(await audit.anonymize("u1"));
    expect(
      expectOk(await db.findOne<{ id: string; identityId: string | null }>(COLLECTION, {}))?.identityId,
    ).toBeNull();
  });

  it("prunes entries older than the retention window and keeps the newer ones", async () => {
    const db = createFakePersistence();
    const day = 86400000;
    const now = 100 * day;
    const audit = await createAuditPersistence(db, () => now);
    expectOk(
      await audit.record({ eventId: null, event: "auth.loggedIn", at: now - 31 * day, identityId: "u1", params: {} }),
    );
    expectOk(
      await audit.record({ eventId: null, event: "auth.loggedIn", at: now - 29 * day, identityId: "u1", params: {} }),
    );

    expect(expectOk(await audit.prune(30))).toBe(1);
    expect(expectOk(await db.count(COLLECTION, {}))).toBe(1);
    expect(expectOk(await audit.prune(30))).toBe(0);
  });

  it("maps event data to an entry and drops everything else", () => {
    const entry = entryFromEventData({
      eventId: "e1",
      event: "auth.loggedIn",
      at: 5,
      identity: { id: "u1", claims: {} },
      params: { id: "x" },
      result: { token: "secret" },
    });
    expect(entry).toEqual({
      eventId: "e1",
      event: "auth.loggedIn",
      at: 5,
      identityId: "u1",
      ip: null,
      params: { id: "x" },
    });
  });

  it("anonymous events get identityId null", () => {
    expect(entryFromEventData({ event: "e", at: 1, identity: null, params: {} })).toMatchObject({
      identityId: null,
      eventId: null,
    });
  });

  it("rejects payloads that are not event data", () => {
    expect(() => entryFromEventData({ title: "x" })).toThrow(/not event data/);
  });
});

function fakeCtx(payload: Record<string, unknown>): Context {
  return {
    runId: "test",
    trigger: { kind: "http", name: "t" },
    payload,
    body: {},
    query: {},
    params: {},
    headers: {},
    files: [],
    fail(codeOrError: CoreCode | KestrelError, message?: string, details?: Record<string, unknown>): Err<KestrelError> {
      return typeof codeOrError !== "string"
        ? err(codeOrError)
        : err(failure(codeOrError, message ?? "", details === undefined ? {} : { details }));
    },
    done(): never {
      throw new Error("done called");
    },
  };
}

describe("audit/persistence record step", () => {
  it("stores an entry built from the event payload and returns ok(ctx)", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const step = module.steps!({
      ...audit,
      securityEvents: true,
      recordAttemptedUsername: true,
      failedSteps: [],
      logger: silentLogger,
    }).record;
    const ctx = fakeCtx({ event: "auth.loggedIn", at: 1, identity: { id: "admin", claims: {} }, params: {} });

    const result = await step(ctx);

    if (isErr(result)) throw new Error(`expected Ok, got ${result.error.code}`);
    expect(result.value).toBe(ctx);
    expect(expectOk(await db.count(COLLECTION, { event: "auth.loggedIn" }))).toBe(1);
  });

  it("fails TRANSIENT (503, retryable) when persistence is down", async () => {
    const db = createFakePersistence();
    const audit = await createAuditPersistence(db);
    const step = module.steps!({
      ...audit,
      securityEvents: true,
      recordAttemptedUsername: true,
      failedSteps: [],
      logger: silentLogger,
    }).record;
    const ctx = fakeCtx({ event: "auth.loggedIn", at: 1, identity: null, params: {} });
    db.failNext("TRANSIENT");

    const result = await step(ctx);

    if (!isErr(result)) throw new Error("expected an Err");
    expect(result.error.code).toBe("TRANSIENT");
    expect(result.error.status).toBe(503);
    expect(result.error.retryable).toBe(true);
  });
});
