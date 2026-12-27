import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { foldedNameClashes } from "@michaelthielemann/kestrel-contracts/helpers/user-names";
import { existingColumns } from "./dataColumns.ts";
import { nameLengthFindings } from "./dataNameLength.ts";
import { passwordHashFindings } from "./dataPasswordHash.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";

const COLLECTION = "authn_users";
const SHOWN = 20;

interface UserRow {
  id: unknown;
  username: unknown;
}

function clashingGroups(file: string): string[][] {
  const columns = existingColumns(file, COLLECTION);
  if (columns === undefined || !columns.has("username")) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = boundaryCast<UserRow[]>(
      db.prepare(`SELECT id, username FROM ${COLLECTION} ORDER BY username, id`).all(),
      "host",
    );
    const named = rows.flatMap((row) =>
      typeof row.username === "string" ? [{ username: row.username, id: String(row.id) }] : [],
    );
    return foldedNameClashes(named).map((group) => group.map((account) => `"${account.username}" (${account.id})`));
  } finally {
    db.close();
  }
}

/**
 * `data/username-fold`: the accounts of `authn-multi` whose names are equal once trimmed, put in Unicode NFC and in
 * lower case. 7.0 stores that folded name in a unique column and refuses to start while two stored names share it, so
 * every group is one `error`, named by user name and id. No fix: rename or delete all but one account of each group on
 * the release that wrote them.
 */
export function usernameFoldFindings(file: string): Finding[] {
  const groups = clashingGroups(file);
  if (groups.length === 0) return [];
  const listed = groups
    .slice(0, SHOWN)
    .map((names) => names.join(" and "))
    .join("; ");
  const shown = groups.length > SHOWN ? `${listed}; and ${groups.length - SHOWN} more group(s)` : listed;
  return [
    {
      id: `data/username-fold:${COLLECTION}`,
      rule: "data/username-fold",
      severity: "error",
      tier: "data",
      where: { path: COLLECTION },
      message: `${groups.length} group(s) of accounts of ${COLLECTION} have names that differ only by letter case, Unicode form or surrounding spaces, and authn-multi refuses to start on them from 7.0: ${shown}`,
      suggestion:
        "before the update, rename or delete all but one account of each group on the running release, with authn.updateUser or authn.deleteUser",
      fix: { kind: "none" },
      docs: upgradingDocs("data-username-fold"),
    },
  ];
}

/** The findings on the accounts of `authn-multi`: `data/password-hash`, `data/username-fold`, then `data/name-length`. */
export function accountFindings(file: string): Finding[] {
  return [...passwordHashFindings(file), ...usernameFoldFindings(file), ...nameLengthFindings(file)];
}
