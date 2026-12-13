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
}

function unusableAccounts(file: string): Unusable[] {
  const columns = existingColumns(file, COLLECTION);
  if (columns === undefined || !columns.has("passwordHash") || !columns.has("username")) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = boundaryCast<UserRow[]>(db.prepare(`SELECT id, username, passwordHash FROM ${COLLECTION} ORDER BY username, id`).all(), "host");
    return rows.flatMap((row) => {
      if (typeof row.passwordHash !== "string") return [];
      const checked = checkPasswordHash(row.passwordHash);
      return !checked.ok && checked.kind === "unusable" ? [{ name: `${String(row.username)} (${String(row.id)})`, reason: checked.reason }] : [];
    });
  } finally {
    db.close();
  }
}

/**
 * `data/password-hash`: the accounts of `authn-multi` whose stored password hash is a `scrypt$` hash that checks no
 * password, which 7.0 no longer accepts at sign-in. The verdict is the one `checkPasswordHash` of the contracts gives
 * the module itself: more than three parts, a salt or hash that is no hex of even length, or a hash under 16 bytes.
 * The finding names each account by user name and id and never the hash. No fix: the account needs a new password.
 */
export function passwordHashFindings(file: string): Finding[] {
  const accounts = unusableAccounts(file);
  if (accounts.length === 0) return [];
  const reasons = new Map<string, number>();
  for (const { reason } of accounts) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  const why = [...reasons].map(([reason, count]) => `${reason}: ${count}`).join("; ");
  const shown = accounts.slice(0, SHOWN).map((account) => account.name);
  return [
    {
      id: `data/password-hash:${COLLECTION}`,
      rule: "data/password-hash",
      severity: "error",
      tier: "data",
      where: { path: COLLECTION },
      message: `${accounts.length} account(s) of ${COLLECTION} have a stored password hash that checks no password (${why}) and cannot sign in from 7.0: ${shown.join(", ")}${accounts.length > SHOWN ? `, and ${accounts.length - SHOWN} more` : ""}`,
      suggestion: "give each account a new password: another admin with authn.setPassword, or `kestrel user set-password <name>` with the server stopped; a 6.x release read a hash with further parts from its first three, so these accounts signed in until the update",
      fix: { kind: "none" },
      docs: upgradingDocs("data-password-hash"),
    },
  ];
}
