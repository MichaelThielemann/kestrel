import { describe, expect, it } from "vitest";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { createHash } from "node:crypto";
import {
  base32Decode,
  createMfaTotp,
  FACTORS,
  recoverFactor,
  RECOVERIES,
  totp,
  type CheckOrigin,
  type Config,
  type FindAccount,
} from "./impl.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ALICE: Identity = { id: "u-alice", claims: { username: "alice", roles: ["editor"] } };
const ROOT: Identity = { id: "u-root", claims: { username: "root", roles: ["admin"] } };
const BOB: Identity = { id: "u-bob", claims: { username: "bob", roles: ["editor"] } };
const DEVICE: CheckOrigin = { knownDevice: true, deviceId: "device-a" };

function config(enforce: Config["enforce"] = "all"): Config {
  return {
    issuer: "Example CMS",
    secretKey: KEY,
    enforce,
    recoveryCodes: 10,
    maxFailures: 10,
    lockSeconds: 900,
    requireEnrollmentCode: false,
  };
}

async function setup(enforce: Config["enforce"] = "all", authz?: Authz, db = createFakePersistence()) {
  let t = 1_800_000_000_000;
  const mfa = await createMfaTotp(config(enforce), db, () => t, authz);
  return {
    db,
    mfa,
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

type Env = Awaited<ReturnType<typeof setup>>;

const codeAt = (secret: string, at: number, offset = 0) => totp(base32Decode(secret), Math.floor(at / 30_000) + offset);

async function enroll(env: Env, identity: Identity = ALICE, origin?: CheckOrigin) {
  const started = expectOk(await env.mfa.startSetup(identity));
  const confirmed = expectOk(await env.mfa.check(identity, codeAt(started.secret, env.now()), origin));
  if (confirmed.kind !== "pass") throw new Error(`expected the code to pass, got ${confirmed.reason}`);
  return { secret: started.secret, uri: started.uri, recoveryCodes: confirmed.recoveryCodes ?? [] };
}

describe("mfa/totp codes", () => {
  it("computes the reference codes of the time-based one-time password standard", () => {
    const secret = Buffer.from("12345678901234567890");
    expect(totp(secret, Math.floor(59 / 30))).toBe("287082");
    expect(totp(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(totp(secret, Math.floor(2000000000 / 30))).toBe("279037");
  });

  it("refuses a secret key that is not 32 bytes", async () => {
    await expect(createMfaTotp({ ...config(), secretKey: "too-short" }, createFakePersistence())).rejects.toThrow(
      /32 bytes/,
    );
  });
});

describe("mfa/totp checks", () => {
  it("asks an account without a factor to set one up before it may sign in", async () => {
    const env = await setup();
    expect(expectOk(await env.mfa.check(ALICE, undefined))).toEqual({ kind: "refuse", reason: "setup-required" });
  });

  it("confirms a new factor with a code, hands out the recovery codes once, and keeps neither the seed nor a code in the clear", async () => {
    const env = await setup();
    const { secret, uri, recoveryCodes } = await enroll(env);
    expect(uri).toBe(
      `otpauth://totp/Example%20CMS:alice?secret=${secret}&issuer=Example%20CMS&algorithm=SHA1&digits=6&period=30`,
    );
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    const rows = JSON.stringify(expectOk(await env.db.findMany(FACTORS, {})).items);
    expect(rows).not.toContain(secret);
    for (const code of recoveryCodes) expect(rows).not.toContain(code.replace("-", ""));
  });

  it("wants a code once the factor is set up, refuses a wrong one, and accepts each code only once", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, undefined))).toEqual({ kind: "refuse", reason: "required" });
    const code = codeAt(secret, env.now());
    expect(expectOk(await env.mfa.check(ALICE, code === "000000" ? "111111" : "000000"))).toEqual({
      kind: "refuse",
      reason: "wrong",
    });
    expect(expectOk(await env.mfa.check(ALICE, code))).toEqual({ kind: "pass" });
    expect(expectOk(await env.mfa.check(ALICE, code))).toEqual({ kind: "refuse", reason: "wrong" });
  });

  it("accepts the code of a neighbouring time step, but not two steps away", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    env.advance(90_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now(), -2)))).toEqual({
      kind: "refuse",
      reason: "wrong",
    });
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now(), 1)))).toEqual({ kind: "pass" });
  });

  it("accepts a time-based code typed with spaces or a hyphen between its digits, and does not count it as a wrong code", async () => {
    const env = await setup();
    const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)}`;
    const started = expectOk(await env.mfa.startSetup(ALICE));
    expect(expectOk(await env.mfa.check(ALICE, spaced(codeAt(started.secret, env.now()))))).toMatchObject({
      kind: "pass",
    });
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, spaced(codeAt(started.secret, env.now()))))).toEqual({ kind: "pass" });
    env.advance(30_000);
    const code = codeAt(started.secret, env.now());
    expect(expectOk(await env.mfa.check(ALICE, ` ${code.slice(0, 3)}-${code.slice(3)} `))).toEqual({ kind: "pass" });
    const [row] = expectOk(await env.db.findMany<{ id: string; failures: number }>(FACTORS, {})).items;
    expect(row?.failures).toBe(0);
  });

  it("accepts a recovery code once, in any spelling", async () => {
    const env = await setup();
    const { recoveryCodes } = await enroll(env);
    const first = recoveryCodes[0] ?? "";
    expect(expectOk(await env.mfa.check(ALICE, first.toLowerCase().replace("-", " ")))).toEqual({ kind: "pass" });
    expect(expectOk(await env.mfa.check(ALICE, first))).toEqual({ kind: "refuse", reason: "wrong" });
  });

  it("starts a setup only for an account without a confirmed factor", async () => {
    const env = await setup();
    await enroll(env);
    expectErr(await env.mfa.startSetup(ALICE), "CONFLICT");
  });

  it("forgets a reset factor, so the account has to set up a new one, and only with the one-time enrollment code the reset issued", async () => {
    const env = await setup();
    await enroll(env);
    const { enrollmentCode } = expectOk(await env.mfa.reset(ALICE.id));
    expect(enrollmentCode).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){4}$/);
    expect(JSON.stringify(expectOk(await env.db.findMany(FACTORS, {})).items)).not.toContain(
      enrollmentCode.replaceAll("-", ""),
    );
    expect(expectOk(await env.mfa.check(ALICE, undefined))).toEqual({ kind: "refuse", reason: "setup-required" });
    expect(expectErr(await env.mfa.startSetup(ALICE), "ENROLLMENT_CODE_REQUIRED").details).toEqual({
      enrollmentCodeGiven: false,
    });
    expect(expectErr(await env.mfa.startSetup(ALICE, "  "), "ENROLLMENT_CODE_REQUIRED").details).toEqual({
      enrollmentCodeGiven: false,
    });
    expect(
      expectErr(await env.mfa.startSetup(ALICE, "AAAAA-AAAAA-AAAAA-AAAAA-AAAAA"), "ENROLLMENT_CODE_REQUIRED").details,
    ).toEqual({ enrollmentCodeGiven: true });
    const started = expectOk(await env.mfa.startSetup(ALICE, enrollmentCode.toLowerCase()));
    expectErr(await env.mfa.startSetup(ALICE), "ENROLLMENT_CODE_REQUIRED");
    expect(expectOk(await env.mfa.check(ALICE, codeAt(started.secret, env.now()))).kind).toBe("pass");
  });

  it("with requireEnrollmentCode, lets the first account set up by password alone and asks every later one for a code an administrator issued", async () => {
    const env = await setup();
    const strict = await createMfaTotp({ ...config(), requireEnrollmentCode: true }, env.db, env.now);
    const first = expectOk(await strict.startSetup(ALICE));
    expect(expectOk(await strict.check(ALICE, codeAt(first.secret, env.now()))).kind).toBe("pass");
    expectErr(await strict.startSetup(ROOT), "ENROLLMENT_CODE_REQUIRED");
    const { enrollmentCode } = expectOk(await strict.reset(ROOT.id));
    expectOk(await strict.startSetup(ROOT, enrollmentCode));
  });

  it("counts every wrong code of a parallel wave, so no more than maxFailures of them are checked before the lock", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    const wave = await Promise.all(
      Array.from({ length: 60 }, (_, i) => env.mfa.check(ALICE, String(i).padStart(6, "0"))),
    );
    const answers = wave.map((result) => expectOk(result));
    expect(answers.filter((answer) => answer.kind === "refuse" && answer.reason === "wrong")).toHaveLength(10);
    expect(answers.filter((answer) => answer.kind === "refuse" && answer.reason === "locked")).toHaveLength(50);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now(), 1))).kind).toBe("refuse");
  });

  it("answers a wrong code, not an error, when the secret key no longer opens a stored factor", async () => {
    const env = await setup();
    const { secret, recoveryCodes } = await enroll(env);
    const other = await createMfaTotp({ ...config(), secretKey: "f".repeat(64) }, env.db, env.now);
    expect(expectOk(await other.check(ALICE, codeAt(secret, env.now(), 1)))).toEqual({
      kind: "refuse",
      reason: "wrong",
    });
    expect(expectOk(await other.check(ALICE, recoveryCodes[0]))).toEqual({ kind: "refuse", reason: "wrong" });
    expect(expectOk(await other.check(BOB, undefined))).toEqual({ kind: "refuse", reason: "setup-required" });
  });

  it("keeps factors working across a key rotation and seals a secret under the new key once its code passes", async () => {
    const env = await setup();
    const { secret, recoveryCodes } = await enroll(env);
    const rotated = await createMfaTotp(
      { ...config(), secretKey: "f".repeat(64), previousSecretKeys: [KEY] },
      env.db,
      env.now,
    );
    expect(expectOk(await rotated.check(ALICE, recoveryCodes[0])).kind).toBe("pass");
    env.advance(30_000);
    expect(expectOk(await rotated.check(ALICE, codeAt(secret, env.now()))).kind).toBe("pass");
    const onlyNew = await createMfaTotp({ ...config(), secretKey: "f".repeat(64) }, env.db, env.now);
    env.advance(30_000);
    expect(expectOk(await onlyNew.check(ALICE, codeAt(secret, env.now()))).kind).toBe("pass");
  });

  it("forgets every trace of a deleted user", async () => {
    const env = await setup();
    await enroll(env);
    expectOk(await env.mfa.forget(ALICE.id));
    expect(expectOk(await env.db.count(FACTORS, {}))).toBe(0);
  });

  it("lets an account without a factor through when none is required", async () => {
    const env = await setup("none");
    expect(expectOk(await env.mfa.check(ALICE, undefined))).toEqual({ kind: "pass" });
  });

  it("requires the factor only of accounts holding a listed permission", async () => {
    const authz: Authz = {
      async can(identity, permission) {
        return ok(
          permission === "users.manage" &&
            Array.isArray(identity.claims.roles) &&
            identity.claims.roles.includes("admin"),
        );
      },
    };
    const env = await setup({ permissions: ["users.manage"] }, authz);
    expect(expectOk(await env.mfa.check(ALICE, undefined))).toEqual({ kind: "pass" });
    expect(expectOk(await env.mfa.check(ROOT, undefined))).toEqual({ kind: "refuse", reason: "setup-required" });
  });

  it("names the users with a factor", async () => {
    const env = await setup();
    await enroll(env);
    expectOk(await env.mfa.startSetup(ROOT));
    expect([...expectOk(await env.mfa.usersWithFactor())]).toEqual([ALICE.id]);
  });

  it("names the second-factor state of every user with a factor row: confirmed, pending after a setup or a reset, none once cleared", async () => {
    const env = await setup();
    const carol: Identity = { id: "u-carol", claims: { username: "carol" } };
    await enroll(env);
    expectOk(await env.mfa.startSetup(ROOT));
    expectOk(await env.mfa.reset(BOB.id));
    await enroll(env, carol);
    expectOk(
      await env.db.updateMany(FACTORS, { userId: carol.id }, { secret: "", confirmed: false, enrollment: null }),
    );
    await enroll(env, { id: "u-dave", claims: {} });
    expectOk(await env.mfa.forget("u-dave"));
    expect(Object.fromEntries(expectOk(await env.mfa.factorStates()))).toEqual({
      [ALICE.id]: "confirmed",
      [ROOT.id]: "pending",
      [BOB.id]: "pending",
      [carol.id]: "none",
    });
    expect([...expectOk(await env.mfa.usersWithFactor())]).toEqual([ALICE.id]);
  });

  it("hands out recovery codes of at least 112 bits and keeps them only as keyed digests", async () => {
    const env = await setup();
    const { recoveryCodes } = await enroll(env);
    for (const code of recoveryCodes) expect(code).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){4}$/);
    const rows = JSON.stringify(expectOk(await env.db.findMany(FACTORS, {})).items);
    for (const code of recoveryCodes)
      expect(rows).not.toContain(createHash("sha256").update(code.replaceAll("-", "")).digest("hex"));
  });

  it("locks the factor after ten wrong codes in a row, for longer each time, and lets the right code in again afterwards", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expect(expectOk(await env.mfa.check(ALICE, wrong()))).toEqual({ kind: "refuse", reason: "wrong" });
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toEqual({
      kind: "refuse",
      reason: "locked",
      retryAfterSeconds: 870,
    });
    env.advance(870_000);
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong()));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toMatchObject({
      kind: "refuse",
      reason: "locked",
      retryAfterSeconds: 1770,
    });
    env.advance(1_770_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toEqual({ kind: "pass" });
    for (let i = 0; i < 9; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong()));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toEqual({ kind: "pass" });
  });

  it("lets the right code from a known device in while unknown devices have locked the factor, and leaves that lock in place", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong()));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({ kind: "pass" });
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
  });

  it("does not count the wrong codes of a known device against the factor, and still accepts each code only once there", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 30; i++) {
      env.advance(30_000);
      expect(expectOk(await env.mfa.check(ALICE, wrong(), DEVICE))).toEqual({ kind: "refuse", reason: "wrong" });
    }
    env.advance(30_000);
    const code = codeAt(secret, env.now());
    expect(expectOk(await env.mfa.check(ALICE, code))).toEqual({ kind: "pass" });
    expect(expectOk(await env.mfa.check(ALICE, code, DEVICE))).toEqual({ kind: "refuse", reason: "wrong" });
  });

  it("locks the path of known devices for a day after five times maxFailures wrong codes from them, and lets unknown devices in meanwhile", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 50; i++) {
      env.advance(30_000);
      expect(expectOk(await env.mfa.check(ALICE, wrong(), DEVICE))).toEqual({ kind: "refuse", reason: "wrong" });
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({
      kind: "refuse",
      reason: "locked",
      retryAfterSeconds: 86_370,
    });
    const again = await createMfaTotp(config(), env.db, env.now);
    expect(expectOk(await again.check(ALICE, codeAt(secret, env.now()), DEVICE))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toEqual({ kind: "pass" });
    env.advance(86_370_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({ kind: "pass" });
  });

  it("counts every wrong code of a parallel wave from known devices, so no more than the known-device limit of them are checked", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const strict = await createMfaTotp(
      { ...config(), knownDeviceMaxFailures: 20, knownDeviceLockSeconds: 3600 },
      env.db,
      env.now,
    );
    const wave = await Promise.all(
      Array.from({ length: 60 }, (_, i) => strict.check(ALICE, String(i).padStart(6, "0"), DEVICE)),
    );
    const answers = wave.map((result) => expectOk(result));
    expect(answers.filter((answer) => answer.kind === "refuse" && answer.reason === "wrong")).toHaveLength(20);
    expect(answers.filter((answer) => answer.kind === "refuse" && answer.reason === "locked")).toHaveLength(40);
    expect(expectOk(await strict.check(ALICE, codeAt(secret, env.now(), 1), DEVICE))).toEqual({
      kind: "refuse",
      reason: "locked",
      retryAfterSeconds: 3600,
    });
  });

  it("clears the known-device count with a right code from a known device", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 49; i++) {
        env.advance(30_000);
        expectOk(await env.mfa.check(ALICE, wrong(), DEVICE));
      }
      env.advance(30_000);
      expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({ kind: "pass" });
    }
  });

  it("treats a device as known only once it passed a check of this factor with its id", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({ kind: "pass" });
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong(), { knownDevice: true, deviceId: "device-b" }));
    }
    env.advance(30_000);
    const code = codeAt(secret, env.now());
    expect(expectOk(await env.mfa.check(ALICE, code, { knownDevice: true, deviceId: "device-b" }))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(expectOk(await env.mfa.check(ALICE, code, { knownDevice: true }))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(expectOk(await env.mfa.check(ALICE, code, { deviceId: "device-a" }))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(expectOk(await env.mfa.check(ALICE, code, DEVICE))).toEqual({ kind: "pass" });
  });

  it("locks only the known devices' path when a listed device sends too many wrong codes", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 50; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong(), DEVICE));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(
      expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), { knownDevice: true, deviceId: "device-b" })),
    ).toEqual({ kind: "pass" });
  });

  it("doubles the lock of the known devices' path with each repeat and starts again after a correct code", async () => {
    const env = await setup();
    const { secret } = await enroll(env, ALICE, DEVICE);
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    const DAY = 86_400_000;
    const lockWithWrongCodes = async (): Promise<void> => {
      for (let i = 0; i < 50; i++) {
        env.advance(30_000);
        expectOk(await env.mfa.check(ALICE, wrong(), DEVICE));
      }
    };
    await lockWithWrongCodes();
    env.advance(DAY + 60_000);
    await lockWithWrongCodes();
    env.advance(DAY * 1.5);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    env.advance(DAY * 0.7);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({ kind: "pass" });
    await lockWithWrongCodes();
    env.advance(DAY * 1.2);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), DEVICE))).toEqual({ kind: "pass" });
  });

  it("forgets the known devices with a reset, so a device listed before counts as unknown for the new factor", async () => {
    const env = await setup();
    await enroll(env, ALICE, DEVICE);
    const { enrollmentCode } = expectOk(await env.mfa.reset(ALICE.id));
    const started = expectOk(await env.mfa.startSetup(ALICE, enrollmentCode));
    expect(expectOk(await env.mfa.check(ALICE, codeAt(started.secret, env.now()))).kind).toBe("pass");
    const wrong = () => (codeAt(started.secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong()));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(started.secret, env.now()), DEVICE))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
  });

  it("keeps treating every device with a valid cookie as known for a factor stored without the device list, until its next reset", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    expectOk(
      await env.db.updateMany(
        FACTORS,
        { userId: ALICE.id },
        { devices: null, knownFailures: null, knownLocks: null, knownLockedUntil: null },
      ),
    );
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong()));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now())))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(
      expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), { knownDevice: true, deviceId: "device-b" })),
    ).toEqual({ kind: "pass" });
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), { knownDevice: true }))).toEqual({
      kind: "pass",
    });
    const [row] = expectOk(await env.db.findMany<{ id: string; devices: unknown }>(FACTORS, {})).items;
    expect(row?.devices).toBeNull();
  });

  it("keeps at most twenty known devices per factor and drops the one that passed longest ago", async () => {
    const env = await setup();
    const { secret } = await enroll(env);
    const device = (n: number): CheckOrigin => ({ knownDevice: true, deviceId: `device-${n}` });
    for (let n = 0; n < 25; n++) {
      env.advance(30_000);
      expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), device(n)))).toEqual({ kind: "pass" });
    }
    const [row] = expectOk(await env.db.findMany<{ id: string; devices: string[] }>(FACTORS, {})).items;
    expect(row?.devices).toEqual(Array.from({ length: 20 }, (_, i) => `device-${i + 5}`));
    const wrong = () => (codeAt(secret, env.now()) === "000000" ? "111111" : "000000");
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, wrong()));
    }
    env.advance(30_000);
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), device(4)))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    expect(expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()), device(5)))).toEqual({ kind: "pass" });
  });

  it("keeps the count across a restart", async () => {
    const db = createFakePersistence();
    const env = await setup("all", undefined, db);
    const { secret } = await enroll(env);
    for (let i = 0; i < 10; i++) {
      env.advance(30_000);
      expectOk(await env.mfa.check(ALICE, codeAt(secret, env.now()) === "000000" ? "111111" : "000000"));
    }
    const again = await createMfaTotp(config(), db, env.now);
    expect(expectOk(await again.check(ALICE, codeAt(secret, env.now())))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
  });

  it("lets one of two concurrent checks with the same code pass, and one recovery code sign in once", async () => {
    const env = await setup();
    const { secret, recoveryCodes } = await enroll(env);
    env.advance(30_000);
    const code = codeAt(secret, env.now());
    const both = await Promise.all([env.mfa.check(ALICE, code), env.mfa.check(ALICE, code)]);
    expect(both.map((r) => expectOk(r).kind).sort()).toEqual(["pass", "refuse"]);
    const recovery = recoveryCodes[0] ?? "";
    const twice = await Promise.all([env.mfa.check(ALICE, recovery), env.mfa.check(ALICE, recovery)]);
    expect(twice.map((r) => expectOk(r).kind).sort()).toEqual(["pass", "refuse"]);
  });
});

describe("mfa/totp recovery at boot", () => {
  const accounts: Record<string, string> = { alice: ALICE.id, root: ROOT.id };
  const findAccount: FindAccount = async (username) => ok(accounts[username] ?? null);
  const recovery = { username: "alice", passwordHash: hashPassword("a replacement password") };

  function recordingLogger(): Logger & {
    warnings: Array<{ message: string; data?: Record<string, unknown> }>;
    infos: string[];
  } {
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const infos: string[] = [];
    return {
      warnings,
      infos,
      step() {},
      info: (message) => void infos.push(message),
      warn: (message, data) => void warnings.push(data === undefined ? { message } : { message, data }),
      error() {},
    };
  }

  async function lockedOut(requireEnrollmentCode = false) {
    const db = createFakePersistence();
    let t = 1_800_000_000_000;
    const mfa = await createMfaTotp({ ...config(), requireEnrollmentCode }, db, () => t);
    const env = {
      db,
      mfa,
      advance: (ms: number) => {
        t += ms;
      },
      now: () => t,
    };
    const rootSetup = expectOk(await mfa.startSetup(ROOT));
    const factor = await enroll(env);
    expect(expectOk(await mfa.check(ROOT, codeAt(rootSetup.secret, env.now())))).toMatchObject({ kind: "pass" });
    env.advance(30_000);
    for (let i = 0; i < 10; i++) expectOk(await mfa.check(ALICE, "000000"));
    expect(expectOk(await mfa.check(ALICE, codeAt(factor.secret, env.now())))).toMatchObject({
      kind: "refuse",
      reason: "locked",
    });
    return { ...env, factor, restart: () => createMfaTotp({ ...config(), requireEnrollmentCode }, db, () => t) };
  }

  it("removes the factor and its lock, so the account sets up a new one without an enrollment code while another account has one", async () => {
    const env = await lockedOut(true);
    const logger = recordingLogger();
    const mfa = await env.restart();
    await recoverFactor(env.db, recovery, findAccount, logger, env.now);
    expect(expectOk(await mfa.check(ALICE, codeAt(env.factor.secret, env.now())))).toEqual({
      kind: "refuse",
      reason: "setup-required",
    });
    expect(expectOk(await mfa.factorStates()).get(ALICE.id)).toBe("none");
    expect(expectOk(await mfa.usersWithFactor())).toEqual(new Set([ROOT.id]));
    await enroll({ ...env, mfa });
    expect(logger.warnings).toEqual([
      {
        message:
          'mfa/totp: recovery removed the second factor of account "alice"; it sets up a new one at its next sign-in',
        data: { userId: ALICE.id },
      },
    ]);
    expect(JSON.stringify(logger.warnings)).not.toContain(recovery.passwordHash);
  });

  it("a restart with the same value keeps the factor set up since", async () => {
    const env = await lockedOut();
    const mfa = await env.restart();
    await recoverFactor(env.db, recovery, findAccount, recordingLogger(), env.now);
    const renewed = await enroll({ ...env, mfa });

    const logger = recordingLogger();
    const restarted = await env.restart();
    await recoverFactor(env.db, recovery, findAccount, logger, env.now);
    expect(expectOk(await restarted.usersWithFactor())).toEqual(new Set([ALICE.id, ROOT.id]));
    env.advance(30_000);
    expect(expectOk(await restarted.check(ALICE, codeAt(renewed.secret, env.now())))).toEqual({ kind: "pass" });
    expect(logger.warnings).toEqual([]);
    expect(logger.infos).toHaveLength(1);
    expect(logger.infos[0]).toMatch(
      /^mfa\/totp: recovery for account "alice" was applied at \d{4}-\d\d-\d\dT.*; it applies again only with another passwordHash$/,
    );
    expect(expectOk(await env.db.count(RECOVERIES, {}))).toBe(1);
  });

  it("applies again with another value", async () => {
    const env = await lockedOut();
    const mfa = await env.restart();
    await recoverFactor(env.db, recovery, findAccount, recordingLogger(), env.now);
    await enroll({ ...env, mfa });
    await recoverFactor(
      env.db,
      { ...recovery, passwordHash: hashPassword("a third password") },
      findAccount,
      recordingLogger(),
      env.now,
    );
    expect(expectOk(await mfa.usersWithFactor())).toEqual(new Set([ROOT.id]));
  });

  it("changes nothing and remembers nothing for a name no account has", async () => {
    const env = await lockedOut();
    const logger = recordingLogger();
    await recoverFactor(env.db, { ...recovery, username: "Alice" }, findAccount, logger, env.now);
    expect(logger.warnings[0]?.message).toBe(
      'mfa/totp: recovery names no account "Alice" (names match as stored, letter case included); nothing was changed',
    );
    expect(expectOk(await env.mfa.usersWithFactor())).toEqual(new Set([ALICE.id, ROOT.id]));
    expect(expectOk(await env.db.count(RECOVERIES, {}))).toBe(0);
  });

  it("looks the account up trimmed and in NFC, and leaves an empty factor for an account that had none", async () => {
    const db = createFakePersistence();
    const mfa = await createMfaTotp(config(), db);
    const logger = recordingLogger();
    const asked: string[] = [];
    await recoverFactor(
      db,
      { ...recovery, username: " alice " },
      async (username) => {
        asked.push(username);
        return ok(ALICE.id);
      },
      logger,
    );
    expect(asked).toEqual(["alice"]);
    expect(logger.warnings[0]?.message).toBe(
      'mfa/totp: recovery found no second factor for account "alice"; it sets up a new one at its next sign-in',
    );
    expect(expectOk(await mfa.factorStates())).toEqual(new Map([[ALICE.id, "none"]]));
  });

  it("looks a name with a control character up as it is written first, then without it", async () => {
    const asked: string[] = [];
    const db = createFakePersistence();
    const mfa = await createMfaTotp(config(), db);
    await recoverFactor(
      db,
      { ...recovery, username: "al\u0007ice " },
      async (username) => {
        asked.push(username);
        return ok(username === "alice" ? ALICE.id : null);
      },
      recordingLogger(),
    );
    expect(asked).toEqual(["al\u0007ice", "alice"]);
    expect(expectOk(await mfa.factorStates())).toEqual(new Map([[ALICE.id, "none"]]));
  });

  it("checks the hash like the authn module: one that is not a scrypt hash stops the start, one that checks no password changes nothing", async () => {
    const env = await lockedOut();
    await expect(
      recoverFactor(env.db, { ...recovery, passwordHash: "the new password" }, findAccount, recordingLogger(), env.now),
    ).rejects.toThrow(/^mfa\/totp: passwordHash must look like .*recovery: not a scrypt hash$/);
    const logger = recordingLogger();
    await recoverFactor(env.db, { ...recovery, passwordHash: "scrypt$zz$zz" }, findAccount, logger, env.now);
    expect(logger.warnings[0]?.message).toMatch(
      /^mfa\/totp: recovery.passwordHash checks no password \(.*\); nothing was changed; set it again with hashPassword\(\)$/,
    );
    expect(expectOk(await env.mfa.usersWithFactor())).toEqual(new Set([ALICE.id, ROOT.id]));
    expect(expectOk(await env.db.count(RECOVERIES, {}))).toBe(0);
  });

  it("stops the start when the accounts cannot be read", async () => {
    const db = createFakePersistence();
    await createMfaTotp(config(), db);
    await expect(
      recoverFactor(db, recovery, async () => err(failure("TRANSIENT", "the database is busy")), recordingLogger()),
    ).rejects.toThrow("mfa/totp: setup failed: the database is busy");
  });
});
