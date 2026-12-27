import { describe, expect, it } from "vitest";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { createInbox, MESSAGES, type Inbox, type InboxConfig, type NewMessage } from "./impl.ts";

const DAY = 86_400_000;
const CONFIG: InboxConfig = { retentionDays: 30, maxPerUser: 100, types: ["note"] };

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T {
  if (isErr(result)) throw new Error(result.error.message);
  return result.value;
}

function message(overrides: Partial<NewMessage> = {}): NewMessage {
  return { userId: "u1", type: "note", params: {}, sourceEventId: crypto.randomUUID(), ...overrides };
}

async function setup(
  config: Partial<InboxConfig> = {},
): Promise<{ inbox: Inbox; clock: { at: number }; db: ReturnType<typeof createFakePersistence> }> {
  const db = createFakePersistence();
  const clock = { at: 1_000_000 };
  const inbox = await createInbox({ ...CONFIG, ...config }, { db, now: () => clock.at });
  return { inbox, clock, db };
}

describe("inbox/default storage", () => {
  it("stores a message and lists it newest first with its read state", async () => {
    const { inbox, clock } = await setup();
    unwrap(await inbox.deliver(message({ params: { n: 1 } })));
    clock.at += 10;
    unwrap(await inbox.deliver(message({ type: "other", params: { name: "a" } })));
    const page = unwrap(await inbox.list("u1", { limit: 10, offset: 0 }));
    expect(page.total).toBe(2);
    expect(page.unread).toBe(2);
    expect(page.items.map((item) => item.type)).toEqual(["other", "note"]);
    expect(page.items[1]).toMatchObject({ params: { n: 1 }, read: false, createdAt: 1_000_000 });
    expect(Object.keys(page.items[0] ?? {}).sort()).toEqual(["createdAt", "id", "params", "read", "type"]);
  });

  it("declares the indexes its queries sort and filter by", async () => {
    const db = createFakePersistence();
    const declared: unknown[] = [];
    const ensure = db.ensureCollection.bind(db);
    db.ensureCollection = (name, schema, options) => {
      declared.push(options?.indexes);
      return ensure(name, schema, options);
    };
    await createInbox(CONFIG, { db });
    expect(declared).toEqual([[["userId", "createdAt"], ["expiresAt"]]]);
  });

  it("stores a second message of the same source event once", async () => {
    const { inbox } = await setup();
    expect(unwrap(await inbox.deliver(message({ sourceEventId: "e1" })))).toBe("stored");
    expect(unwrap(await inbox.deliver(message({ sourceEventId: "e1" })))).toBe("duplicate");
    expect(unwrap(await inbox.unread("u1"))).toBe(1);
  });

  it("drops the oldest messages of a user beyond maxPerUser and leaves other users alone", async () => {
    const { inbox, clock } = await setup({ maxPerUser: 3 });
    for (let n = 0; n < 5; n += 1) {
      clock.at += 1;
      unwrap(await inbox.deliver(message({ params: { n } })));
    }
    unwrap(await inbox.deliver(message({ userId: "u2" })));
    const page = unwrap(await inbox.list("u1", { limit: 10, offset: 0 }));
    expect(page.items.map((item) => item.params.n)).toEqual([4, 3, 2]);
    expect(unwrap(await inbox.unread("u2"))).toBe(1);
  });

  it("pages a list and counts the whole", async () => {
    const { inbox, clock } = await setup();
    for (let n = 0; n < 5; n += 1) {
      clock.at += 1;
      unwrap(await inbox.deliver(message({ params: { n } })));
    }
    const page = unwrap(await inbox.list("u1", { limit: 2, offset: 2 }));
    expect(page.items.map((item) => item.params.n)).toEqual([2, 1]);
    expect(page.total).toBe(5);
  });

  it("marks read and removes only the messages of the named user", async () => {
    const { inbox } = await setup();
    unwrap(await inbox.deliver(message()));
    unwrap(await inbox.deliver(message({ userId: "u2" })));
    const mine = unwrap(await inbox.list("u1", { limit: 10, offset: 0 })).items.map((item) => item.id);
    const theirs = unwrap(await inbox.list("u2", { limit: 10, offset: 0 })).items.map((item) => item.id);
    expect(unwrap(await inbox.markRead("u1", { ids: theirs }))).toBe(0);
    expect(unwrap(await inbox.remove("u1", { ids: theirs }))).toBe(0);
    expect(unwrap(await inbox.unread("u2"))).toBe(1);
    expect(unwrap(await inbox.markRead("u1", { ids: mine }))).toBe(1);
    expect(unwrap(await inbox.markRead("u1", { ids: mine }))).toBe(0);
    expect(unwrap(await inbox.unread("u1"))).toBe(0);
    expect(unwrap(await inbox.list("u1", { limit: 10, offset: 0 })).items[0]?.read).toBe(true);
    expect(unwrap(await inbox.remove("u1", { all: true }))).toBe(1);
    expect(unwrap(await inbox.list("u2", { limit: 10, offset: 0 })).total).toBe(1);
  });

  it("hides an expired message at once and prune deletes it", async () => {
    const { inbox, clock, db } = await setup({ retentionDays: 2 });
    unwrap(await inbox.deliver(message()));
    clock.at += 2 * DAY - 1;
    expect(unwrap(await inbox.unread("u1"))).toBe(1);
    clock.at += 1;
    expect(unwrap(await inbox.unread("u1"))).toBe(0);
    expect(unwrap(await inbox.list("u1", { limit: 10, offset: 0 })).total).toBe(0);
    expect(unwrap(await db.count(MESSAGES, {}))).toBe(1);
    expect(unwrap(await inbox.prune())).toBe(1);
    expect(unwrap(await db.count(MESSAGES, {}))).toBe(0);
  });

  it("keeps the read state a yes or no and nothing else about the user", async () => {
    const { inbox, db } = await setup();
    unwrap(await inbox.deliver(message()));
    const rows = unwrap(await db.findMany(MESSAGES, {}));
    expect(Object.keys(rows.items[0] ?? {}).sort()).toEqual([
      "createdAt",
      "expiresAt",
      "id",
      "params",
      "read",
      "sourceEventId",
      "type",
      "userId",
    ]);
    expect(rows.items[0]?.read).toBe(false);
  });

  it("removes every message of a deleted user", async () => {
    const { inbox } = await setup();
    unwrap(await inbox.deliver(message()));
    unwrap(await inbox.deliver(message()));
    unwrap(await inbox.deliver(message({ userId: "u2" })));
    expect(unwrap(await inbox.removeUser("u1"))).toBe(2);
    expect(unwrap(await inbox.unread("u1"))).toBe(0);
    expect(unwrap(await inbox.unread("u2"))).toBe(1);
  });
});
