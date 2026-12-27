import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { checkPasswordHash } from "@michaelthielemann/kestrel-contracts/helpers/password";
import { existingColumns } from "./dataColumns.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const COLLECTION = "authn_users";
const SHOWN = 20;

interface UserRow {
  id: unknown;
  username: unknown;
  passwordHash: unknown;
}

interface Unusable {
  name: string;
  reason: string;
  signedIn: boolean;
}

function readFromFirstThreeParts(hash: string): boolean {
  return checkPasswordHash(hash.split("$").slice(0, 3).join("$")).ok;
}

function unusableAccounts(file: string): Unusable[] {
  const columns = existingColumns(file, COLLECTION);
  if (columns === undefined || !columns.has("passwordHash") || !columns.has("username")) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = boundaryCast<UserRow[]>(
      db.prepare(`SELECT id, username, passwordHash FROM ${COLLECTION} ORDER BY username, id`).all(),
      "host",
    );
    return rows.flatMap((row) => {
      if (typeof row.passwordHash !== "string") return [];
      const checked = checkPasswordHash(row.passwordHash);
      if (checked.ok || checked.kind !== "unusable") return [];
      return [
        {
          name: `${String(row.username)} (${String(row.id)})`,
          reason: checked.reason,
          signedIn: readFromFirstThreeParts(row.passwordHash),
        },
      ];
    });
  } finally {
    db.close();
  }
}

function describeAccounts(accounts: Unusable[]): { why: string; shown: string } {
  const reasons = new Map<string, number>();
  for (const { reason } of accounts) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const why = [...reasons].map(([reason, count]) => `${reason}: ${count}`).join("; ");
  const names = accounts
    .slice(0, SHOWN)
    .map((account) => account.name)
    .join(", ");
  return { why, shown: accounts.length > SHOWN ? `${names}, and ${accounts.length - SHOWN} more` : names };
}

/**
 * `data/password-hash`: the accounts of `authn-multi` whose stored password hash is a `scrypt$` hash that checks no
 * password. The verdict is the one `checkPasswordHash` of the contracts gives the module itself: more than three
 * parts, a salt or hash that is no hex of even length, or a hash under 16 bytes. An account whose hash 6.x read from
 * its first three parts could sign in until the update and loses that at 7.0: one `error`. An account whose first
 * three parts are unusable as well already fails on 6.x: a separate `warning`. Each finding names the accounts by
 * user name and id and never the hash. No fix: the account needs a new password.
 */
export function passwordHashFindings(file: string): Finding[] {
  const accounts = unusableAccounts(file);
  const findings: Finding[] = [];
  const breaking = accounts.filter((account) => account.signedIn);
  if (breaking.length > 0) {
    const { why, shown } = describeAccounts(breaking);
    findings.push({
      id: `data/password-hash:${COLLECTION}`,
      rule: "data/password-hash",
      severity: "error",
      tier: "data",
      where: { path: COLLECTION },
      message: `${breaking.length} account(s) of ${COLLECTION} have a stored password hash that checks no password (${why}) and cannot sign in from 7.0: ${shown}`,
      suggestion:
        "give each account a new password: another admin with authn.setPassword, or `kestrel user set-password <name>` with the server stopped; a 6.x release read a hash with further parts from its first three, so these accounts signed in until the update",
      fix: { kind: "none" },
      docs: upgradingDocs("data-password-hash"),
    });
  }
  const already = accounts.filter((account) => !account.signedIn);
  if (already.length > 0) {
    const { why, shown } = describeAccounts(already);
    findings.push({
      id: `data/password-hash:${COLLECTION}:already-unusable`,
      rule: "data/password-hash",
      severity: "warning",
      tier: "data",
      where: { path: COLLECTION },
      message: `${already.length} account(s) of ${COLLECTION} have a stored password hash that checks no password (${why}) and already fail to sign in on 6.x: ${shown}`,
      suggestion:
        "give each account a new password: another admin with authn.setPassword, or `kestrel user set-password <name>` with the server stopped",
      fix: { kind: "none" },
      docs: upgradingDocs("data-password-hash"),
    });
  }
  return findings;
}
