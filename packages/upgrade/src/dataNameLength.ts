import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { textLength } from "@michaelthielemann/kestrel-contracts/helpers/field-bounds";
import { correctName } from "@michaelthielemann/kestrel-contracts/helpers/identifiers";
import {
  isLongerThan,
  LENGTH_LIMITS,
  SIGN_IN_NAME_MAX_LENGTH,
} from "@michaelthielemann/kestrel-contracts/helpers/length-limits";
import { existingColumns } from "./dataColumns.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const COLLECTION = "authn_users";
const SHOWN = 20;

function rolesIn(stored: unknown): string[] {
  if (typeof stored !== "string") return [];
  try {
    const roles: unknown = JSON.parse(stored);
    return Array.isArray(roles) ? roles.filter((role) => typeof role === "string") : [];
  } catch {
    return [];
  }
}

function tooLong(what: string, text: string, limit: number): string | undefined {
  const { value } = correctName(text);
  return isLongerThan(value, limit) ? `${what} of ${textLength(value)} characters` : undefined;
}

function longNames(file: string): string[] {
  const columns = existingColumns(file, COLLECTION);
  if (columns === undefined || !columns.has("username")) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = boundaryCast<Array<{ id: unknown; username: unknown; roles?: unknown }>>(
      db.prepare(`SELECT id, username${columns.has("roles") ? ", roles" : ""} FROM ${COLLECTION} ORDER BY id`).all(),
      "host",
    );
    return rows.flatMap((row) => {
      const name =
        typeof row.username === "string" ? tooLong("name", row.username, LENGTH_LIMITS.accountName) : undefined;
      const found = [name, ...rolesIn(row.roles).map((role) => tooLong("role", role, LENGTH_LIMITS.roleName))].filter(
        (part) => part !== undefined,
      );
      return found.length === 0 ? [] : [`${String(row.id)} (${found.join(", ")})`];
    });
  } finally {
    db.close();
  }
}

/**
 * `data/name-length`: the accounts of `authn-multi` whose name or role has more characters than 7.0 takes for a new
 * account, named by id. They keep signing in and working, so it is a `warning`; an export of `transfer-default` fails
 * while there is one.
 */
export function nameLengthFindings(file: string): Finding[] {
  const long = longNames(file);
  if (long.length === 0) return [];
  const listed = `${long.slice(0, SHOWN).join(", ")}${long.length > SHOWN ? `, and ${long.length - SHOWN} more` : ""}`;
  return [
    {
      id: `data/name-length:${COLLECTION}`,
      rule: "data/name-length",
      severity: "warning",
      tier: "data",
      where: { path: COLLECTION },
      message: `${long.length} account(s) of ${COLLECTION} have a name or a role of more than ${LENGTH_LIMITS.accountName} characters, which 7.0 takes for no new account: ${listed}. They still sign in with a name of up to ${SIGN_IN_NAME_MAX_LENGTH} characters, but an export fails while there is one`,
      suggestion: "give each account a shorter name or role with authn.updateUser, before or after the update",
      fix: { kind: "none" },
      docs: upgradingDocs("data-name-length"),
    },
  ];
}
