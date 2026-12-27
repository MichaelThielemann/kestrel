import type {
  CrashEvent,
  ReadyProbe,
  ReleaseSource,
  StagedDroplet,
  TargetPreflight,
} from "@michaelthielemann/kestrel-ops";
import { OpsError } from "@michaelthielemann/kestrel-ops";
import { CfUnfinished, type CfResult } from "./cf.ts";
import { get, reads, runningInstances } from "./reads.ts";
import { CfApiError, type CfSession } from "./session.ts";

/** How long one readiness check may take before it counts as unverifiable, in milliseconds. */
export const PROBE_TIMEOUT_MS = 5000;

/** How long uploading a package may take, in milliseconds. */
export const PACKAGE_TIMEOUT_MS = 600_000;

/** How long staging a package may take, in milliseconds. */
export const STAGING_TIMEOUT_MS = 1_800_000;

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const CRASH_EVENT = /crash/;

const RECENT_EVENTS_MS = 60_000;

/**
 * The desired and running instances of the app's web process, an active deployment, the health check type and whether
 * a `readyUrl` lets {@link probeReady} check readiness. It also makes, as reads only, the requests of the later steps
 * of an update that run before the stop and in the downtime window, with the same paths, filters and schemas as
 * those steps (the app, its current droplet, droplets, revisions and environment variables, the web process as the
 * configuration record reads it, and the audit events of the last minute), and refuses with exit 1 when the platform
 * answers one of them with an error or an unexpected document. It writes nothing.
 */
export async function preflight(session: CfSession): Promise<TargetPreflight> {
  const guid = await session.appGuid();
  const deployments = await get(session, reads.activeDeployments(guid));
  const process = await get(session, reads.webProcess(guid));
  const stats = await get(session, reads.webStats(guid));
  await answersLaterReads(session, guid);
  const active = deployments.resources[0];
  return {
    instances: process.instances,
    running: runningInstances(stats),
    activeDeployment: active === undefined ? null : `${active.strategy ?? "deployment"} ${active.guid}`,
    healthCheck: process.health_check?.type ?? "port",
    readinessChecked: session.config.readyUrl !== undefined,
  };
}

async function answersLaterReads(session: CfSession, guid: string): Promise<void> {
  const asked: Array<() => Promise<unknown>> = [
    () => get(session, reads.app(guid)),
    () => get(session, reads.currentDroplet(guid)).catch(tolerateMissing),
    () => get(session, reads.droplets(guid)),
    () => get(session, reads.revisions(guid)),
    () => get(session, reads.newestRevision(guid)),
    () => get(session, reads.environmentVariables(guid)),
    () => get(session, reads.webProcessConfiguration(guid)),
    () => get(session, reads.events(guid, session.deps.clock() - RECENT_EVENTS_MS)),
  ];
  for (const ask of asked) {
    try {
      await ask();
    } catch (error) {
      if (!(error instanceof CfApiError)) throw error;
      throw new OpsError(
        `the platform does not answer a request the update makes later: ${error.message}`,
        1,
        "target",
        { cause: error },
      );
    }
  }
}

function tolerateMissing(error: unknown): null {
  if (error instanceof CfApiError && error.titles.includes("CF-ResourceNotFound")) return null;
  throw error;
}

async function runStep(
  session: CfSession,
  args: readonly string[],
  timeoutMs: number,
  what: string,
): Promise<CfResult> {
  await session.confirmTarget();
  try {
    return await session.run(args, { timeoutMs });
  } catch (error) {
    if (error instanceof CfUnfinished)
      throw new OpsError(
        `${what} for ${session.app} did not finish: ${error.message}; the running app was not changed`,
        1,
        "target",
        { cause: error },
      );
    throw error;
  }
}

/**
 * Uploads `release.dir` as a new package of the app and stages it into a droplet (`cf create-package`, then
 * `cf stage-package`), while the app keeps running; the app's state, droplet and configuration stay as they were,
 * also when staging fails.
 */
export async function stagePackage(session: CfSession, release: ReleaseSource): Promise<StagedDroplet> {
  const created = await runStep(
    session,
    ["create-package", session.app, "-p", release.dir],
    PACKAGE_TIMEOUT_MS,
    "cf create-package",
  );
  if (created.code !== 0)
    throw new OpsError(
      `cf create-package for ${session.app} exited with ${created.code}; the running app was not changed`,
      1,
      "target",
      { output: created.complaint },
    );
  const pkg = /package with guid\W+([0-9a-f-]{36})/i.exec(created.stdout)?.[1] ?? GUID.exec(created.stdout)?.[0];
  if (pkg === undefined)
    throw new OpsError(
      `cf create-package for ${session.app} ended without an error but named no package guid, so there is nothing to stage; the running app was not changed`,
      1,
      "target",
    );
  const staged = await runStep(
    session,
    ["stage-package", session.app, "--package-guid", pkg],
    STAGING_TIMEOUT_MS,
    "cf stage-package",
  );
  if (staged.code !== 0)
    throw new OpsError(
      `staging failed: cf stage-package for ${session.app} exited with ${staged.code}; the running app was not changed`,
      1,
      "target",
      { hint: `run cf logs ${session.app} --recent, which shows the staging output` },
    );
  const droplet = /droplet guid:\s*([0-9a-f-]{36})/i.exec(staged.stdout)?.[1];
  if (droplet === undefined)
    throw new OpsError(
      `cf stage-package for ${session.app} ended without an error but named no droplet guid, so there is nothing to deploy; the running app was not changed`,
      1,
      "target",
    );
  return { droplet, package: pkg, stagedAt: session.deps.clock() };
}

function parsedBody(body: string): object | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

const readyFalse = (body: string): boolean => Reflect.get(parsedBody(body) ?? {}, "ready") === false;

function booting(body: string): boolean {
  const parsed = parsedBody(body) ?? {};
  return Reflect.get(parsed, "state") === "booting" || Reflect.get(parsed, "code") === "booting";
}

/**
 * One readiness check against `readyUrl` once an instance runs: 200 is `ready`; 503 with a JSON body whose `state` or
 * `code` is `"booting"` is `starting`; any other 503, a JSON body with `ready: false` or another 5xx is `not-ready`;
 * any other answer, such as a redirect, 401, 403, 404 or 429, a 200 whose body cannot be read, a timeout or no
 * connection is `unverifiable`. Without `readyUrl` an instance in state `RUNNING` is
 * `ready`. A 200 whose body is not a JSON object is `ready` with a `note`. `timeoutMs` bounds the request, {@link PROBE_TIMEOUT_MS} by default.
 */
export async function probeReady(session: CfSession, options: { timeoutMs?: number } = {}): Promise<ReadyProbe> {
  const stats = await get(session, reads.webStats(await session.appGuid()));
  if (!stats.resources.some((r) => r.state === "RUNNING"))
    return { outcome: "unverifiable", status: null, reason: "no instance runs" };
  const url = session.config.readyUrl;
  if (url === undefined) return { outcome: "ready", status: 200 };
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, { signal, redirect: "manual" });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      outcome: "unverifiable",
      status: null,
      reason: timedOut ? `no answer within ${timeoutMs} ms` : "no connection",
      unanswered: true,
    };
  }
  const status = response.status;
  const body = await response.text().catch(() => null);
  if (body === null && status === 200)
    return { outcome: "unverifiable", status, reason: "the body of the readiness answer could not be read" };
  if (status === 200) {
    if (readyFalse(body ?? "")) return { outcome: "not-ready", status };
    return parsedBody(body ?? "") === null
      ? {
          outcome: "ready",
          status,
          note: "the body of the readiness answer is not a JSON object, so a proxy may have cut it; the status 200 decides",
        }
      : { outcome: "ready", status };
  }
  if (status === 503 && booting(body ?? "")) return { outcome: "starting", status };
  if (status >= 500) return { outcome: "not-ready", status };
  return {
    outcome: "unverifiable",
    status,
    reason:
      status === 401 || status === 403
        ? "the readiness check is not allowed from here"
        : `the readiness check answered ${status}`,
  };
}

const text = (data: Record<string, unknown> | null | undefined, name: string): string | null => {
  const value = data?.[name];
  return typeof value === "string" && value !== "" ? value : null;
};

/** The app's crash events (`audit.app.process.crash` and failed starts) at or after `since`. */
export async function crashEvents(session: CfSession, since: number): Promise<CrashEvent[]> {
  const guid = await session.appGuid();
  const events = await get(session, reads.events(guid, since));
  return events.resources
    .filter((e) => CRASH_EVENT.test(e.type) && Date.parse(e.created_at) >= since)
    .map((e) => ({
      at: Date.parse(e.created_at),
      type: e.type,
      reason: text(e.data, "exit_description") ?? text(e.data, "reason"),
    }))
    .sort((a, b) => a.at - b.at);
}
