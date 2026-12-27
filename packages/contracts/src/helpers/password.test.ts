import { randomBytes, scryptSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkPasswordHash,
  hashPassword,
  hashPasswordAsync,
  SCRYPT2_PARAMS,
  SCRYPT_PARAMS,
  verifyPassword,
  verifyPasswordAsync,
  weakerThan,
} from "./password.ts";

const PASSWORD = "correct horse battery";
const STORED_THREE_PART =
  "scrypt$00112233445566778899aabbccddeeff$8cc0de9218d3d6723ae203a934c046cf2bb9aa70723c2cf4b1cf06ca35c89adb2684deb3f9719277742dab52a6a46adf5831f07ae075229fca420a7bb68a8692";
const SHORT_SALT_SHORT_KEY = "scrypt$0011223344556677$77f7b5962a7c05fdc8233e7790403e08469827b9f998609ac2210be7c397763a";

function threePartReaderOfEarlierReleases(stored: string): { salt: Buffer; expected: Buffer } {
  const [algorithm, saltHex, hashHex] = stored.split("$");
  if (algorithm !== "scrypt" || !saltHex || !hashHex)
    throw new Error('passwordHash must look like "scrypt$<salt>$<hash>"');
  return { salt: Buffer.from(saltHex, "hex"), expected: Buffer.from(hashHex, "hex") };
}

function scrypt2(
  n: number | string,
  r: number | string,
  p: number | string,
  salt = "00112233445566778899aabbccddeeff",
  hash = "ab".repeat(64),
): string {
  return `scrypt2$${n}$${r}$${p}$${salt}$${hash}`;
}

describe("password hashes", () => {
  it("verifies a three-part hash written by earlier releases, and one with an 8-byte salt and a 32-byte key", async () => {
    for (const stored of [STORED_THREE_PART, SHORT_SALT_SHORT_KEY]) {
      expect(verifyPassword(PASSWORD, stored)).toBe(true);
      expect(await verifyPasswordAsync(PASSWORD, stored)).toBe(true);
      expect(await verifyPasswordAsync("another password", stored)).toBe(false);
    }
    expect(checkPasswordHash(STORED_THREE_PART)).toMatchObject({
      ok: true,
      hash: { format: "scrypt", params: SCRYPT_PARAMS },
    });
  });

  it("writes scrypt2 by default, and the three-part format with a 16-byte salt and a 64-byte key derived with N=16384, r=8, p=1 on request", async () => {
    for (const stored of [hashPassword(PASSWORD), await hashPasswordAsync(PASSWORD)])
      expect(stored).toMatch(/^scrypt2\$16384\$8\$5\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    for (const stored of [
      hashPassword(PASSWORD, { format: "scrypt" }),
      await hashPasswordAsync(PASSWORD, { format: "scrypt" }),
    ]) {
      const [algorithm, salt = "", hash = "", ...rest] = stored.split("$");
      expect([algorithm, salt.length, hash.length, rest]).toEqual(["scrypt", 32, 128, []]);
      expect(scryptSync(PASSWORD, Buffer.from(salt, "hex"), 64).toString("hex")).toBe(hash);
    }
    expect(hashPassword(PASSWORD)).not.toBe(hashPassword(PASSWORD));
  });

  it("checks no password against a three-part hash with an empty, non-hex, odd-length or too short part, and does not throw", async () => {
    for (const stored of [
      "scrypt$abcd$zz",
      "scrypt$zz$" + "ab".repeat(64),
      "scrypt$abc$" + "ab".repeat(64),
      "scrypt$abcd$" + "ab".repeat(15),
      "scrypt$abcd$" + "ab".repeat(64) + "a",
      "scrypt$abcd$zz$extra",
    ]) {
      expect(checkPasswordHash(stored), stored).toMatchObject({ ok: false, kind: "unusable" });
      expect(verifyPassword("", stored), stored).toBe(false);
      expect(await verifyPasswordAsync("anything", stored), stored).toBe(false);
    }
    expect(threePartReaderOfEarlierReleases("scrypt$abcd$zz").expected.length).toBe(0);
  });

  it("checks no password against a three-part hash with further parts, which earlier releases read from its first three", async () => {
    const stored = `${STORED_THREE_PART}$ignored$parts`;
    expect(threePartReaderOfEarlierReleases(stored).expected.length).toBe(64);
    expect(checkPasswordHash(stored)).toEqual({ ok: false, kind: "unusable", reason: "a scrypt hash has three parts" });
    expect(await verifyPasswordAsync(PASSWORD, stored)).toBe(false);
    expect(verifyPassword(PASSWORD, stored)).toBe(false);
  });

  it("calls a hash without the scrypt prefix or with an empty part malformed", async () => {
    for (const stored of [
      "plain",
      "",
      "bcrypt$abcd$" + "ab".repeat(64),
      "scrypt$$" + "ab".repeat(64),
      "scrypt$abcd$",
      "scrypt$abcd",
    ]) {
      expect(checkPasswordHash(stored), stored).toMatchObject({ ok: false, kind: "malformed" });
      expect(await verifyPasswordAsync("anything", stored), stored).toBe(false);
    }
  });

  it("writes scrypt2 with N=16384, r=8, p=5 on request and verifies it", async () => {
    const stored = await hashPasswordAsync(PASSWORD, { format: "scrypt2" });
    expect(stored).toMatch(/^scrypt2\$16384\$8\$5\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    const [, , , , salt = "", hash = ""] = stored.split("$");
    expect(scryptSync(PASSWORD, Buffer.from(salt, "hex"), 64, { N: 16384, r: 8, p: 5 }).toString("hex")).toBe(hash);
    expect(await verifyPasswordAsync(PASSWORD, stored)).toBe(true);
    expect(await verifyPasswordAsync("another password", stored)).toBe(false);
    expect(verifyPassword(PASSWORD, hashPassword(PASSWORD, { format: "scrypt2" }))).toBe(true);
  });

  it("writes a scrypt2 hash that the three-part reader and config check of earlier releases refuse", () => {
    const stored = hashPassword(PASSWORD, { format: "scrypt2" });
    expect(() => threePartReaderOfEarlierReleases(stored)).toThrow(/passwordHash must look like/);
    expect(stored.startsWith("scrypt$")).toBe(false);
  });

  it("refuses scrypt2 parameters outside the bounds without throwing", async () => {
    const outside = [
      scrypt2(65536, 64, 1),
      scrypt2(20000, 8, 1),
      scrypt2(8192, 8, 1),
      scrypt2(262144, 8, 1),
      scrypt2(16384, 7, 1),
      scrypt2(16384, 8, 0),
      scrypt2(16384, 8, 17),
      scrypt2("016384", 8, 1),
      scrypt2("+16384", 8, 1),
      scrypt2(16384, "8.0", 1),
      scrypt2(131072, 9, 1),
      scrypt2(16384, 8, 1, "zz"),
      scrypt2(16384, 8, 1, undefined, "ab".repeat(15)),
      "scrypt2$16384$8$1$" + "ab".repeat(16),
      scrypt2(16384, 8, 1) + "$extra",
    ];
    for (const stored of outside) {
      expect(checkPasswordHash(stored), stored).toMatchObject({ ok: false, kind: "malformed" });
      expect(await verifyPasswordAsync("anything", stored), stored).toBe(false);
      expect(verifyPassword("anything", stored), stored).toBe(false);
    }
  });

  it("verifies a scrypt2 hash at the memory bound, which needs more than the default scrypt memory limit", async () => {
    const salt = randomBytes(16);
    const key = scryptSync(PASSWORD, salt, 64, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
    const stored = `scrypt2$131072$8$1$${salt.toString("hex")}$${key.toString("hex")}`;
    expect(await verifyPasswordAsync(PASSWORD, stored)).toBe(true);
  });

  it("calls a hash weaker than the target when any of N, r and p is lower", () => {
    const parsed = (stored: string) => {
      const checked = checkPasswordHash(stored);
      if (!checked.ok) throw new Error(checked.reason);
      return checked.hash;
    };
    expect(weakerThan(parsed(STORED_THREE_PART), SCRYPT2_PARAMS)).toBe(true);
    expect(weakerThan(parsed(scrypt2(16384, 8, 4)), SCRYPT2_PARAMS)).toBe(true);
    expect(weakerThan(parsed(scrypt2(16384, 8, 5)), SCRYPT2_PARAMS)).toBe(false);
    expect(weakerThan(parsed(scrypt2(32768, 8, 5)), SCRYPT2_PARAMS)).toBe(false);
  });
});
