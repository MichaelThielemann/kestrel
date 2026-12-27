import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boot as bootKestrel } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import authnMulti from "@michaelthielemann/kestrel-authn-multi";
import { hashPassword, USERS } from "@michaelthielemann/kestrel-authn-multi/impl";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import ratelimit from "@michaelthielemann/kestrel-ratelimit-memory";
import { base32Decode, totp } from "./impl.ts";
import module from "./module.ts";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const DEVICE_KEY = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const PASSWORD = "the owner's long password";
const STEP_MS = 30_000;
const MID_STEP = Math.floor(1_800_000_000_000 / STEP_MS) * STEP_MS + STEP_MS / 2;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(MID_STEP);
});

afterEach(() => {
  vi.useRealTimers();
});

async function bootOnce(accountLimit: number, enforce: "all" | "none") {
  const kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        {
          use: "@michaelthielemann/kestrel-authn-multi",
          config: {
            hashFormat: "scrypt",
            bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD, { format: "scrypt" }) },
          },
        },
        { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: KEY, enforce } },
        {
          use: "@michaelthielemann/kestrel-ratelimit-memory",
          config: {
            buckets: {
              loginAccount: {
                limit: accountLimit,
                windowSeconds: 300,
                maxBlockSeconds: 900,
                key: "username",
                counts: "failures",
                knownDevices: { limit: 10, windowSeconds: 300, maxBlockSeconds: 900 },
              },
            },
            deviceCookies: { secretKey: DEVICE_KEY },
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
      "@michaelthielemann/kestrel-ratelimit-memory": ratelimit,
    },
    pipelines: [
      definePipeline({
        name: "login",
        steps: ["ratelimit.check:loginAccount", "authn.login", "mfa.check", "ratelimit.rememberDevice:loginAccount"],
      }),
      definePipeline({ name: "setup", steps: ["ratelimit.check:loginAccount", "mfa.startSetup"] }),
      definePipeline({ name: "createUser", steps: ["authn.createUser"] }),
    ],
    logger: silentLogger,
  });
  let address = 0;
  const post = (pipeline: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
    address += 1;
    return kestrel.run(pipeline, {
      trigger: { kind: "http", name: "POST /login" },
      ip: `198.51.100.${address % 250}`,
      headers,
      body,
    });
  };
  const started = await post("setup", { username: "owner", password: PASSWORD });
  const { secret } = boundaryCast<{ secret: string }>(started.result, "json");
  const code = (offset: number) => totp(base32Decode(secret), Math.floor(Date.now() / 30_000) + offset);
  const spread = [-2, -1, 0, 1, 2, 3, 4, 5, 6].map(code);
  if (new Set(spread).size !== spread.length) {
    await kestrel.stop();
    return undefined;
  }
  const wrong = () => {
    const valid = [-1, 0, 1].map(code);
    return ["000000", "111111"].find((candidate) => !valid.includes(candidate)) ?? "";
  };
  const enrolled = await post("login", { username: "owner", password: PASSWORD, code: code(-1) });
  expect(enrolled.status).toBe(200);
  expect(enrolled.headers?.["set-cookie"]).toMatch(/^__Host-kestrel_token=/);
  const deviceCookie = enrolled.cookies?.[0] ?? "";
  expect(deviceCookie).toMatch(
    /^__Host-kestrel_device=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict$/,
  );
  return { kestrel, post, code, wrong, device: { cookie: deviceCookie.split(";")[0] ?? "" } };
}

async function bootSite(accountLimit: number, enforce: "all" | "none" = "all") {
  for (let attempt = 0; attempt < 5; attempt++) {
    const site = await bootOnce(accountLimit, enforce);
    if (site !== undefined) return site;
  }
  throw new Error("could not set up a factor whose neighbouring codes are all distinct");
}

async function listDevice(site: Awaited<ReturnType<typeof bootSite>>): Promise<{ cookie: string }> {
  const signedIn = await site.post("login", { username: "owner", password: PASSWORD, code: site.code(0) }, site.device);
  expect(signedIn.status).toBe(200);
  vi.setSystemTime(MID_STEP + STEP_MS);
  return { cookie: (signedIn.cookies?.[0] ?? "").split(";")[0] ?? "" };
}

async function lookalikeCookies(
  site: Awaited<ReturnType<typeof bootSite>>,
  names: string[],
  perName: number,
): Promise<{ cookie: string }[]> {
  const { kestrel, post } = site;
  const db = boundaryCast<Persistence>(kestrel.contracts.get(PERSISTENCE), "host");
  const cookies: { cookie: string }[] = [];
  for (const name of names) {
    const created = await db.createOne(USERS, {
      username: name,
      passwordHash: hashPassword("the look-alike's own password", { format: "scrypt" }),
      roles: [],
      active: true,
      createdAt: 0,
    });
    expect(created.ok).toBe(true);
    for (let i = 0; i < perName; i++) {
      const signedIn = await post("login", { username: name, password: "the look-alike's own password" });
      expect(signedIn.status).toBe(200);
      cookies.push({ cookie: (signedIn.cookies?.[0] ?? "").split(";")[0] ?? "" });
    }
  }
  return cookies;
}

describe("sign-in from a known device", () => {
  it("lets the owner sign in with password and code while a parallel wave of wrong passwords blocks the account for every other device", async () => {
    const { kestrel, post, code, device } = await bootSite(10);
    const wave = await Promise.all([
      ...Array.from({ length: 30 }, () => post("login", { username: "owner", password: "a wrong guess" })),
      post("login", { username: "owner", password: PASSWORD, code: code(0) }, device),
      ...Array.from({ length: 30 }, () => post("login", { username: "owner", password: "a wrong guess" })),
    ]);
    const guesses = [...wave.slice(0, 30), ...wave.slice(31)].map((result) => result.status);
    expect(wave[30]?.status).toBe(200);
    expect(guesses.filter((status) => status === 401)).toHaveLength(10);
    expect(guesses.filter((status) => status === 429)).toHaveLength(50);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(1) })).status).toBe(429);
    await kestrel.stop();
  });

  it("lets the owner's known device past a second factor that someone with the password locked with wrong codes", async () => {
    const site = await bootSite(100);
    const { kestrel, post, code, wrong, device } = site;
    await listDevice(site);
    const wave = await Promise.all(
      Array.from({ length: 20 }, () => post("login", { username: "owner", password: PASSWORD, code: wrong() })),
    );
    expect(wave.filter((result) => result.status === 401)).toHaveLength(10);
    expect(wave.filter((result) => result.status === 429 && result.code === "RATE_LIMITED")).toHaveLength(10);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) })).status).toBe(429);
    const owner = await post("login", { username: "owner", password: PASSWORD, code: code(0) }, device);
    expect(owner.status).toBe(200);
    expect(owner.cookies?.[0]).toMatch(/^__Host-kestrel_device=/);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(1) })).status).toBe(429);
    await kestrel.stop();
  });

  it("does not let the device cookies of look-alike accounts past the second-factor lock of the account they imitate", async () => {
    const site = await bootSite(1000, "none");
    const { kestrel, post, code, wrong, device } = site;
    await listDevice(site);
    const cookies = await lookalikeCookies(site, ["Owner", "OWNER", "ｏｗｎｅｒ", "oWnEr"], 5);
    const wave = await Promise.all(
      cookies.map((cookie) => post("login", { username: "owner", password: PASSWORD, code: wrong() }, cookie)),
    );
    expect(wave.filter((result) => result.status === 401)).toHaveLength(10);
    expect(wave.filter((result) => result.status === 429 && result.code === "RATE_LIMITED")).toHaveLength(10);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) }, cookies[0])).status).toBe(
      429,
    );
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) }, device)).status).toBe(200);
    await kestrel.stop();
  });

  it("does not give the device cookies of look-alike accounts a budget against the account they imitate", async () => {
    const site = await bootSite(10, "none");
    const { kestrel, post, code, device } = site;
    const cookies = await lookalikeCookies(site, ["Owner", "ｏｗｎｅｒ"], 10);
    const wave = await Promise.all(
      cookies.flatMap((cookie) =>
        Array.from({ length: 3 }, () => post("login", { username: "owner", password: "a wrong guess" }, cookie)),
      ),
    );
    expect(wave.filter((result) => result.status === 401)).toHaveLength(10);
    expect(wave.filter((result) => result.status === 429)).toHaveLength(50);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) }, device)).status).toBe(200);
    await kestrel.stop();
  });

  it("lets only a device that already passed a check with its cookie past the lock, also with the cookie that sign-in renewed", async () => {
    const site = await bootSite(100);
    const { kestrel, post, code, wrong } = site;
    const renewed = await listDevice(site);
    const other = await post("login", { username: "owner", password: PASSWORD, code: code(0) });
    expect(other.status).toBe(200);
    const unlisted = { cookie: (other.cookies?.[0] ?? "").split(";")[0] ?? "" };
    vi.setSystemTime(MID_STEP + 2 * STEP_MS);
    await Promise.all(
      Array.from({ length: 20 }, () => post("login", { username: "owner", password: PASSWORD, code: wrong() })),
    );
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) }, unlisted)).status).toBe(429);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) }, renewed)).status).toBe(200);
    await kestrel.stop();
  });

  it("accepts a code computed in the last millisecond of a time step after the clock has entered the next one", async () => {
    const { kestrel, post, code, device } = await bootSite(10, "none");
    vi.setSystemTime(MID_STEP + STEP_MS / 2 - 1);
    const lastOfStep = code(0);
    vi.setSystemTime(MID_STEP + STEP_MS / 2);
    expect((await post("login", { username: "owner", password: PASSWORD, code: lastOfStep }, device)).status).toBe(200);
    await kestrel.stop();
  });

  it("accepts the code of the next time step, refuses two steps ahead, and accepts each code only once", async () => {
    const { kestrel, post, code, device } = await bootSite(10, "none");
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(2) }, device)).status).toBe(401);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(1) }, device)).status).toBe(200);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(1) }, device)).status).toBe(401);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(0) }, device)).status).toBe(401);
    await kestrel.stop();
  });

  it("refuses an unused code once the clock has moved two time steps past it and accepts the one a step later", async () => {
    const { kestrel, post, code, device } = await bootSite(10, "none");
    vi.setSystemTime(MID_STEP + 2 * STEP_MS);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(-2) }, device)).status).toBe(401);
    expect((await post("login", { username: "owner", password: PASSWORD, code: code(-1) }, device)).status).toBe(200);
    await kestrel.stop();
  });
});

describe("boot with known devices", () => {
  async function warningsFor(knownDevices: boolean) {
    const kestrel = await bootKestrel({
      config: {
        modules: [
          { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
          { use: "@michaelthielemann/kestrel-authn-multi", config: { hashFormat: "scrypt" } },
          { use: "@michaelthielemann/kestrel-mfa-totp", config: { secretKey: KEY } },
          {
            use: "@michaelthielemann/kestrel-ratelimit-memory",
            config: {
              buckets: {
                loginAccount: {
                  limit: 5,
                  windowSeconds: 300,
                  key: "username",
                  counts: "failures",
                  ...(knownDevices ? { knownDevices: { limit: 10, windowSeconds: 300 } } : {}),
                },
              },
              ...(knownDevices ? { deviceCookies: { secretKey: DEVICE_KEY } } : {}),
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
        "@michaelthielemann/kestrel-ratelimit-memory": ratelimit,
      },
      pipelines: [
        definePipeline({
          name: "login",
          steps: [
            "ratelimit.check:loginAccount",
            "authn.login",
            "mfa.check",
            ...(knownDevices ? ["ratelimit.rememberDevice:loginAccount"] : []),
          ],
        }),
      ],
      logger: silentLogger,
    });
    const warnings = kestrel.warnings.filter((warning) => warning.code === "unwritten-optional-read");
    await kestrel.stop();
    return warnings;
  }

  it("does not warn that nothing writes knownDevice when a bucket counts known devices", async () => {
    expect(await warningsFor(true)).toEqual([]);
  });

  it("warns that nothing writes knownDevice when no bucket counts known devices", async () => {
    expect(await warningsFor(false)).toEqual([
      expect.objectContaining({ pipeline: "login", step: "mfa.check", key: "knownDevice" }),
    ]);
  });
});
