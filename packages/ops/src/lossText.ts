import { printable } from "@michaelthielemann/kestrel/logger";
import type { OpsContext } from "./context.ts";
import { fixedText, literal } from "./redact.ts";
import { hasAccessChanges, type LossReport } from "./sqlite.ts";

/** Prints what a restore of the point `point` would discard or bring back, through `ctx.out`, and returns the lines for a confirmation. */
export function describeLoss(ctx: OpsContext, loss: LossReport, point: string): string[] {
  const lines = [
    fixedText`changes since ${literal(new Date(loss.since).toISOString())} that the restore discards or reverts:`,
  ];
  for (const [table, d] of Object.entries(loss.tables))
    lines.push(
      fixedText`  ${table}: ${d.added} newer row(s) dropped, ${d.changed} changed row(s) reverted, ${d.removed} deleted row(s) back`,
    );
  if (loss.auditEntriesAfter > 0)
    lines.push(fixedText`  audit entries after ${literal(point)}: ${loss.auditEntriesAfter}`);
  const a = loss.access;
  const access: Array<[string, string[]]> = [
    [`users created after ${point}, removed`, a.created],
    [`users deleted after ${point}, back`, a.deleted],
    [`users deactivated after ${point}, active again`, a.deactivated],
    ["users whose roles changed, old roles back", a.rolesChanged],
    [`second factors reset after ${point}, old factor back`, a.mfaReset],
  ];
  if (!a.checked) lines.push(fixedText`access changes not checked: no authn_users table`);
  else lines.push(fixedText`access changes:`);
  if (a.checked && !hasAccessChanges(loss)) lines.push(fixedText`  none`);
  for (const [label, users] of access)
    if (users.length > 0) lines.push(fixedText`  ${literal(label)}: ${users.map(printable).join(", ")}`);
  for (const line of lines) ctx.out.info(line);
  return lines;
}
