import { failure, isErr, type KestrelError } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence";
import type { User } from "./impl.ts";

export function canonicalName(name: string): string {
  return name.normalize("NFC").trim();
}

export function foldName(name: string): string {
  return canonicalName(name).toLowerCase();
}

export function usernameTaken(message: string): KestrelError<"CONFLICT"> {
  return failure("CONFLICT", message, { details: { field: "username" } });
}

export function isNameConflict(error: KestrelError): boolean {
  return error.code === "CONFLICT" && (error.details?.field === "username" || error.details?.field === "usernameKey");
}

export async function backfillUsernameKeys(db: Persistence, collection: string): Promise<void> {
  const all = await db.findMany<User>(collection, {}, { sort: { username: "asc" }, withTotal: false });
  if (isErr(all)) throw new Error(`authn/multi: setup failed: ${all.error.message}`);
  const byKey = new Map<string, User[]>();
  for (const user of all.value.items) byKey.set(foldName(user.username), [...(byKey.get(foldName(user.username)) ?? []), user]);
  const clashes = [...byKey.values()].filter((users) => users.length > 1);
  if (clashes.length > 0) {
    const listed = clashes.map((users) => users.map((user) => `"${user.username}" (${user.id})`).join(" and ")).join("; ");
    throw new Error(`authn/multi: setup refused: stored account names differ only by letter case, Unicode form or surrounding spaces, which this release refuses to store side by side: ${listed}. Start the release that wrote them, rename or delete all but one account of each group, then start this release; \`kestrel upgrade data\` lists them as data/username-fold`);
  }
  for (const user of all.value.items) {
    if (user.usernameKey === foldName(user.username)) continue;
    const keyed = await db.updateOne<User>(collection, user.id, { usernameKey: foldName(user.username) });
    if (isErr(keyed)) throw new Error(`authn/multi: setup failed: ${keyed.error.message}`);
  }
}

export function pickUser(users: readonly User[], entered: string): User | null {
  const exact = users.find((user) => user.username === entered);
  if (exact) return exact;
  const canonical = canonicalName(entered);
  const sameCanonical = users.find((user) => user.username === canonical);
  if (sameCanonical) return sameCanonical;
  const folded = foldName(entered);
  const variants = users.filter((user) => foldName(user.username) === folded);
  return variants.length === 1 ? (variants[0] ?? null) : null;
}
