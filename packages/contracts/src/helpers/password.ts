import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "node:crypto";

/** The hash formats `hashPassword` writes: `scrypt2$<N>$<r>$<p>$<salt>$<hash>`, or the three-part `scrypt$<salt>$<hash>` with N=16384, r=8, p=1. */
export type PasswordHashFormat = "scrypt" | "scrypt2";

/** The scrypt cost parameters of a hash. */
export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

/** The parameters a three-part `scrypt$` hash stands for: the Node defaults it has always been written with. */
export const SCRYPT_PARAMS: Readonly<ScryptParams> = { N: 16384, r: 8, p: 1 };

/** The parameters `hashPassword` writes in the `scrypt2` format. */
export const SCRYPT2_PARAMS: Readonly<ScryptParams> = { N: 16384, r: 8, p: 5 };

/** The largest scrypt block memory, `128 * N * r` in bytes, a `scrypt2` hash may ask for. */
export const MAX_SCRYPT_MEMORY = 128 * 1024 * 1024;

const MAXMEM_RESERVE = 1024 * 1024;
const MAXMEM_CAP = MAX_SCRYPT_MEMORY + 8 * MAXMEM_RESERVE;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
const MIN_HASH_BYTES = 16;
const HEX = /^(?:[0-9a-f]{2})+$/i;
const DECIMAL = /^[1-9]\d*$/;

/** A stored password hash split into what a check needs. */
export interface ParsedPasswordHash {
  format: PasswordHashFormat;
  params: ScryptParams;
  salt: Buffer;
  expected: Buffer;
}

/**
 * The outcome of reading a stored hash. `malformed`: not a hash of a known format at all, or a `scrypt2` hash
 * outside the accepted bounds. `unusable`: a `scrypt$` hash with more than three parts, or whose salt or hash is not
 * hex of even length, or under 16 bytes, which checks no password. `reason` never repeats the hash.
 */
export type PasswordHashCheck =
  { ok: true; hash: ParsedPasswordHash } | { ok: false; kind: "malformed" | "unusable"; reason: string };

function bytes(hex: string): Buffer | undefined {
  return HEX.test(hex) ? Buffer.from(hex, "hex") : undefined;
}

function content(saltHex: string, hashHex: string): { salt: Buffer; expected: Buffer } | string {
  const salt = bytes(saltHex);
  if (salt === undefined) return "the salt is not hex of even length";
  const expected = bytes(hashHex);
  if (expected === undefined) return "the hash is not hex of even length";
  if (expected.length < MIN_HASH_BYTES) return `the hash has fewer than ${MIN_HASH_BYTES} bytes`;
  return { salt, expected };
}

function scrypt2Params(n: string, r: string, p: string): ScryptParams | string {
  if (![n, r, p].every((part) => DECIMAL.test(part)))
    return "N, r and p must be decimal numbers without sign or leading zeros";
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  if (!Number.isSafeInteger(params.N) || params.N < 2 ** 14 || params.N > 2 ** 17 || (params.N & (params.N - 1)) !== 0)
    return "N must be a power of two from 2^14 to 2^17";
  if (!Number.isSafeInteger(params.r) || params.r < 8) return "r must be at least 8";
  if (params.p > 16) return "p must be from 1 to 16";
  if (128 * params.N * params.r > MAX_SCRYPT_MEMORY) return "128 * N * r must not exceed 128 MiB";
  return params;
}

/** Reads a stored hash in either format without throwing. */
export function checkPasswordHash(stored: string): PasswordHashCheck {
  const parts = stored.split("$");
  if (parts[0] === "scrypt2") {
    const [, n = "", r = "", p = "", saltHex = "", hashHex = ""] = parts;
    if (parts.length !== 6) return { ok: false, kind: "malformed", reason: "a scrypt2 hash has six parts" };
    const params = scrypt2Params(n, r, p);
    if (typeof params === "string") return { ok: false, kind: "malformed", reason: params };
    const parsed = content(saltHex, hashHex);
    if (typeof parsed === "string") return { ok: false, kind: "malformed", reason: parsed };
    return { ok: true, hash: { format: "scrypt2", params, ...parsed } };
  }
  const [algorithm, saltHex = "", hashHex = ""] = parts;
  if (algorithm !== "scrypt" || saltHex === "" || hashHex === "")
    return { ok: false, kind: "malformed", reason: "not a scrypt hash" };
  if (parts.length > 3) return { ok: false, kind: "unusable", reason: "a scrypt hash has three parts" };
  const parsed = content(saltHex, hashHex);
  if (typeof parsed === "string") return { ok: false, kind: "unusable", reason: parsed };
  return { ok: true, hash: { format: "scrypt", params: { ...SCRYPT_PARAMS }, ...parsed } };
}

/** The `malformed` error a module's setup throws for a hash from its config, naming `moduleName`. */
export function malformedHashError(moduleName: string, reason: string): Error {
  return new Error(
    `${moduleName}: passwordHash must look like "scrypt$<salt>$<hash>" or "scrypt2$<N>$<r>$<p>$<salt>$<hash>" (use hashPassword()): ${reason}`,
  );
}

function options(params: ScryptParams): { N: number; r: number; p: number; maxmem: number } {
  return { ...params, maxmem: Math.min(128 * params.r * (params.N + params.p + 2) + MAXMEM_RESERVE, MAXMEM_CAP) };
}

/** Derives a scrypt key on the libuv thread pool. */
export function deriveKey(password: string, salt: Buffer, length: number, params: ScryptParams): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, length, options(params), (error, key) => (error ? reject(error) : resolve(key))),
  );
}

function paramsOf(format: PasswordHashFormat): ScryptParams {
  return format === "scrypt2" ? SCRYPT2_PARAMS : SCRYPT_PARAMS;
}

function encode(format: PasswordHashFormat, salt: Buffer, key: Buffer): string {
  if (format === "scrypt") return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
  const { N, r, p } = SCRYPT2_PARAMS;
  return `scrypt2$${N}$${r}$${p}$${salt.toString("hex")}$${key.toString("hex")}`;
}

/** Hashes a password with a random 16-byte salt and a 64-byte key; `format` defaults to `scrypt2`, which kestrel before 6.1.0 cannot read. */
export function hashPassword(password: string, { format = "scrypt2" }: { format?: PasswordHashFormat } = {}): string {
  const salt = randomBytes(SALT_LENGTH);
  return encode(format, salt, scryptSync(password, salt, KEY_LENGTH, options(paramsOf(format))));
}

/** `hashPassword` without blocking the event loop. */
export async function hashPasswordAsync(
  password: string,
  { format = "scrypt2" }: { format?: PasswordHashFormat } = {},
): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  return encode(format, salt, await deriveKey(password, salt, KEY_LENGTH, paramsOf(format)));
}

/** Whether `password` matches a parsed hash, derived on the libuv thread pool. */
export async function verifyParsedPassword(password: string, hash: ParsedPasswordHash): Promise<boolean> {
  return timingSafeEqual(await deriveKey(password, hash.salt, hash.expected.length, hash.params), hash.expected);
}

/** Whether `password` matches `stored`; `false` for a hash `checkPasswordHash` rejects. */
export function verifyPassword(password: string, stored: string): boolean {
  const checked = checkPasswordHash(stored);
  if (!checked.ok) return false;
  const { salt, expected, params } = checked.hash;
  return timingSafeEqual(scryptSync(password, salt, expected.length, options(params)), expected);
}

/** `verifyPassword` without blocking the event loop: the key is derived on the libuv thread pool. */
export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const checked = checkPasswordHash(stored);
  return checked.ok ? verifyParsedPassword(password, checked.hash) : false;
}

/** Whether a hash is weaker than `target` in any of N, r and p. */
export function weakerThan(hash: ParsedPasswordHash, target: ScryptParams): boolean {
  return hash.params.N < target.N || hash.params.r < target.r || hash.params.p < target.p;
}
