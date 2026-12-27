import { afterEach, describe, expect, it } from "vitest";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createAuthnMulti, SESSIONS } from "./impl.ts";

const USER_INDEX = declaredIndexName(SESSIONS, ["userId"]);
const CONFIG = {
  identifier: "username" as const,
  minPasswordLength: 8,
  sessionTtlSeconds: 60,
  adminPermission: "users.manage",
};

let probe: PlanProbe;
afterEach(() => probe.stop());

async function signedIn() {
  probe = probePlans();
  const authn = await createAuthnMulti(CONFIG, probe.db);
  const alice = expectOk(await authn.createUser({ username: "alice", password: "secret-123" }));
  const bob = expectOk(await authn.createUser({ username: "bob", password: "secret-456" }));
  expectOk(await authn.login({ username: "alice", password: "secret-123" }));
  expectOk(await authn.login({ username: "bob", password: "secret-456" }));
  return { authn, alice, bob };
}

describe("authn/multi indexes", () => {
  it("ends the sessions of one user through the user index when the password is set", async () => {
    const { authn, alice } = await signedIn();
    expectOk(await authn.setPassword(alice.id, "another-secret"));
    for (const statement of probe.serving(SESSIONS, "DELETE", '"userId" = ?'))
      expect(statement.indexes).toContain(USER_INDEX);
  });

  it("ends the sessions of one user through the user index when the account is deleted", async () => {
    const { authn, bob } = await signedIn();
    expectOk(await authn.deleteUser(bob.id));
    for (const statement of probe.serving(SESSIONS, "DELETE", '"userId" = ?'))
      expect(statement.indexes).toContain(USER_INDEX);
  });
});
