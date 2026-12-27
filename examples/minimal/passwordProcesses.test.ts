import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAuthnMulti, SESSIONS } from "@michaelthielemann/kestrel-authn-multi/impl";
import { createPersistenceSqlite, type PersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const OLD = "the-old-password";
const NEXT = "chosen-by-the-user";
const ADMINS = "set-by-the-admin";

const stores: PersistenceSqlite[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

async function twoServers() {
  const file = join(tempDir("kestrel-passwords-"), "site.db");
  const open = async () => {
    const db = createPersistenceSqlite({ file });
    stores.push(db);
    return {
      db,
      authn: await createAuthnMulti(
        { identifier: "username", minPasswordLength: 8, sessionTtlSeconds: 100, adminPermission: "manage" },
        db,
      ),
    };
  };
  const [first, second] = [await open(), await open()];
  const { id } = expectOk(await first.authn.createUser({ username: "one", password: OLD }));
  const signIn = async (password: string) => expectOk(await second.authn.login({ username: "one", password }));
  return { first, second, id, signIn };
}

describe("two servers on one database", () => {
  it("keep the password an administrator sets on one while its user changes it on the other", async () => {
    const { first, second, id, signIn } = await twoServers();
    const own = await signIn(OLD);
    const [, set] = await Promise.all([
      first.authn.changePassword(id, OLD, NEXT, own?.token),
      second.authn.setPassword(id, ADMINS),
    ]);
    expectOk(set);
    expect([await signIn(OLD), await signIn(NEXT)]).toEqual([null, null]);
    expect(await signIn(ADMINS)).not.toBeNull();
    expect(expectOk(await first.authn.resolve(own?.token ?? ""))).toBeNull();
  });

  it("keep no session of a sign-in with a password that is replaced on the other one meanwhile", async () => {
    const { first, second, id } = await twoServers();
    const [, set] = await Promise.all([
      first.authn.login({ username: "one", password: OLD }),
      second.authn.setPassword(id, ADMINS),
    ]);
    expectOk(set);
    expect(expectOk(await first.db.findMany(SESSIONS, {})).items).toEqual([]);
  });
});
