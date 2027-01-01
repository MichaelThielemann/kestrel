import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createPersistenceSqlite } from "../persistence-sqlite/impl.ts";
import type { WriteCheck } from "./account-write.ts";
import { createAuthnMulti, USERS, type User } from "./impl.ts";

const config = {
  identifier: "username",
  minPasswordLength: 8,
  sessionTtlSeconds: 100,
  adminPermission: "manage",
  hashFormat: "scrypt",
} as const;

type Call = "findOne" | "updateMany";

describe("a write of an account whose roles change while it is made, without an atomic group around it", () => {
  async function paused(db: Persistence) {
    const calls: string[] = [];
    let act: ((call: string) => Promise<unknown>) | undefined;
    const at = async (collection: string, call: Call): Promise<void> => {
      if (collection !== USERS || act === undefined) return;
      calls.push(call);
      await act(`${call} ${calls.filter((made) => made === call).length}`);
    };
    const watched: Persistence = {
      ...db,
      async findOne(...args) {
        await at(args[0], "findOne");
        return db.findOne(...args);
      },
      async updateMany(...args) {
        await at(args[0], "updateMany");
        return db.updateMany(...args);
      },
    };
    const authn = await createAuthnMulti(config, watched, Date.now);
    const { id } = expectOk(await authn.createUser({ username: "one", password: "long-enough", roles: ["member"] }));
    const stored = async () => expectOk(await db.findOne<User>(USERS, { id }));
    const expectedState = async () => expectOk(await authn.planImport({ id, username: "one", roles: [] })).accountState;
    return { authn, id, stored, expectedState, during: (run: typeof act) => (act = run) };
  }

  function inAnotherNotation() {
    const file = join(tempDir("kestrel-account-write-"), "site.db");
    const db = createPersistenceSqlite({ file });
    const raw = new DatabaseSync(file);
    onTestFinished(() => {
      raw.close();
      db.close();
    });
    const write = (id: string, roles: string) =>
      raw.prepare("UPDATE authn_users SET roles = ? WHERE id = ?").run(roles, id);
    return { db, write };
  }

  it.each(["held to a state", "held to none"])(
    "keeps roles that were taken away, given back and taken away again, %s",
    async (held) => {
      const db = createFakePersistence();
      const f = await paused(db);
      const options = held === "held to a state" ? { expectedState: await f.expectedState() } : undefined;
      const roles = new Map([
        ["updateMany 1", []],
        ["findOne 2", ["member"]],
        ["updateMany 2", []],
      ]);
      f.during(async (call) => {
        const next = roles.get(call);
        if (next !== undefined) expectOk(await db.updateOne<User>(USERS, f.id, { roles: next }));
      });
      const onlyAsMember: WriteCheck = async () =>
        (await f.stored())?.roles.includes("member") === true ? undefined : failure("FORBIDDEN", "beyond");
      const refused = await f.authn.updateUser(f.id, { roles: ["owner"] }, onlyAsMember, options);
      expect(expectErr(refused, options === undefined ? "FORBIDDEN" : "CONFLICT")).toBeDefined();
      expect(await f.stored()).toMatchObject({ roles: [] });
    },
  );

  it.each([1, 2])("keeps roles taken away right before write %i over ones stored in another notation", async (n) => {
    const { db, write } = inAnotherNotation();
    const f = await paused(db);
    write(f.id, '[ "member" ]');
    const expectedState = await f.expectedState();
    let writes = 0;
    f.during(async (call) => {
      if (call.startsWith("updateMany")) writes += 1;
      if (call === `updateMany ${n}`) write(f.id, "[ ]");
    });
    const answer = await f.authn.updateUser(f.id, { roles: ["owner"] }, undefined, { expectedState });
    if (writes >= n) {
      expect(expectErr(answer, "CONFLICT").details).toEqual({ reason: "account-changed" });
      expect(await f.stored()).toMatchObject({ roles: [] });
    } else expect(await f.stored()).toMatchObject({ roles: ["owner"] });
  });

  it.each([1, 2])(
    "does not deactivate over roles given right before write %i, stored in another notation",
    async (n) => {
      const { db, write } = inAnotherNotation();
      const f = await paused(db);
      write(f.id, '[ "member" ]');
      const expectedState = await f.expectedState();
      let writes = 0;
      f.during(async (call) => {
        if (call.startsWith("updateMany")) writes += 1;
        if (call === `updateMany ${n}`) write(f.id, '[ "owner" ]');
      });
      const answer = await f.authn.setActive(f.id, false, undefined, { expectedState });
      if (writes >= n) expect(expectErr(answer, "CONFLICT").details).toEqual({ reason: "account-changed" });
      expect(await f.stored()).toMatchObject({ active: writes >= n });
    },
  );

  it("is made over roles nobody changes, also in another notation", async () => {
    const { db, write } = inAnotherNotation();
    const f = await paused(db);
    for (const held of [true, false]) {
      write(f.id, '[ "member", "\\u0065ditor" ]');
      const options = held ? { expectedState: await f.expectedState() } : undefined;
      expect(expectOk(await f.authn.updateUser(f.id, { roles: ["owner"] }, undefined, options))).toMatchObject({
        roles: ["owner"],
      });
      write(f.id, '[ "member" ]');
      expectOk(await f.authn.setActive(f.id, !held, undefined));
      expect(await f.stored()).toMatchObject({ roles: ["member"], active: !held });
    }
  });
});
