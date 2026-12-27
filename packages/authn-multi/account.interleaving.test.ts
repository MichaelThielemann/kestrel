import { beforeAll, describe, expect, it } from "vitest";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { isErr } from "@michaelthielemann/kestrel-contracts/errors";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { hashPasswordAsync } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { countGateCalls, patchGate, runWithGapAt } from "../../test-fixtures/interleave.ts";
import { createAuthnMulti, SESSIONS, USERS, type AuthnMulti, type User } from "./impl.ts";
import module from "./module.ts";

const OLD = "the-old-password";
const NEXT = "chosen-by-the-user";
const ADMINS = "set-by-the-admin";
const METHODS = ["createOne", "findOne", "findMany", "updateOne", "updateMany", "deleteOne", "deleteMany"] as const;

let oldHash = "";
beforeAll(async () => {
  oldHash = await hashPasswordAsync(OLD, { format: "scrypt" });
});

interface Site {
  db: Persistence;
  paused: AuthnMulti;
  other: AuthnMulti;
  id: string;
  token: string;
}

async function site(hashFormat: "scrypt" | "scrypt2" = "scrypt"): Promise<Site> {
  const db = createFakePersistence();
  const gated: Persistence = { ...db };
  patchGate(gated, METHODS);
  const config = {
    identifier: "username",
    minPasswordLength: 8,
    sessionTtlSeconds: 100,
    adminPermission: "manage",
    hashFormat,
  } as const;
  const paused = await createAuthnMulti(config, gated);
  const other = await createAuthnMulti(config, db);
  const { id } = expectOk(
    await db.createOne<User>(USERS, {
      username: "one",
      usernameKey: "one",
      passwordHash: oldHash,
      roles: ["member"],
      active: true,
      createdAt: 0,
    }),
  );
  const session = expectOk(await other.login({ username: "one", password: OLD }));
  if (session === null) throw new Error("the user could not sign in");
  return { db, paused, other, id, token: session.token };
}

const opens = async ({ other }: Site, password: string): Promise<boolean> =>
  expectOk(await other.login({ username: "one", password })) !== null;
const sessionsOf = async ({ db }: Site): Promise<number> => expectOk(await db.findMany(SESSIONS, {})).items.length;

async function inEveryPause<T>(
  target: (at: Site) => Promise<T>,
  between: (at: Site) => Promise<unknown>,
  check: (at: Site, answer: T) => Promise<void>,
): Promise<T[]> {
  const alone = await site();
  const pauses = await countGateCalls(async () => void (await target(alone)));
  const answers: T[] = [];
  for (let pause = 0; pause <= pauses; pause += 1) {
    const at = await site();
    await runWithGapAt(
      pause,
      async () => void answers.push(await target(at)),
      async () => void (await between(at)),
    );
    const answer = answers.at(-1);
    if (answer === undefined) throw new Error("the paused call gave no answer");
    await check(at, answer);
  }
  return answers;
}

const code = (result: Awaited<ReturnType<AuthnMulti["changePassword"]>>): string =>
  isErr(result) ? result.error.code : "ok";

describe("a user who changes the password while an administrator sets it", () => {
  it("does not replace the one of the administrator, whenever that is stored, and is answered like one who knows a wrong password", async () => {
    const answers = await inEveryPause(
      ({ paused, id, token }) => paused.changePassword(id, OLD, NEXT, token),
      async ({ other, id }) => expectOk(await other.setPassword(id, ADMINS)),
      async (at, answer) => {
        expect([await opens(at, OLD), await opens(at, NEXT), await opens(at, ADMINS)]).toEqual([false, false, true]);
        expect(expectOk(await at.other.resolve(at.token))).toBeNull();
        if (isErr(answer)) expect(answer.error).toMatchObject({ code: "VALIDATION", details: { field: "current" } });
      },
    );
    expect(answers.map(code)).toEqual(["VALIDATION", "VALIDATION", ...answers.slice(2).map(() => "ok")]);
  });

  it("does not keep the administrator from setting it", async () => {
    const answers = await inEveryPause(
      ({ paused, id }) => paused.setPassword(id, ADMINS),
      async ({ other, id, token }) => void (await other.changePassword(id, OLD, NEXT, token)),
      async (at) => {
        expect([await opens(at, OLD), await opens(at, NEXT), await opens(at, ADMINS)]).toEqual([false, false, true]);
        expect(expectOk(await at.other.resolve(at.token))).toBeNull();
      },
    );
    expect(answers.map(code)).toEqual(answers.map(() => "ok"));
  });
});

describe("a user who changes the password", () => {
  it("changes nothing of an account that is deactivated meanwhile, and does not open it", async () => {
    const at = await site();
    let answer: Awaited<ReturnType<AuthnMulti["changePassword"]>> | undefined;
    await runWithGapAt(
      1,
      async () => void (answer = await at.paused.changePassword(at.id, OLD, NEXT, at.token)),
      async () => expectOk(await at.other.setActive(at.id, false)),
    );
    expect(answer).toMatchObject({ ok: false, error: { code: "UNAUTHENTICATED" } });
    expect(expectOk(await at.db.findOne<User>(USERS, { id: at.id }))).toMatchObject({
      active: false,
      passwordHash: oldHash,
    });
  });

  it("is signed out when the account is deleted meanwhile", async () => {
    const at = await site();
    let answer: Awaited<ReturnType<AuthnMulti["changePassword"]>> | undefined;
    await runWithGapAt(
      1,
      async () => void (answer = await at.paused.changePassword(at.id, OLD, NEXT, at.token)),
      async () => expectOk(await at.other.deleteUser(at.id)),
    );
    expect(answer).toMatchObject({ ok: false, error: { code: "UNAUTHENTICATED" } });
  });

  it("gets it although a sign-in stores the old one in a stronger form meanwhile", async () => {
    const at = await site("scrypt2");
    expectOk(await at.db.updateMany<User>(USERS, {}, { passwordHash: oldHash }));
    await runWithGapAt(
      1,
      async () => expectOk(await at.paused.changePassword(at.id, OLD, NEXT, at.token)),
      async () => {
        expect(await opens(at, OLD)).toBe(true);
        expect(expectOk(await at.db.findOne<User>(USERS, { id: at.id }))?.passwordHash).toMatch(/^scrypt2\$/);
      },
    );
    expect([await opens(at, OLD), await opens(at, NEXT)]).toEqual([false, true]);
  });

  it("twice at once gets the one that was stored first", async () => {
    const at = await site();
    await runWithGapAt(
      1,
      async () => void expectErr(await at.paused.changePassword(at.id, OLD, NEXT, at.token), "VALIDATION"),
      async () => expectOk(await at.other.changePassword(at.id, OLD, "the-other-choice", at.token)),
    );
    expect([await opens(at, NEXT), await opens(at, "the-other-choice")]).toEqual([false, true]);
  });
});

describe("a run without a caller that sets a password, as a mailed link starts it", () => {
  const redeemed = definePipeline({ name: "resetPassword", steps: ["authn.setPassword"] });
  const reset = ({ paused, id }: Site) =>
    runPipeline(
      redeemed,
      { trigger: { kind: "event", name: "password-reset" }, params: { id }, payload: { password: NEXT } },
      { modules: [{ module, instance: paused }] },
    );

  it("does not replace the one an administrator sets meanwhile", async () => {
    const at = await site();
    let answer: Awaited<ReturnType<typeof reset>> | undefined;
    await runWithGapAt(
      1,
      async () => void (answer = await reset(at)),
      async () => expectOk(await at.other.setPassword(at.id, ADMINS)),
    );
    expect(answer).toMatchObject({ status: 409, code: "CONFLICT" });
    expect([await opens(at, NEXT), await opens(at, ADMINS)]).toEqual([false, true]);
  });

  it("sets it otherwise, and does not activate an account that is deactivated meanwhile", async () => {
    const at = await site();
    let answer: Awaited<ReturnType<typeof reset>> | undefined;
    await runWithGapAt(
      1,
      async () => void (answer = await reset(at)),
      async () => expectOk(await at.other.setActive(at.id, false)),
    );
    expect(answer).toMatchObject({ status: 200 });
    expect(await opens(at, NEXT)).toBe(false);
    expectOk(await at.other.setActive(at.id, true));
    expect(await opens(at, NEXT)).toBe(true);
  });
});

describe("a sign-in on its way", () => {
  const signIn = ({ paused }: Site) => paused.login({ username: "one", password: OLD });
  const live = async (at: Site, answer: Awaited<ReturnType<typeof signIn>>): Promise<boolean> => {
    const session = expectOk(answer);
    return session !== null && expectOk(await at.other.resolve(session.token)) !== null;
  };

  it("leaves no session behind when the password is replaced meanwhile", async () => {
    for (const replace of [
      async ({ other, id }: Site) => expectOk(await other.setPassword(id, ADMINS)),
      async ({ other, id, token }: Site) => expectOk(await other.changePassword(id, OLD, NEXT, token)),
    ]) {
      await inEveryPause(signIn, replace, async (at, answer) => {
        expect(await live(at, answer)).toBe(false);
        expect(await sessionsOf(at)).toBeLessThanOrEqual(1);
      });
    }
  });

  it("leaves none that comes back to life with an account deactivated meanwhile", async () => {
    await inEveryPause(
      signIn,
      async ({ other, id }) => expectOk(await other.setActive(id, false)),
      async (at, answer) => {
        expectOk(await at.other.setActive(at.id, true));
        expect(await live(at, answer)).toBe(false);
        expect(await sessionsOf(at)).toBe(0);
      },
    );
  });

  it("answers the roles the account has when it opens", async () => {
    await inEveryPause(
      signIn,
      async ({ other, id }) => expectOk(await other.updateUser(id, { roles: ["owner"] })),
      async (at, answer) => {
        const session = expectOk(answer);
        if (await live(at, answer)) expect(session?.identity.claims.roles).toEqual(["owner"]);
      },
    );
  });

  it("opens beside another one that stores the password in a stronger form", async () => {
    for (let pause = 0; pause <= 4; pause += 1) {
      const at = await site("scrypt2");
      expectOk(await at.db.updateMany<User>(USERS, {}, { passwordHash: oldHash }));
      let answer: Awaited<ReturnType<typeof signIn>> | undefined;
      await runWithGapAt(
        pause,
        async () => void (answer = await signIn(at)),
        async () => expect(await opens(at, OLD)).toBe(true),
      );
      if (answer === undefined) throw new Error("no answer");
      expect(await live(at, answer)).toBe(true);
    }
  });
});
