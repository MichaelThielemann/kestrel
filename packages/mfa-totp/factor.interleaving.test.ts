import { describe, expect, it } from "vitest";
import authnMulti from "@michaelthielemann/kestrel-authn-multi";
import { createAuthnMulti, type AuthnMulti } from "@michaelthielemann/kestrel-authn-multi/impl";
import { AUTHN, type Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { countGateCalls, patchGate, runWithGapAt } from "../../test-fixtures/interleave.ts";
import { base32Decode, createMfaTotp, FACTORS, totp, type Config, type MfaTotp } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const ALICE: Identity = { id: "u-alice", claims: { username: "alice", roles: ["editor"] } };
const CONFIG: Config = {
  issuer: "Example CMS",
  secretKey: "0123456789abcdef".repeat(4),
  enforce: "all",
  recoveryCodes: 10,
  maxFailures: 10,
  lockSeconds: 900,
  requireEnrollmentCode: false,
};
const METHODS = ["createOne", "findOne", "findMany", "updateOne", "updateMany", "deleteOne", "deleteMany"] as const;
const START = 1_800_000_000_000;

interface Site {
  db: Persistence;
  paused: MfaTotp;
  other: MfaTotp;
  wait: (ms: number) => void;
  codeFor: (secret: string) => string;
}

async function site(): Promise<Site> {
  let at = START;
  const db = createFakePersistence();
  const gated: Persistence = { ...db };
  patchGate(gated, METHODS);
  return {
    db,
    paused: await createMfaTotp(CONFIG, gated, () => at),
    other: await createMfaTotp(CONFIG, db, () => at),
    wait: (ms) => void (at += ms),
    codeFor: (secret) => totp(base32Decode(secret), Math.floor(at / 30_000)),
  };
}

async function confirmed({ other, codeFor, wait }: Site): Promise<{ secret: string; recoveryCodes: string[] }> {
  const { secret } = expectOk(await other.startSetup(ALICE));
  const passed = expectOk(await other.check(ALICE, codeFor(secret)));
  wait(60_000);
  return { secret, recoveryCodes: (passed.kind === "pass" ? passed.recoveryCodes : undefined) ?? [] };
}

async function inEveryPause<P>(
  prepare: (at: Site) => Promise<P>,
  target: (at: Site, made: P) => Promise<unknown>,
  between: (at: Site, made: P) => Promise<unknown>,
  check: (at: Site, made: P, pause: number) => Promise<void>,
): Promise<void> {
  const alone = await site();
  const first = await prepare(alone);
  const pauses = await countGateCalls(async () => void (await target(alone, first)));
  for (let pause = 0; pause <= pauses; pause += 1) {
    const at = await site();
    const made = await prepare(at);
    await runWithGapAt(
      pause,
      async () => void (await target(at, made)),
      async () => void (await between(at, made)),
    );
    await check(at, made, pause);
  }
}

describe("a setup of a second factor", () => {
  it("does not replace the one its owner confirms meanwhile", async () => {
    const at = await site();
    const { secret } = expectOk(await at.other.startSetup(ALICE));
    let recoveryCodes: string[] | undefined;
    await runWithGapAt(
      1,
      async () => void expectErr(await at.paused.startSetup(ALICE), "CONFLICT"),
      async () => {
        const passed = expectOk(await at.other.check(ALICE, at.codeFor(secret)));
        recoveryCodes = passed.kind === "pass" ? passed.recoveryCodes : undefined;
      },
    );
    at.wait(60_000);
    expect(expectOk(await at.other.check(ALICE, at.codeFor(secret)))).toEqual({ kind: "pass" });
    expect(expectOk(await at.other.check(ALICE, recoveryCodes?.[0]))).toEqual({ kind: "pass" });
  });

  it("is not confirmed by the code of the one it replaces", async () => {
    const at = await site();
    const first = expectOk(await at.other.startSetup(ALICE));
    let writes = () => {};
    let goOn = () => {};
    const writing = new Promise<void>((resolve) => (writes = resolve));
    const released = new Promise<void>((resolve) => (goOn = resolve));
    const held: Persistence = { ...at.db };
    held.updateOne = async (...args) => (writes(), await released, at.db.updateOne(...args));
    held.updateMany = async (...args) => (writes(), await released, at.db.updateMany(...args));
    const replacing = (await createMfaTotp(CONFIG, held, () => START)).startSetup(ALICE);
    await writing;
    let answer: Awaited<ReturnType<MfaTotp["check"]>> | undefined;
    await runWithGapAt(
      2,
      async () => void (answer = await at.paused.check(ALICE, at.codeFor(first.secret))),
      async () => (goOn(), void expectOk(await replacing)),
    );
    expect(answer).toMatchObject({ value: { kind: "refuse", reason: "wrong" } });
    expect(expectOk(await at.other.factorStates()).get(ALICE.id)).toBe("pending");
    expect(expectOk(await at.other.check(ALICE, at.codeFor(expectOk(await replacing).secret)))).toMatchObject({
      kind: "pass",
      recoveryCodes: expect.any(Array) as unknown,
    });
  });

  it("without the enrollment code sets nothing up when an administrator resets the factor meanwhile", async () => {
    for (const prepare of [async () => undefined, async ({ other }: Site) => expectOk(await other.startSetup(ALICE))]) {
      let enrollmentCode = "";
      await inEveryPause(
        prepare,
        ({ paused }) => paused.startSetup(ALICE),
        async ({ other }) => ({ enrollmentCode } = expectOk(await other.reset(ALICE.id))),
        async ({ other }) => {
          expectErr(await other.startSetup(ALICE), "ENROLLMENT_CODE_REQUIRED");
          expectOk(await other.startSetup(ALICE, enrollmentCode));
        },
      );
    }
  });
});

describe("a reset of a second factor", () => {
  it("holds against a setup without the enrollment code that starts meanwhile", async () => {
    for (const prepare of [async () => undefined, confirmed]) {
      let answer: Awaited<ReturnType<MfaTotp["reset"]>> | undefined;
      await inEveryPause(
        prepare,
        async ({ paused }) => (answer = await paused.reset(ALICE.id)),
        ({ other }) => other.startSetup(ALICE),
        async ({ db, other }) => {
          if (answer === undefined) throw new Error("the reset gave no answer");
          const { enrollmentCode } = expectOk(answer);
          expect(expectOk(await db.findMany(FACTORS, {})).items).toMatchObject([
            { userId: ALICE.id, secret: "", confirmed: false },
          ]);
          expectErr(await other.startSetup(ALICE), "ENROLLMENT_CODE_REQUIRED");
          expectOk(await other.startSetup(ALICE, enrollmentCode));
        },
      );
    }
  });

  it("lets neither a code nor a recovery code of the removed factor through any more, whenever its check began", async () => {
    for (const given of [
      ({ codeFor }: Site, { secret }: { secret: string }) => codeFor(secret),
      (_: Site, made: { recoveryCodes: string[] }) => made.recoveryCodes[0],
    ]) {
      await inEveryPause(
        confirmed,
        async (at, made) => at.paused.check(ALICE, given(at, made)),
        async ({ other }) => expectOk(await other.reset(ALICE.id)),
        async (at, made) => {
          expect(expectOk(await at.other.factorStates()).get(ALICE.id)).toBe("pending");
          expect(expectOk(await at.db.findMany(FACTORS, {})).items).toMatchObject([
            { secret: "", recovery: [], devices: [], failures: 0, locks: 0 },
          ]);
          expect(expectOk(await at.other.check(ALICE, given(at, made)))).toMatchObject({ kind: "refuse" });
        },
      );
    }
  });
});

describe("a sign-in with the old factor while an administrator resets it", () => {
  const PASSWORD = "long-enough";
  const login = definePipeline({ name: "login", steps: ["authn.login", "mfa.check"] });

  async function server(db: Persistence) {
    const authn = await createAuthnMulti(
      {
        identifier: "username",
        minPasswordLength: 8,
        sessionTtlSeconds: 3600,
        adminPermission: "manage",
        hashFormat: "scrypt",
      },
      db,
    );
    const providers = new Map<string, unknown>([
      [PERSISTENCE.name, db],
      [AUTHN.name, authn],
    ]);
    const mfa = await module.setup(configSchema.parse({ secretKey: CONFIG.secretKey }), {
      get: <T>(contract: Contract<T>): T => boundaryCast<T>(providers.get(contract.name), "host"),
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    });
    return {
      authn,
      options: {
        modules: [
          { module: authnMulti, instance: authn },
          { module, instance: mfa },
        ],
      },
    };
  }

  async function twoServers() {
    const db = createFakePersistence();
    const gated: Persistence = { ...db };
    patchGate(gated, METHODS);
    const [first, second] = [await server(gated), await server(db)];
    const { id } = expectOk(await second.authn.createUser({ username: "alice", password: PASSWORD }));
    const factors = await createMfaTotp(CONFIG, db);
    const { secret } = expectOk(await factors.startSetup({ id, claims: {} }));
    const passed = expectOk(
      await factors.check({ id, claims: {} }, totp(base32Decode(secret), Math.floor(Date.now() / 30_000))),
    );
    return { first, second, id, code: (passed.kind === "pass" ? passed.recoveryCodes?.[0] : undefined) ?? "" };
  }
  type Servers = Awaited<ReturnType<typeof twoServers>>;

  const signIn = async (at: Servers, { options }: Servers["first"]) => {
    const { status, result } = await runPipeline(
      login,
      { body: { username: "alice", password: PASSWORD, code: at.code } },
      options,
    );
    return status === 200 ? boundaryCast<{ token: string }>(result, "json").token : undefined;
  };
  const resetOn = async ({ id }: Servers, { options }: Servers["first"], steps: string[]) => {
    const answer = await runPipeline(
      definePipeline({ name: "resetSecondFactor", steps }),
      { trigger: { kind: "cron", name: "test" }, params: { id } },
      options,
    );
    expect(answer).toMatchObject({
      status: 200,
      result: { ok: true, enrollmentCode: expect.stringMatching(/^[A-Z2-7-]{29}$/) as unknown },
    });
  };
  const isOpen = async (authn: AuthnMulti, token: string | undefined) =>
    token !== undefined && expectOk(await authn.resolve(token)) !== null;

  for (const steps of [["authn.endSessions", "mfa.reset"], ["mfa.reset"]]) {
    it(`leaves no session behind, whenever it falls into ${steps.join(" and ")}, and the answer holds the enrollment code`, async () => {
      const alone = await twoServers();
      const pauses = await countGateCalls(() => resetOn(alone, alone.first, steps));
      const signedIn: boolean[] = [];
      for (let pause = 0; pause <= pauses; pause += 1) {
        const at = await twoServers();
        let token: string | undefined;
        await runWithGapAt(
          pause,
          () => resetOn(at, at.first, steps),
          async () => void (token = await signIn(at, at.second)),
        );
        signedIn.push(token !== undefined);
        expect(await isOpen(at.second.authn, token), `pause ${pause}`).toBe(false);
      }
      expect(signedIn[0]).toBe(true);
      expect(signedIn.at(-1)).toBe(false);
    });
  }

  it("leaves none behind either when the whole reset falls into it", async () => {
    const alone = await twoServers();
    const pauses = await countGateCalls(async () => void (await signIn(alone, alone.first)));
    for (let pause = 0; pause <= pauses; pause += 1) {
      const at = await twoServers();
      let token: string | undefined;
      await runWithGapAt(
        pause,
        async () => void (token = await signIn(at, at.first)),
        () => resetOn(at, at.second, ["mfa.reset"]),
      );
      expect(await isOpen(at.second.authn, token), `pause ${pause}`).toBe(false);
    }
  });
});
