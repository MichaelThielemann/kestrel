import { OpsError } from "../errors.ts";
import { parseJsonOrNull } from "../layout.ts";
import { stableList } from "../store.ts";
import { updateKeys } from "./layout.ts";
import { retirePending } from "./journal.ts";
import { needsReceipt, planHash as hashOf, sameVersions } from "./plan.ts";
import { notCheckedFromHere } from "./probe.ts";
import { askMissingEnv } from "./requiredEnv.ts";
import { nextCommandNow } from "./status.ts";
import type { TargetPreflight } from "./target.ts";
import { OPEN_STATES, type UpdateContext, type UpdatePlan, type UpdateReceipt, type UpdateRun } from "./types.ts";
import { fixedText, literal } from "../redact.ts";
import { LOCAL_BOOT_HINT } from "./contentMigrations.ts";

/** What the gate let through. */
export interface GateResult {
  /** The matching receipt, or null for an ordinary deploy (no version change, no storage migration pending). */
  receipt: UpdateReceipt | null;
  ordinary: boolean;
  planHash: string;
  preflight: TargetPreflight;
  /** A verified deploy this one accepts implicitly, or null. */
  accepts: string | null;
  /** The fingerprint of the configuration the release brings, from `UpdateTarget.checkReleaseConfiguration`, or null. */
  configuration: string | null;
}

/** Why prepare and the gate refuse a target whose readiness probe cannot tell a ready release from a broken one. */
export const UNCHECKED_READINESS =
  "the target cannot check the readiness of the release and would count any running instance as ready; configure its readiness URL (readyUrl of the target) so verification can tell 200 from 503 and 403";

/**
 * Why the readiness check of the running app cannot be made from this machine, or null. Only a probe of a running
 * instance counts, and only an `unverifiable` one that was answered with an HTTP status other than 200 and 503, or that
 * ended without an HTTP answer ({@link ReadyProbe}); a probe that ended without an answer is made once more first,
 * and a probe that fails to run says nothing.
 */
export async function unreachableReadiness(ctx: UpdateContext, preflight: TargetPreflight): Promise<string | null> {
  if (preflight.running < 1) return null;
  let probe = await ctx.target.probeReady().catch(() => null);
  if (probe?.outcome === "unverifiable" && probe.unanswered === true)
    probe = await ctx.target.probeReady().catch(() => null);
  if (probe === null || !notCheckedFromHere(probe)) return null;
  const subject = "the readiness check of the running app";
  const consequence =
    "so the verification after the stop would halt the same way unless the new release answers it differently";
  if (probe.unanswered === true && probe.reason.startsWith("no answer within"))
    return `${subject} timed out twice from this machine (${probe.reason}), ${consequence}`;
  const detail = probe.status === null ? probe.reason : `HTTP ${probe.status}: ${probe.reason}`;
  return `${subject} cannot be made from this machine (${detail}), ${consequence}`;
}

function isReceipt(value: unknown): value is UpdateReceipt {
  if (typeof value !== "object" || value === null) return false;
  const versions: unknown = Reflect.get(value, "versions");
  return (
    Reflect.get(value, "schema") === "kestrel-ops/update-receipt@1" &&
    typeof Reflect.get(value, "env") === "string" &&
    typeof Reflect.get(value, "runId") === "string" &&
    typeof Reflect.get(value, "planHash") === "string" &&
    typeof Reflect.get(value, "createdAt") === "number" &&
    typeof versions === "object" &&
    versions !== null &&
    typeof Reflect.get(versions, "to") === "object"
  );
}

/** The newest receipt of this environment for `planHash` whose `versions.to` equals `to`, or null. */
export async function findReceipt(
  ctx: UpdateContext,
  planHash: string,
  to: Readonly<Record<string, string>>,
): Promise<UpdateReceipt | null> {
  let newest: UpdateReceipt | null = null;
  for (const info of await stableList(
    ctx.backups,
    ctx.location + updateKeys.receipts(ctx.envName, planHash),
    ctx.poll,
  )) {
    if (!info.key.endsWith(".json")) continue;
    const data = await ctx.backups.get(info.key);
    const value: unknown = data === null ? null : parseJsonOrNull(data);
    if (
      !isReceipt(value) ||
      value.env !== ctx.envName ||
      value.planHash !== planHash ||
      !sameVersions(value.versions.to, to)
    )
      continue;
    if (newest === null || value.createdAt > newest.createdAt) newest = value;
  }
  return newest;
}

/**
 * Lets a deploy through or refuses it before anything changes, with exit 1 when the target's preflight throws because
 * the platform does not answer a request the later steps make, with exit 2 for a target that cannot check readiness
 * ({@link TargetPreflight.readinessChecked} false), for pending content migrations without `update.localBoot`, for
 * a release configuration the target refuses (`UpdateTarget.checkReleaseConfiguration`, its sources resolved),
 * and otherwise with exit 1: a running app whose readiness check cannot be made from this machine, with
 * `update.refuseUnreachableReadiness` (without it the gate warns), a version change or a pending storage
 * migration without a matching receipt, more than one instance (desired or running), an active deployment of the
 * platform, or any of the `earlier` deploy runs of this environment (oldest first) in an open state (`deploying`,
 * `down`, `verifying`, `halted`, `rolling-back`) or verified or accepted with its retire of the previous releases not
 * ended ({@link retirePending}). The newest earlier run that got past its gate, when it is `verified`,
 * is accepted implicitly; the gate names it in {@link GateResult.accepts}. When none of these refuses, it asks
 * `missing-env` for a variable the release needs to start and seems not to have ({@link askMissingEnv}); what `deploy`
 * checks after it, such as the clock and the stored data, can still end the run before the stop.
 */
export async function checkGate(
  ctx: UpdateContext,
  plan: UpdatePlan,
  earlier: readonly UpdateRun[],
): Promise<GateResult> {
  const preflight = await ctx.target.preflight();
  if (preflight.instances > 1 || preflight.running > 1)
    throw new OpsError(
      `the app is scaled to ${Math.max(preflight.instances, preflight.running)} instances; an update needs exactly one, since a second one would go on writing`,
      1,
      "gate",
      { hint: fixedText`scale the app to one instance` },
    );
  if (preflight.activeDeployment !== null)
    throw new OpsError(
      `a deployment of the platform is in progress (${preflight.activeDeployment}), such as a rolling push`,
      1,
      "gate",
      { hint: fixedText`wait until it has ended` },
    );
  if (preflight.readinessChecked === false) throw new OpsError(UNCHECKED_READINESS, 2, "gate");
  if (plan.content.length > 0 && ctx.update.localBoot === undefined)
    throw new OpsError(
      `${plan.content.length} content migration(s) are pending (${plan.content.join(", ")}), but update.localBoot is not set, so the deploy could not apply them after the stop`,
      2,
      "gate",
      { hint: LOCAL_BOOT_HINT },
    );
  const release =
    (await ctx.target.checkReleaseConfiguration?.({ dir: ctx.release.dir }, { resolveSources: true })) ?? null;
  const unreachable = await unreachableReadiness(ctx, preflight);
  if (unreachable !== null) {
    if (ctx.update.refuseUnreachableReadiness === true)
      throw new OpsError(
        `${unreachable}; update.refuseUnreachableReadiness is set, so the deploy ends before the stop`,
        1,
        "gate",
      );
    ctx.out.warn(unreachable, {
      hint: fixedText`make the readiness check reachable from here, or set update.refuseUnreachableReadiness to true, which ends such a deploy before the stop`,
    });
  }
  const open = earlier.find((run) => OPEN_STATES.has(run.state));
  if (open !== undefined)
    throw new OpsError(
      fixedText`update run ${literal(open.runId)} is ${literal(open.state)}, and a second one beside it would mix the states of both; ${(await nextCommandNow(ctx, open, "update deploy")) ?? fixedText`kestrel update abort --env ${literal(ctx.envName)} --run ${literal(open.runId)}`} ends it`,
      1,
      "gate",
    );
  const retiring = earlier.find(retirePending);
  if (retiring !== undefined)
    throw new OpsError(
      fixedText`update run ${literal(retiring.runId)} is ${literal(retiring.state)}, but its previous releases are not retired, so they can still start on its data; kestrel update resume --env ${literal(ctx.envName)} --run ${literal(retiring.runId)} retires them`,
      1,
      "gate",
    );
  const previous = earlier.filter((run) => run.state !== "untouched").at(-1) ?? null;
  const planHash = hashOf(plan);
  const ordinary = !needsReceipt(plan);
  const receipt = ordinary ? null : await findReceipt(ctx, planHash, plan.versions.to);
  if (!ordinary && receipt === null) {
    const why = plan.storage.length > 0 ? `${plan.storage.length} storage migration(s) pending` : "the versions change";
    throw new OpsError(
      fixedText`no receipt of update prepare matches this deploy (${why}, plan ${planHash.slice(0, 12)}), so nothing shows that its migrations run on the stored data`,
      1,
      "gate",
      {
        hint: fixedText`run update prepare --env ${literal(ctx.envName)} for this release, then deploy what it was run with`,
      },
    );
  }
  await askMissingEnv(ctx, release);
  return {
    receipt,
    ordinary,
    planHash,
    preflight,
    accepts: previous?.state === "verified" ? previous.runId : null,
    configuration: release?.fingerprint ?? null,
  };
}
