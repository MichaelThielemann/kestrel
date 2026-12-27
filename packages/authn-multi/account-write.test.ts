import { describe, expect, it } from "vitest";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { WriteCheck } from "./account-write.ts";
import { createAuthnMulti, USERS, type User } from "./impl.ts";

const config = {
  identifier: "username",
  minPasswordLength: 8,
  sessionTtlSeconds: 100,
  adminPermission: "manage",
  hashFormat: "scrypt",
} as const;

async function site() {
  const db = createFakePersistence();
  let before: (() => Promise<unknown>) | undefined;
  const watched: Persistence = {
    ...db,
    async updateMany(...args) {
      if (args[0] === USERS) await before?.();
      return db.updateMany(...args);
    },
  };
  const authn = await createAuthnMulti(config, watched, Date.now);
  const id = expectOk(await authn.createUser({ username: "one", password: "long-enough", roles: ["member"] })).id;
  const stored = async (): Promise<User | null> => expectOk(await db.findOne<User>(USERS, { id }));
  const onlyAsMember: WriteCheck = async () =>
    (await stored())?.roles.includes("owner") === true ? failure("FORBIDDEN", "beyond") : undefined;
  return {
    authn,
    db,
    id,
    stored,
    onlyAsMember,
    beforeWrites: (run: (() => Promise<unknown>) | undefined) => (before = run),
  };
}

describe("a write of an account that changes in between", () => {
  it("is judged again, and refused when the change speaks against it", async () => {
    const f = await site();
    const hash = (await f.stored())?.passwordHash;
    f.beforeWrites(() => f.db.updateOne(USERS, f.id, { roles: ["owner"] }));
    expectErr(await f.authn.setPassword(f.id, "another-long-one", f.onlyAsMember), "FORBIDDEN");
    expectErr(await f.authn.updateUser(f.id, { roles: ["member"], username: "two" }, f.onlyAsMember), "FORBIDDEN");
    expect(await f.stored()).toMatchObject({ username: "one", roles: ["owner"], passwordHash: hash });
  });

  it("does not bring back a deactivated account that activates itself", async () => {
    const f = await site();
    const identity: Identity = { id: f.id, claims: { username: "one", roles: ["member"] } };
    f.beforeWrites(() => f.db.updateOne(USERS, f.id, { active: false }));
    expectErr(
      await f.authn.setActive(f.id, true, async () => {
        const allowed = await f.authn.mayChange(identity, f.id);
        return allowed.ok ? undefined : allowed.error;
      }),
      "UNAUTHENTICATED",
    );
    expect(await f.stored()).toMatchObject({ active: false });
  });

  it("goes on with the account as it is now when nothing speaks against it", async () => {
    const f = await site();
    let changes = 1;
    f.beforeWrites(async () =>
      changes > 0 ? ((changes -= 1), await f.db.updateOne(USERS, f.id, { roles: ["editor"] })) : undefined,
    );
    expect(expectOk(await f.authn.updateUser(f.id, { username: "two" }, f.onlyAsMember))).toMatchObject({
      username: "two",
      roles: ["editor"],
    });
    expect(await f.stored()).toMatchObject({ username: "two", roles: ["editor"] });
  });

  it("gives up with an error that says so while the account keeps changing", async () => {
    const f = await site();
    let round = 0;
    f.beforeWrites(() => f.db.updateOne(USERS, f.id, { roles: [`role-${(round += 1)}`] }));
    const refused = expectErr(await f.authn.updateUser(f.id, { username: "two" }), "TRANSIENT");
    expect(refused).toMatchObject({
      message: expect.stringContaining("kept changing") as unknown,
      hint: expect.stringContaining("again") as unknown,
    });
    expect(await f.stored()).toMatchObject({ username: "one" });
  });
});
