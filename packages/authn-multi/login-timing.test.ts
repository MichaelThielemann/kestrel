import * as crypto from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createAuthnMulti, hashPassword, USERS } from "./impl.ts";

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof crypto>();
  return {
    ...actual,
    scrypt: vi.fn(actual.scrypt),
    scryptSync: vi.fn(actual.scryptSync),
    timingSafeEqual: vi.fn(actual.timingSafeEqual),
  };
});

const config = {
  identifier: "username" as const,
  minPasswordLength: 8,
  sessionTtlSeconds: 60,
  adminPermission: "users.manage",
  hashFormat: "scrypt" as const,
};

async function setup() {
  const authn = await createAuthnMulti(config, createFakePersistence());
  expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
  const carol = expectOk(await authn.createUser({ username: "carol", password: "long-enough" }));
  expectOk(await authn.setActive(carol.id, false));
  return authn;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

interface KeyWork {
  derivations: { password: unknown; saltBytes: number; keyBytes: unknown; options: unknown }[];
  comparisons: [number, number][];
}

async function keyWorkOf(login: () => Promise<unknown>): Promise<KeyWork> {
  vi.mocked(crypto.scrypt).mockClear();
  vi.mocked(crypto.timingSafeEqual).mockClear();
  await login();
  return {
    derivations: vi.mocked(crypto.scrypt).mock.calls.map(([password, salt, keyBytes, options]) => ({
      password,
      saltBytes: typeof salt === "string" ? Buffer.byteLength(salt) : salt.byteLength,
      keyBytes,
      options: typeof options === "function" ? undefined : options,
    })),
    comparisons: vi.mocked(crypto.timingSafeEqual).mock.calls.map(([a, b]) => [a.byteLength, b.byteLength]),
  };
}

describe("authn/multi password checks", () => {
  beforeEach(() => {
    vi.mocked(crypto.scrypt).mockClear();
    vi.mocked(crypto.scryptSync).mockClear();
  });

  it("derives the key exactly once per login, whether the user is unknown, inactive or has another password", async () => {
    const authn = await setup();
    for (const username of ["nobody", "carol", "bob"]) {
      vi.mocked(crypto.scrypt).mockClear();
      vi.mocked(crypto.scryptSync).mockClear();
      expect(expectOk(await authn.login({ username, password: "wrong-password" }))).toBeNull();
      expect(
        vi.mocked(crypto.scrypt).mock.calls.length + vi.mocked(crypto.scryptSync).mock.calls.length,
        username,
      ).toBe(1);
    }
  });

  it("derives the key off the event loop", async () => {
    const authn = await setup();
    for (const username of ["nobody", "bob"]) {
      vi.mocked(crypto.scryptSync).mockClear();
      await authn.login({ username, password: "wrong-password" });
      expect(vi.mocked(crypto.scryptSync), username).not.toHaveBeenCalled();
    }
  });

  it("derives and compares a key of the same cost for an unknown user as for a known one with a wrong password", async () => {
    const authn = await setup();
    const unknown = await keyWorkOf(() => authn.login({ username: "nobody", password: "wrong-password" }));
    const known = await keyWorkOf(() => authn.login({ username: "bob", password: "wrong-password" }));
    expect(known.derivations).toHaveLength(1);
    expect(known.comparisons).toEqual([[64, 64]]);
    expect(unknown).toEqual(known);
  });

  it("does the same key work for a name two accounts share up to letter case as for an unknown or a known name", async () => {
    const db = createFakePersistence();
    const authn = await createAuthnMulti(config, db);
    expectOk(await authn.createUser({ username: "bob", password: "long-enough" }));
    for (const username of ["dana", "Dana"])
      expectOk(
        await db.createOne(USERS, {
          username,
          passwordHash: hashPassword("long-enough"),
          roles: [],
          active: true,
          createdAt: 0,
        }),
      );
    const ambiguous = await keyWorkOf(() => authn.login({ username: "DANA", password: "wrong-password" }));
    const unknown = await keyWorkOf(() => authn.login({ username: "nobody", password: "wrong-password" }));
    const variant = await keyWorkOf(() => authn.login({ username: "Bob", password: "wrong-password" }));
    expect(ambiguous.derivations).toHaveLength(1);
    expect(ambiguous.comparisons).toEqual([[64, 64]]);
    expect(ambiguous).toEqual(unknown);
    expect(variant).toEqual(unknown);
  });

  it("with scrypt2, does the same key work for an account with an older hash, a rehashed one, an inactive or broken one and an unknown name", async () => {
    const db = createFakePersistence();
    const authn = await createAuthnMulti({ ...config, hashFormat: "scrypt2" }, db);
    const rows: Record<string, string> = {
      older: hashPassword("long-enough", { format: "scrypt" }),
      inactive: hashPassword("long-enough", { format: "scrypt" }),
      broken: "scrypt$abcd$zz",
    };
    for (const [username, passwordHash] of Object.entries(rows))
      expectOk(
        await db.createOne(USERS, { username, passwordHash, roles: [], active: username !== "inactive", createdAt: 0 }),
      );
    expectOk(await authn.createUser({ username: "rehashed", password: "long-enough" }));
    const unknown = await keyWorkOf(() => authn.login({ username: "nobody", password: "wrong-password" }));
    expect(unknown.derivations).toHaveLength(2);
    expect(unknown.derivations.map((d) => d.options)).toEqual([
      expect.objectContaining({ N: 16384, r: 8, p: 1 }),
      expect.objectContaining({ N: 16384, r: 8, p: 5 }),
    ]);
    expect(unknown.comparisons).toEqual([
      [64, 64],
      [64, 64],
    ]);
    for (const username of ["older", "rehashed", "inactive", "broken"])
      expect(await keyWorkOf(() => authn.login({ username, password: "wrong-password" })), username).toEqual(unknown);
  });

  it("keeps the event loop free while a password is checked", async () => {
    const authn = await setup();
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const scheduled = performance.now();
      const tick = new Promise<number>((resolve) => setTimeout(() => resolve(performance.now() - scheduled), 0));
      const login = authn.login({ username: "bob", password: "wrong-password" });
      delays.push(await tick);
      await login;
    }
    expect(median(delays)).toBeLessThan(5);
  });
});
