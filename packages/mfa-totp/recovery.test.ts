import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boot as bootKestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import audit from "@michaelthielemann/kestrel-audit-persistence";
import authnMulti from "@michaelthielemann/kestrel-authn-multi";
import { hashPassword, verifyPassword } from "@michaelthielemann/kestrel-authn-multi/impl";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { base32Decode, totp } from "./impl.ts";
import module from "./module.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OLD_PASSWORD = "the owner's long password";
const NEW_PASSWORD = "a replacement password";
const SECOND_PASSWORD = "the second long password";
const STEP_MS = 30_000;
const MID_STEP = Math.floor(1_800_000_000_000 / STEP_MS) * STEP_MS + STEP_MS / 2;
const README = readFileSync(new URL("./README.md", import.meta.url), "utf8");
const SCRIPT = /```js\n(import \{ randomUUID \}[\s\S]*?)```/.exec(README)?.[1] ?? "";

let directory = "";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MID_STEP);
  directory = mkdtempSync(join(tmpdir(), "kestrel-recovery-"));
  writeFileSync(join(directory, "recover.mjs"), SCRIPT);
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

type Post = (pipeline: string, body: Record<string, unknown>, headers?: Record<string, string>) => Promise<{ status: number; code?: string; result?: unknown; details?: unknown }>;

async function bootInstance(requireEnrollmentCode: boolean) {
  const file = join(directory, "kestrel.db");
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file } },
        { use: "@michaelthielemann/kestrel-authn-multi", config: { bootstrap: { username: "owner", passwordHash: hashPassword(OLD_PASSWORD) } } },
        { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: KEY, enforce: "all", requireEnrollmentCode } },
        { use: "@michaelthielemann/kestrel-audit-persistence", config: {} },
      ],
      triggers: [],
      http: null,
    },
    modules: [persistence, authnMulti, module, audit],
    pipelines: [
      definePipeline({ name: "login", steps: ["authn.login", "mfa.check"] }),
      definePipeline({ name: "setup", steps: ["mfa.startSetup"] }),
      definePipeline({ name: "createUser", steps: ["authn.createUser"] }),
      definePipeline({ name: "whoami", steps: ["authn.requireUser", "authn.loadIdentity"] }),
    ],
    logger: silentLogger,
  });
  const post: Post = (pipeline, body, headers = {}) => kestrel.run(pipeline, { trigger: { kind: "http", name: `POST /${pipeline}` }, ip: "198.51.100.7", headers, body });
  return { kestrel, post, file };
}

function codesOf(secret: string) {
  const key = base32Decode(secret);
  const code = (offset: number) => totp(key, Math.floor(Date.now() / STEP_MS) + offset);
  const valid = [-1, 0, 1].map(code);
  return { code, wrong: () => ["000000", "111111"].find((candidate) => !valid.includes(candidate)) ?? "" };
}

async function startSetup(post: Post, username: string, password: string, enrollmentCode?: string) {
  const started = await post("setup", { username, password, ...(enrollmentCode === undefined ? {} : { enrollmentCode }) });
  expect(started.status).toBe(200);
  return codesOf(boundaryCast<{ secret: string }>(started.result, "json").secret);
}

async function confirm(post: Post, codes: ReturnType<typeof codesOf>, username: string, password: string, offset: number): Promise<{ code: (offset: number) => string; wrong: () => string; token: string }> {
  const confirmed = await post("login", { username, password, code: codes.code(offset) });
  expect(confirmed.status).toBe(200);
  return { ...codes, token: boundaryCast<{ token: string }>(confirmed.result, "json").token };
}

async function enroll(post: Post, username: string, password: string, offset: number) {
  return confirm(post, await startSetup(post, username, password), username, password, offset);
}

async function enrollTwo(post: Post) {
  expect((await post("createUser", { username: "second", password: SECOND_PASSWORD })).status).toBe(200);
  const owner = await startSetup(post, "owner", OLD_PASSWORD);
  const second = await startSetup(post, "second", SECOND_PASSWORD);
  const confirmedOwner = await confirm(post, owner, "owner", OLD_PASSWORD, -1);
  await confirm(post, second, "second", SECOND_PASSWORD, -1);
  return confirmedOwner;
}

function withEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
}

function runScript(file: string, userId: string | undefined, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const environment: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0] !== "FACTOR" && entry[0] !== "NEW_PASSWORD_HASH"));
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(directory, "recover.mjs"), file, ...(userId === undefined ? [] : [userId])], { env: { ...environment, ...withEnv(env) } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => void (stderr += chunk.toString()));
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function audited(file: string): Array<{ event: string; identityId: string | null; params: Record<string, string> }> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT "event", "identityId", "params" FROM audit_entries WHERE "params" LIKE \'%"via":"database"%\' ORDER BY "event"').all().map((row) => ({ event: String(row.event), identityId: row.identityId === null ? null : String(row.identityId), params: boundaryCast<Record<string, string>>(JSON.parse(String(row.params)), "json") }));
  } finally {
    db.close();
  }
}

async function ownerId(file: string): Promise<string> {
  const listing = await runScript(file, undefined, {});
  expect(listing.status).toBe(0);
  const line = listing.stdout.split("\n").find((entry) => entry.includes(" owner "));
  return line?.split(" ")[0] ?? "";
}

describe("recovering the only administrator against a running instance", () => {
  it("has the script in the README", () => {
    expect(SCRIPT).toContain("node:sqlite");
  });

  it("lists the accounts", async () => {
    const { kestrel, file } = await bootInstance(false);
    const listing = await runScript(file, undefined, {});
    expect(listing.status).toBe(0);
    expect(listing.stdout).toMatch(/^[0-9a-f-]{36} owner active \["?/);
    await kestrel.stop();
  });

  it("resets the factor and the password, ends the old session and lets the owner set up a new factor", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    const first = await enroll(post, "owner", OLD_PASSWORD, -1);
    expect((await post("whoami", {}, { authorization: `Bearer ${first.token}` })).status).toBe(200);
    const id = await ownerId(file);

    const hash = hashPassword(NEW_PASSWORD);
    const run = await runScript(file, id, { FACTOR: "delete", NEW_PASSWORD_HASH: hash });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);

    expect((await post("whoami", {}, { authorization: `Bearer ${first.token}` })).status).toBe(401);
    expect((await post("login", { username: "owner", password: OLD_PASSWORD, code: first.code(0) })).status).toBe(401);
    const noFactor = await post("login", { username: "owner", password: NEW_PASSWORD });
    expect(noFactor.status).toBe(401);
    expect(noFactor.code).toBe("SECOND_FACTOR_SETUP_REQUIRED");

    const second = await enroll(post, "owner", NEW_PASSWORD, 0);
    expect((await post("whoami", {}, { authorization: `Bearer ${second.token}` })).status).toBe(200);

    expect(audited(file)).toEqual([
      { event: "user.passwordSet", identityId: null, params: { id, via: "database" } },
      { event: "user.secondFactorReset", identityId: null, params: { id, via: "database" } },
    ]);
    await kestrel.stop();
  });

  it("resets only the password when the factor is intact", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    const first = await enroll(post, "owner", OLD_PASSWORD, -1);
    const run = await runScript(file, await ownerId(file), { NEW_PASSWORD_HASH: hashPassword(NEW_PASSWORD) });
    expect(run.status).toBe(0);
    expect((await post("login", { username: "owner", password: OLD_PASSWORD, code: first.code(0) })).status).toBe(401);
    expect((await post("login", { username: "owner", password: NEW_PASSWORD, code: first.code(1) })).status).toBe(200);
    await kestrel.stop();
  });

  it("lifts the lock of a factor after wrong codes and keeps the factor", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    const factor = await enroll(post, "owner", OLD_PASSWORD, -1);
    const wave = await Promise.all(Array.from({ length: 12 }, () => post("login", { username: "owner", password: OLD_PASSWORD, code: factor.wrong() })));
    expect(wave.some((result) => result.status === 429)).toBe(true);
    expect((await post("login", { username: "owner", password: OLD_PASSWORD, code: factor.code(0) })).status).toBe(429);

    const run = await runScript(file, await ownerId(file), { FACTOR: "unlock" });
    expect(run.status).toBe(0);
    expect((await post("login", { username: "owner", password: OLD_PASSWORD, code: factor.code(0) })).status).toBe(200);
    expect(audited(file).map((entry) => entry.event)).toEqual(["user.secondFactorUnlocked"]);
    await kestrel.stop();
  });

  it("lifts the lock of the known devices' path together with the factor's lock", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    await enroll(post, "owner", OLD_PASSWORD, -1);
    const writer = new DatabaseSync(file);
    writer.prepare('UPDATE mfa_factors SET "knownFailures" = 7, "knownLockedUntil" = ?').run(Date.now() + 3_600_000);
    writer.close();

    expect((await runScript(file, await ownerId(file), { FACTOR: "unlock" })).status).toBe(0);
    const reader = new DatabaseSync(file, { readOnly: true });
    expect({ ...reader.prepare('SELECT "knownFailures", "knownLockedUntil" FROM mfa_factors').get() }).toEqual({ knownFailures: 0, knownLockedUntil: 0 });
    reader.close();
    await kestrel.stop();
  });

  it("clears the factor row, so the account sets up a new factor without an enrollment code while another account has one", async () => {
    const { kestrel, post, file } = await bootInstance(true);
    await enrollTwo(post);

    const run = await runScript(file, await ownerId(file), { FACTOR: "clear" });
    expect(run.status).toBe(0);
    const renewed = await enroll(post, "owner", OLD_PASSWORD, 0);
    expect((await post("whoami", {}, { authorization: `Bearer ${renewed.token}` })).status).toBe(200);
    await kestrel.stop();
  });

  it("empties the factor's known devices when it clears the factor", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    await enroll(post, "owner", OLD_PASSWORD, -1);
    const writer = new DatabaseSync(file);
    writer.prepare(`UPDATE mfa_factors SET "devices" = '["device-a"]'`).run();
    writer.close();

    expect((await runScript(file, await ownerId(file), { FACTOR: "clear" })).status).toBe(0);
    const reader = new DatabaseSync(file, { readOnly: true });
    expect({ ...reader.prepare('SELECT "devices" FROM mfa_factors').get() }).toEqual({ devices: "[]" });
    reader.close();
    await kestrel.stop();
  });

  it("clears the lock together with the factor, so the new factor is not locked", async () => {
    const { kestrel, post, file } = await bootInstance(true);
    const owner = await enrollTwo(post);
    await Promise.all(Array.from({ length: 12 }, () => post("login", { username: "owner", password: OLD_PASSWORD, code: owner.wrong() })));
    expect((await post("login", { username: "owner", password: OLD_PASSWORD, code: owner.code(0) })).status).toBe(429);

    expect((await runScript(file, await ownerId(file), { FACTOR: "clear" })).status).toBe(0);
    const renewed = await enroll(post, "owner", OLD_PASSWORD, 0);
    expect((await post("whoami", {}, { authorization: `Bearer ${renewed.token}` })).status).toBe(200);
    await kestrel.stop();
  });

  it("ends the sessions with the factor, also without a new password", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    const owner = await enroll(post, "owner", OLD_PASSWORD, -1);
    expect((await post("whoami", {}, { authorization: `Bearer ${owner.token}` })).status).toBe(200);
    expect((await runScript(file, await ownerId(file), { FACTOR: "delete" })).status).toBe(0);
    expect((await post("whoami", {}, { authorization: `Bearer ${owner.token}` })).status).toBe(401);
    await kestrel.stop();
  });

  it("stops without a change or an audit entry for an account that has no second factor", async () => {
    const { kestrel, post, file } = await bootInstance(false);
    expect((await post("createUser", { username: "second", password: SECOND_PASSWORD })).status).toBe(200);
    const listing = await runScript(file, undefined, {});
    const id = listing.stdout.split("\n").find((entry) => entry.includes(" second "))?.split(" ")[0] ?? "";
    const session = await post("login", { username: "second", password: SECOND_PASSWORD });
    expect(session.status).toBe(401);
    for (const factor of ["delete", "clear", "unlock"]) {
      const run = await runScript(file, id, { FACTOR: factor, NEW_PASSWORD_HASH: hashPassword(NEW_PASSWORD) });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("the account has no second factor");
      expect(run.stdout).not.toContain("done:");
    }
    expect(audited(file)).toEqual([]);
    expect((await post("login", { username: "second", password: SECOND_PASSWORD })).code).toBe("SECOND_FACTOR_SETUP_REQUIRED");
    await kestrel.stop();
  });

  it("makes a hash from the one-liner in the README, reading the password from stdin", async () => {
    const code = /printf '%s' "\$PW" \| node -e '([^']*)'/.exec(README)?.[1] ?? "";
    expect(code).toContain("readFileSync(0");
    const child = spawn(process.execPath, ["-e", code]);
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
    child.stdin.end(NEW_PASSWORD);
    await new Promise((resolve) => child.on("close", resolve));
    expect(verifyPassword(NEW_PASSWORD, stdout.trim())).toBe(true);
    expect(verifyPassword("another password", stdout.trim())).toBe(false);
  });

  it("shows why deleting the row is not enough with requireEnrollmentCode: the account would need a code nobody can issue", async () => {
    const { kestrel, post, file } = await bootInstance(true);
    await enrollTwo(post);

    expect((await runScript(file, await ownerId(file), { FACTOR: "delete" })).status).toBe(0);
    const refused = await post("setup", { username: "owner", password: OLD_PASSWORD });
    expect(refused.status).toBe(403);
    expect(refused.code).toBe("ENROLLMENT_CODE_REQUIRED");
    await kestrel.stop();
  });

  it("refuses bad input and an unknown account without touching the database", async () => {
    const { kestrel, file } = await bootInstance(false);
    expect((await runScript(file, "no-such-id", { FACTOR: "delete" })).status).not.toBe(0);
    expect((await runScript(file, await ownerId(file), { FACTOR: "everything" })).status).not.toBe(0);
    expect((await runScript(file, await ownerId(file), { NEW_PASSWORD_HASH: "plain-text" })).status).not.toBe(0);
    expect((await runScript(file, await ownerId(file), {})).status).not.toBe(0);
    expect(audited(file)).toEqual([]);
    await kestrel.stop();
  });
});
