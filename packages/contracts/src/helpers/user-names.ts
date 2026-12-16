/** `name` in Unicode NFC and without surrounding white space: the form an account's name is stored in. */
export function canonicalName(name: string): string {
  return name.normalize("NFC").trim();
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
