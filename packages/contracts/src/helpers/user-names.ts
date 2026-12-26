import { correctName } from "./identifiers.ts";

/** `name` in Unicode NFC and without surrounding white space: the form a name is compared in. A write also removes control characters, see `correctName` in `helpers/identifiers`. */
export function canonicalName(name: string): string {
  return name.normalize("NFC").trim();
}

/** The names the account of a configured `name` can be stored under, in the order to look them up: with its control characters, as an older account may have it, and without them. */
export function storedNames(name: string): string[] {
  return [...new Set([canonicalName(name), correctName(name).value])];
}

/** `name` trimmed, in Unicode NFC and in lower case: two names that fold alike name the same account. */
export function foldName(name: string): string {
  return canonicalName(name).toLowerCase();
}

/** The groups of two or more `accounts` whose `username` folds alike, each in the order given, the groups in the order of their first account. */
export function foldedNameClashes<T extends { username: string }>(accounts: readonly T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const account of accounts) {
    const key = foldName(account.username);
    groups.set(key, [...(groups.get(key) ?? []), account]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}
