import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boot as bootKestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import authnMulti from "@michaelthielemann/kestrel-authn-multi";
import { hashPassword, verifyPassword } from "@michaelthielemann/kestrel-authn-multi/impl";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { base32Decode, totp } from "./impl.ts";
import module from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OLD_PASSWORD = "the owner's long password";
const NEW_PASSWORD = "a replacement password";
const SECOND_PASSWORD = "the second long password";
const STEP_MS = 30_000;
const MID_STEP = Math.floor(1_800_000_000_000 / STEP_MS) * STEP_MS + STEP_MS / 2;
const AUTHN_README = readFileSync(new URL("../authn-multi/README.md", import.meta.url), "utf8");

let directory = "";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MID_STEP);
  directory = tempDir("kestrel-recovery-");
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(directory, { recursive: true, force: true });
});

type Post = (
  pipeline: string,
  body: Record<string, unknown>,
  headers?: Record<string, string>,
) => Promise<{ status: number; code?: string; result?: unknown }>;

interface Recovery {
  username: string;
  passwordHash: string;
}

function recordingLogger(): Logger & { warnings: string[] } {
  const warnings: string[] = [];
  return { warnings, step() {}, info() {}, warn: (message) => void warnings.push(message), error() {} };
}

async function bootInstance(options: { requireEnrollmentCode?: boolean; recovery?: Recovery; logger?: Logger } = {}) {
  const file = join(directory, "kestrel.db");
  const recovery = options.recovery === undefined ? {} : { recovery: options.recovery };
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file } },
        {
          use: "@michaelthielemann/kestrel-authn-multi",
          config: { bootstrap: { username: "owner", passwordHash: hashPassword(OLD_PASSWORD) }, ...recovery },
        },
        {
          use: "@michaelthielemann/kestrel-mfa-totp",
          config: {
            secretKey: KEY,
            enforce: "all",
            requireEnrollmentCode: options.requireEnrollmentCode ?? false,
            ...recovery,
          },
        },
      ],
      triggers: [],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistence,
      "@michaelthielemann/kestrel-authn-multi": authnMulti,
      "@michaelthielemann/kestrel-mfa-totp": module,
    },
    pipelines: [
      definePipeline({ name: "login", steps: ["authn.login", "mfa.check"] }),
      definePipeline({ name: "setup", steps: ["mfa.startSetup"] }),
      definePipeline({ name: "createUser", steps: ["authn.createUser"] }),
      definePipeline({ name: "whoami", steps: ["authn.requireUser", "authn.loadIdentity"] }),
    ],
    logger: options.logger ?? recordingLogger(),
  });
  const post: Post = (pipeline, body, headers = {}) =>
    kestrel.run(pipeline, { trigger: { kind: "http", name: `POST /${pipeline}` }, ip: "198.51.100.7", headers, body });
  return { kestrel, post };
}

function codesOf(secret: string) {
  const key = base32Decode(secret);
  const code = (offset: number) => totp(key, Math.floor(Date.now() / STEP_MS) + offset);
  const valid = [-1, 0, 1].map(code);
  return { code, wrong: () => ["000000", "111111"].find((candidate) => !valid.includes(candidate)) ?? "" };
}

async function startSetup(post: Post, username: string, password: string) {
  const started = await post("setup", { username, password });
  expect(started.status).toBe(200);
  return codesOf(boundaryCast<{ secret: string }>(started.result, "json").secret);
}

async function confirm(
  post: Post,
  codes: ReturnType<typeof codesOf>,
  username: string,
  password: string,
  offset: number,
) {
  const confirmed = await post("login", { username, password, code: codes.code(offset) });
  expect(confirmed.status).toBe(200);
  return { ...codes, token: boundaryCast<{ token: string }>(confirmed.result, "json").token };
}

async function enroll(post: Post, username: string, password: string, offset: number) {
  return confirm(post, await startSetup(post, username, password), username, password, offset);
}

const whoami = (post: Post, token: string) => post("whoami", {}, { authorization: `Bearer ${token}` });

const RECOVERY_WARNINGS = [
  {
    code: "module-warning",
    module: "authn/multi",
    check: "recovery-set",
    message:
      'authn/multi: recovery is set for account "owner", so anyone who can change the configuration can take over the account through it',
    hint: "remove recovery from the configuration once the account has signed in",
  },
  {
    code: "module-warning",
    module: "mfa/totp",
    check: "recovery-set",
    message:
      'mfa/totp: recovery is set for account "owner", so until the account has signed in, anyone who knows its password can set up its second factor',
    hint: "remove recovery from the configuration once the account has signed in",
  },
];
const RECOVERY_LINES = RECOVERY_WARNINGS.map((warning) => warning.message);

function recoveryWarnings(warnings: readonly unknown[]): unknown[] {
  return warnings.filter(
    (warning) => typeof warning === "object" && warning !== null && Reflect.get(warning, "check") === "recovery-set",
  );
}

describe("emergency access at boot after the only administrator is locked out", () => {
  it("sets the password and removes the factor of the named account, ends its sessions, and lets it set up a new factor", async () => {
    const before = await bootInstance();
    const lost = await enroll(before.post, "owner", OLD_PASSWORD, -1);
    expect((await whoami(before.post, lost.token)).status).toBe(200);
    await before.kestrel.stop();

    const logger = recordingLogger();
    const { kestrel, post } = await bootInstance({
      recovery: { username: "owner", passwordHash: hashPassword(NEW_PASSWORD) },
      logger,
    });
    expect(logger.warnings.filter((line) => line.includes("recovery"))).toEqual([
      'authn/multi: recovery set a new password for account "owner" and ended its sessions',
      'mfa/totp: recovery removed the second factor of account "owner"; it sets up a new one at its next sign-in',
      ...RECOVERY_LINES,
    ]);
    expect(recoveryWarnings(kestrel.warnings)).toEqual(RECOVERY_WARNINGS);
    expect(recoveryWarnings(kestrel.describe().warnings ?? [])).toEqual(RECOVERY_WARNINGS);
    expect((await whoami(post, lost.token)).status).toBe(401);
    expect((await post("login", { username: "owner", password: OLD_PASSWORD, code: lost.code(0) })).status).toBe(401);
    expect((await post("login", { username: "owner", password: NEW_PASSWORD, code: lost.code(0) })).code).toBe(
      "SECOND_FACTOR_SETUP_REQUIRED",
    );
    const renewed = await enroll(post, "owner", NEW_PASSWORD, 0);
    expect((await whoami(post, renewed.token)).status).toBe(200);
    await kestrel.stop();
  });

  it("a restart with the same value ends no session again and keeps the factor set up since, and warns until the value is removed", async () => {
    const recovery = { username: "owner", passwordHash: hashPassword(NEW_PASSWORD) };
    await (await bootInstance()).kestrel.stop();
    const recovered = await bootInstance({ recovery });
    const renewed = await enroll(recovered.post, "owner", NEW_PASSWORD, -1);
    await recovered.kestrel.stop();

    const logger = recordingLogger();
    const again = await bootInstance({ recovery, logger });
    expect(logger.warnings.filter((line) => line.includes("recovery"))).toEqual(RECOVERY_LINES);
    expect(recoveryWarnings(again.kestrel.warnings)).toEqual(RECOVERY_WARNINGS);
    expect((await whoami(again.post, renewed.token)).status).toBe(200);
    expect((await again.post("login", { username: "owner", password: NEW_PASSWORD })).code).toBe(
      "SECOND_FACTOR_REQUIRED",
    );
    expect(
      (await again.post("login", { username: "owner", password: NEW_PASSWORD, code: renewed.code(0) })).status,
    ).toBe(200);
    await again.kestrel.stop();

    const quiet = recordingLogger();
    const removed = await bootInstance({ logger: quiet });
    expect(quiet.warnings.filter((line) => line.includes("recovery"))).toEqual([]);
    expect(recoveryWarnings(removed.kestrel.warnings)).toEqual([]);
    expect((await whoami(removed.post, renewed.token)).status).toBe(200);
    await removed.kestrel.stop();
  });

  it("with requireEnrollmentCode, lets the account set up a new factor without a code while another account has one, and lifts the lock with the factor", async () => {
    const before = await bootInstance({ requireEnrollmentCode: true });
    expect((await before.post("createUser", { username: "second", password: SECOND_PASSWORD })).status).toBe(200);
    const owner = await startSetup(before.post, "owner", OLD_PASSWORD);
    const second = await startSetup(before.post, "second", SECOND_PASSWORD);
    const lost = await confirm(before.post, owner, "owner", OLD_PASSWORD, -1);
    await confirm(before.post, second, "second", SECOND_PASSWORD, -1);
    await Promise.all(
      Array.from({ length: 12 }, () =>
        before.post("login", { username: "owner", password: OLD_PASSWORD, code: lost.wrong() }),
      ),
    );
    expect((await before.post("login", { username: "owner", password: OLD_PASSWORD, code: lost.code(0) })).status).toBe(
      429,
    );
    await before.kestrel.stop();

    const { kestrel, post } = await bootInstance({
      requireEnrollmentCode: true,
      recovery: { username: "owner", passwordHash: hashPassword(NEW_PASSWORD) },
    });
    const renewed = await enroll(post, "owner", NEW_PASSWORD, 0);
    expect((await whoami(post, renewed.token)).status).toBe(200);
    await kestrel.stop();
  });

  it("finds the same account in both modules for a name given with blanks around it and in decomposed form", async () => {
    const before = await bootInstance();
    expect((await before.post("createUser", { username: "Zoë", password: SECOND_PASSWORD })).status).toBe(200);
    const lost = await enroll(before.post, "Zoë", SECOND_PASSWORD, -1);
    await before.kestrel.stop();

    const logger = recordingLogger();
    const { kestrel, post } = await bootInstance({
      recovery: { username: " Zoe\u0308 ", passwordHash: hashPassword(NEW_PASSWORD) },
      logger,
    });
    expect(logger.warnings).toContain(
      'authn/multi: recovery set a new password for account "Zoë" and ended its sessions',
    );
    expect(logger.warnings).toContain(
      'mfa/totp: recovery removed the second factor of account "Zoë"; it sets up a new one at its next sign-in',
    );
    expect((await whoami(post, lost.token)).status).toBe(401);
    expect((await post("login", { username: "Zoë", password: NEW_PASSWORD })).code).toBe(
      "SECOND_FACTOR_SETUP_REQUIRED",
    );
    await kestrel.stop();
  });

  it("changes nothing for a name no account has", async () => {
    const before = await bootInstance();
    const kept = await enroll(before.post, "owner", OLD_PASSWORD, -1);
    await before.kestrel.stop();

    const logger = recordingLogger();
    const { kestrel, post } = await bootInstance({
      recovery: { username: "nobody", passwordHash: hashPassword(NEW_PASSWORD) },
      logger,
    });
    expect(logger.warnings).toContain(
      'authn/multi: recovery names no account "nobody" (names match as stored, letter case included); recovery creates no account, so nothing was changed',
    );
    expect(logger.warnings).toContain(
      'mfa/totp: recovery names no account "nobody" (names match as stored, letter case included); nothing was changed',
    );
    expect((await whoami(post, kept.token)).status).toBe(200);
    expect((await post("login", { username: "nobody", password: NEW_PASSWORD })).status).toBe(401);
    await kestrel.stop();
  });

  it("makes a hash with the one-liner in the authn-multi README, reading the password from stdin", async () => {
    const code = /printf '%s' "\$PW" \| node -e '([^']*)'/.exec(AUTHN_README)?.[1] ?? "";
    expect(code).toContain("readFileSync(0");
    const child = spawn(process.execPath, ["-e", code]);
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
    child.stdin.end(NEW_PASSWORD);
    await new Promise((resolve) => child.on("close", resolve));
    expect(verifyPassword(NEW_PASSWORD, stdout.trim())).toBe(true);
    expect(verifyPassword("another password", stdout.trim())).toBe(false);
  });
});
