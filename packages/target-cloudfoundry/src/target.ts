import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import {
  commandRunner,
  OpsError,
  Redactor,
  resolveCredential,
  type TargetDeps,
  type TargetFacts,
  type TargetFactory,
  type TargetStatus,
  type UpdateTarget,
} from "@michaelthielemann/kestrel-ops";
import { cfRunner, CfUnfinished, type CfResult, type CfRunner } from "./cf.ts";
import { parseConfig, type CloudFoundryConfig } from "./config.ts";
import { mayShowComplaint, schemaFindings, shownComplaint } from "./complaint.ts";
import { compareSecrets, readConfiguration, restoreConfiguration } from "./configuration.ts";
import { deleteDroplet, listDroplets, listRevisions, restoreDroplet, saveDroplet } from "./droplets.ts";
import { appManifest, manifestEnv, withManifestFiles } from "./manifest.ts";
import { installedPackages } from "./packages.ts";
import { get as getRead, reads, runningInstances, type CfRead } from "./reads.ts";
import { CfApiError, noJsonMessage, splitHeaders, type CfSession } from "./session.ts";
import { crashEvents, preflight, probeReady, stagePackage } from "./staging.ts";

/** An {@link UpdateTarget} for one app in a Cloud Foundry space, with the steps an update performs while it is stopped. */
export interface CloudFoundryTarget extends UpdateTarget {
  readonly transport: "promote";
  readonly config: CloudFoundryConfig;
  /**
   * Applies the app's entry of `manifest` while the app is stopped, through `cf apply-manifest --vars-file` with
   * the `((name))` values from `vars` in a file only this user can read, removed afterwards. Other applications of
   * the manifest are left out.
   */
  applyManifest(): Promise<void>;
  /** Makes droplet `guid` the app's current droplet while the app is stopped. */
  setDroplet(guid: string): Promise<void>;
}

/** What {@link cloudFoundryTarget} takes besides its configuration; the defaults suit a real run. */
export interface CloudFoundryOptions {
  /** The environment cf runs in and `{ env }` variables are read from. Default: `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Pause between two status reads while waiting, in milliseconds. Default 2000. */
  pollMs?: number;
  /** How long a stop may take to show no running instance, in milliseconds. Default 120000. */
  stopTimeoutMs?: number;
  /** How long a failing status read before a start is repeated, in milliseconds. Default 30000. */
  readTimeoutMs?: number;
  /** How long one `cf curl` may run before it counts as a failed call, in milliseconds. Default 120000. */
  callTimeoutMs?: number;
  /**
   * The pauses before each repeat of a failed read, in milliseconds; a read is tried once more than the list is long.
   * A read is a `GET` of the v3 API through `cf curl`, `cf target` or `cf app --guid`. It is repeated when cf exits
   * with an error, or when `cf curl` answers no JSON, a document of another shape, `CF-ServiceUnavailable` or
   * `CF-RateLimitExceeded`; never a call that writes, one that did not finish in time or ended by a signal, nor
   * another error the API names. The last try of a `GET` asks cf for the response headers (`cf curl -i`), so its
   * error names the HTTP status. Default `[2000, 5000]`.
   */
  retryDelaysMs?: readonly number[];
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const actionSchema = z.object({ state: z.string() });
const currentDropletSchema = z.object({ data: z.object({ guid: z.string() }).nullable() });
const eventsSchema = z.object({ resources: z.array(z.object({ type: z.string(), created_at: z.string() })) });

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
const hintOf = (cause: unknown): string | undefined => (cause instanceof OpsError ? cause.hint : undefined);

const RETRIED_TITLES: ReadonlySet<string> = new Set(["CF-ServiceUnavailable", "CF-RateLimitExceeded"]);

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text) ?? null;
  } catch {
    return undefined;
  }
};

type Attempt<T> = { ok: true; value: T } | { ok: false; error: CfApiError; again: boolean };

const EVIDENCE_EVENT = /stop|crash/;
const TEARDOWN_LINE = /teardown|seal|replication/i;
const FAILURE_WORD = /error|fail|timeout|timed out|killed/i;

/** Builds a target for the app named in `raw`; see {@link CloudFoundryTarget}. */
export function cloudFoundryTarget(
  raw: Record<string, unknown>,
  deps: TargetDeps,
  options: CloudFoundryOptions = {},
): Promise<CloudFoundryTarget> {
  return targetOnRunner(raw, deps, options, cfRunner(options.env ?? process.env, deps.redact));
}

/** {@link cloudFoundryTarget} on a runner other than the `cf` executable of `PATH`; kept out of the package entry. */
export async function targetOnRunner(
  raw: Record<string, unknown>,
  deps: TargetDeps,
  options: CloudFoundryOptions,
  run: CfRunner,
): Promise<CloudFoundryTarget> {
  const config = parseConfig(raw);
  const env = options.env ?? process.env;
  const pollMs = options.pollMs ?? 2000;
  const { app } = config;
  let guidOnce: Promise<string> | null = null;

  const readTimeoutMs = options.readTimeoutMs ?? 30_000;

  const retryDelaysMs = options.retryDelaysMs ?? [2000, 5000];

  const runRepeated = async (args: readonly string[]): Promise<CfResult> => {
    for (let attempt = 0; ; attempt++) {
      const result = await run(args);
      const pause = retryDelaysMs[attempt];
      if (result.code === 0 || pause === undefined) return result;
      await sleep(pause);
    }
  };

  const retarget = `cf target -o ${config.org} -s ${config.space}`;

  const resolveGuid = async (): Promise<string> => {
    const current = await runRepeated(["target"]);
    if (current.code !== 0)
      throw new OpsError(`cf is not logged in or has no target (cf target exited with ${current.code})`, 2, "target", {
        hint: `log in with cf login, then run ${retarget}`,
        output: current.complaint,
      });
    const org = /^org:\s*(.*?)\s*$/im.exec(current.stdout)?.[1] ?? "";
    const space = /^space:\s*(.*?)\s*$/im.exec(current.stdout)?.[1] ?? "";
    if (org !== config.org || space !== config.space)
      throw new OpsError(
        `cf targets org ${org || "(none)"} and space ${space || "(none)"}, the environment names org ${config.org} and space ${config.space}`,
        2,
        "target",
        { hint: `run ${retarget}` },
      );
    const found = await runRepeated(["app", app, "--guid"]);
    const guid = found.stdout.trim();
    if (found.code !== 0)
      throw new OpsError(
        `cf app ${app} --guid exited with ${found.code}: ${config.org}/${config.space} holds no app ${app}, or the cf session has expired`,
        2,
        "target",
        { hint: "log in again with cf login, or correct the app of the environment", output: found.complaint },
      );
    if (!GUID.test(guid))
      throw new OpsError(
        `cf app ${app} --guid answered no app guid, so the app cannot be told from another one of the same name`,
        2,
        "target",
        { hint: `run cf app ${app} --guid to see what it answers` },
      );
    return guid;
  };

  const appGuid = async (): Promise<string> => {
    guidOnce ??= resolveGuid();
    try {
      return await guidOnce;
    } catch (error) {
      guidOnce = null;
      throw error;
    }
  };

  const confirmTarget = async (): Promise<void> => {
    const guid = await appGuid();
    const now = await resolveGuid();
    if (now !== guid)
      throw new OpsError(
        `the app ${app} in ${config.org}/${config.space} has the guid ${now}, not ${guid} as when this run began: it was deleted and created again, or cf reaches another platform`,
        2,
        "target",
        { hint: `check it with ${retarget} and cf app ${app}` },
      );
  };

  const callOnce = async <T>(
    path: string,
    schema: z.ZodType<T>,
    method: string,
    data: string | undefined,
    withHeaders: boolean,
  ): Promise<Attempt<T>> => {
    const args =
      method === "GET"
        ? ["curl", path, ...(withHeaders ? ["-i"] : [])]
        : ["curl", path, "-X", method, ...(data === undefined ? [] : ["-d", data])];
    const result = await run(args, { timeoutMs: options.callTimeoutMs ?? 120_000 }).catch((error: unknown) => {
      throw error instanceof CfUnfinished ? new CfApiError(error.message, [], { cause: error }) : error;
    });
    const { status, body: text } = withHeaders ? splitHeaders(result.stdout) : { status: null, body: result.stdout };
    const http = status === null ? "" : ` (HTTP ${status})`;
    if (result.code !== 0)
      return {
        ok: false,
        again: true,
        error: new CfApiError(
          `cf ${(method === "GET" ? ["curl", path] : ["curl", "-X", method, path]).join(" ")} exited with ${result.code}${http}`,
          [],
          { output: result.complaint },
        ),
      };
    const body = parsedJson(text) ?? (withHeaders ? parsedJson(result.stdout) : undefined);
    if (body === undefined)
      return { ok: false, again: true, error: new CfApiError(noJsonMessage(path, text, status, deps.redact)) };
    const errors: unknown = Reflect.get(Object(body), "errors");
    if (Array.isArray(errors) && errors.length > 0) {
      const texts = (member: string): string[] =>
        errors
          .map((e: unknown): unknown => Reflect.get(Object(e), member))
          .filter((t): t is string => typeof t === "string");
      const titles = texts("title");
      const output = mayShowComplaint(args)
        ? shownComplaint(
            texts("detail")
              .filter((detail) => !titles.includes(detail))
              .join("; "),
            deps.redact,
          )
        : undefined;
      return {
        ok: false,
        again: titles.some((title) => RETRIED_TITLES.has(title)),
        error: new CfApiError(`cf curl ${path} answered ${titles.join(", ") || "an error"}${http}`, titles, { output }),
      };
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success)
      return {
        ok: false,
        again: true,
        error: new CfApiError(
          `cf curl ${path} answered an unexpected document${http}: ${schemaFindings(parsed.error)}`,
        ),
      };
    return { ok: true, value: parsed.data };
  };

  const api = async <T>(path: string, schema: z.ZodType<T>, method = "GET", data?: string): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const pause = method === "GET" ? retryDelaysMs[attempt] : undefined;
      const outcome = await callOnce(path, schema, method, data, method === "GET" && pause === undefined);
      if (outcome.ok) return outcome.value;
      if (pause === undefined || !outcome.again) throw outcome.error;
      await sleep(pause);
    }
  };

  const get = <T>(read: CfRead<T>): Promise<T> => getRead({ api }, read);

  const requireOneInstance = async (guid: string): Promise<number> => {
    const deployments = await get(reads.activeDeployments(guid));
    if (deployments.resources.length > 0)
      throw new OpsError(`a deployment of ${app} is in progress, such as a rolling push`, 1, "target", {
        hint: `wait until it has ended; cf cancel-deployment ${app} ends it and goes back to the release before it`,
      });
    const process = await get(reads.webProcess(guid));
    const stats = await get(reads.webStats(guid));
    const running = runningInstances(stats);
    const instances = Math.max(process.instances, running);
    if (instances > 1)
      throw new OpsError(
        `${app} is scaled to ${instances} instances; backup and restore need exactly one, since a second one goes on writing`,
        1,
        "target",
        { hint: `run cf scale ${app} -i 1` },
      );
    if (process.instances === 0)
      throw new OpsError(`${app} is scaled to 0 instances; backup and restore need exactly one`, 1, "target", {
        hint: `run cf scale ${app} -i 1, after cf stop ${app} to keep it offline: scaling a stopped app does not start it`,
      });
    return running;
  };

  const status = async (): Promise<TargetStatus> => {
    const guid = await appGuid();
    const running = await requireOneInstance(guid);
    const { state } = await get(reads.app(guid));
    return { state: state === "STARTED" ? "started" : state === "STOPPED" ? "stopped" : "unknown", instances: running };
  };

  const readRepeated = async (): Promise<TargetStatus> => {
    const deadline = deps.clock() + readTimeoutMs;
    for (;;) {
      try {
        return await status();
      } catch (error) {
        if (!(error instanceof CfApiError) || deps.clock() >= deadline) throw error;
      }
      await sleep(pollMs);
    }
  };

  const requireStopped = async (step: string): Promise<void> => {
    const now = await status();
    if (now.state !== "stopped" || now.instances > 0)
      throw new OpsError(
        `refusing to ${step} while ${app} is ${now.state} with ${now.instances} instance(s)`,
        1,
        "target",
        { hint: "stop it first" },
      );
  };

  const instanceRuns = async (): Promise<boolean> => {
    const stats = await get(reads.webStats(await appGuid()));
    return stats.resources.some((r) => r.state === "RUNNING");
  };

  const answersReady = async (): Promise<boolean> => {
    if (config.readyUrl === undefined) return true;
    try {
      return (await fetch(config.readyUrl, { signal: AbortSignal.timeout(5000) })).status === 200;
    } catch {
      return false;
    }
  };

  const releaseManifest = (): { text: string; vars: string[] } => {
    if (config.manifest === undefined)
      throw new OpsError(
        "target cloudfoundry: manifest is not set, so there is no entry of the app to apply",
        2,
        "target",
        { hint: "set target.manifest of the environment" },
      );
    const manifest = appManifest(resolve(deps.root, config.manifest), app);
    const missing = manifest.vars.filter((name) => config.vars[name] === undefined);
    if (missing.length > 0)
      throw new OpsError(
        `${config.manifest}: target.vars names no source for ${missing.map((name) => `((${name}))`).join(", ")}, so the manifest cannot be filled in`,
        2,
        "target",
        { hint: "name the environment variable or the command each value comes from under target.vars" },
      );
    return manifest;
  };

  const resolveVars = async (vars: readonly string[]): Promise<Record<string, string>> => {
    const redactor = new Redactor();
    const runCommand = commandRunner();
    const values: Record<string, string> = {};
    for (const name of vars) {
      const source = config.vars[name];
      if (source !== undefined)
        values[name] = await resolveCredential(source, `target.vars.${name}`, redactor, env, runCommand);
    }
    return values;
  };

  const session: CfSession = {
    app,
    config,
    deps,
    env,
    pollMs,
    run,
    api,
    appGuid,
    confirmTarget,
    requireStopped,
    status,
  };

  const target: CloudFoundryTarget = {
    transport: "promote",
    ...(config.readyUrl === undefined ? {} : { readyUrl: config.readyUrl }),
    config,

    async describe(): Promise<TargetFacts> {
      const guid = await appGuid();
      await requireOneInstance(guid);
      const droplet = await get(reads.currentDroplet(guid)).catch((error: unknown) => {
        if (error instanceof CfApiError && error.titles.includes("CF-ResourceNotFound")) return null;
        throw error;
      });
      const revisions = await get(reads.newestRevision(guid));
      const latest = revisions.resources[0];
      const variables = await get(reads.environmentVariables(guid));
      return {
        kind: "cloudfoundry",
        packages: installedPackages(resolve(deps.root, config.dir)),
        packagesFrom: resolve(deps.root, config.dir),
        org: config.org,
        space: config.space,
        app,
        appGuid: guid,
        droplet: droplet?.guid ?? null,
        revision: latest === undefined ? null : { guid: latest.guid, version: latest.version },
        envNames: Object.keys(variables.var ?? {}).sort(),
      };
    },

    status,

    async stop() {
      const before = await status();
      const requestedAt = deps.clock();
      try {
        await api(`/v3/apps/${await appGuid()}/actions/stop`, actionSchema, "POST");
      } catch (error) {
        const after = await readRepeated().catch(() => null);
        if (after?.state !== "stopped")
          throw new OpsError(
            `stopping ${app} failed: ${messageOf(error)}; it may still run or be stopped, and cf start ${app} in ${config.org}/${config.space} starts it again`,
            1,
            "target",
            { hint: hintOf(error) ?? `run cf app ${app} to see whether it stopped`, cause: error },
          );
      }
      const graceMs = before.instances > 0 ? config.stopGraceSeconds * 1000 : 0;
      let sawShutdown = false;
      const timeoutMs = options.stopTimeoutMs ?? 120_000;
      const deadline = deps.clock() + timeoutMs;
      for (;;) {
        let seen: string;
        try {
          const now = await status();
          if (now.state === "stopped" && now.instances === 0) {
            const left = sawShutdown ? 0 : requestedAt + graceMs - deps.clock();
            if (left > 0) await sleep(left);
            return { stoppedAt: deps.clock() };
          }
          if (now.state === "stopped") sawShutdown = true;
          seen = `reports ${now.state} with ${now.instances} instance(s)`;
        } catch (error) {
          seen = `could not be read: ${messageOf(error)}`;
        }
        if (deps.clock() >= deadline)
          throw new OpsError(
            `${app} was stopped, and ${Math.round(timeoutMs / 1000)} s later its state ${seen}; it stays stopped until it is started again with cf start ${app} in ${config.org}/${config.space}`,
            1,
            "target",
          );
        await sleep(pollMs);
      }
    },

    async start() {
      let now: TargetStatus;
      try {
        now = await readRepeated();
      } catch (error) {
        if (!(error instanceof CfApiError)) throw error;
        throw new OpsError(
          `the state of ${app} could not be read before the start: ${messageOf(error)}; it stays as it is until it is started with cf start ${app} in ${config.org}/${config.space}`,
          1,
          "target",
          { cause: error },
        );
      }
      if (now.state === "started" && now.instances > 0)
        throw new OpsError(`${app} is already running, so it was not started`, 1, "target");
      try {
        await api(`/v3/apps/${await appGuid()}/actions/start`, actionSchema, "POST");
      } catch (error) {
        const after = await status().catch(() => null);
        if (after?.state === "started") return;
        throw new OpsError(`starting ${app} failed: ${messageOf(error)}`, 1, "target", {
          hint: hintOf(error) ?? `run cf logs ${app} --recent, which shows why`,
          cause: error,
        });
      }
    },

    async waitReady(timeoutMs) {
      const deadline = deps.clock() + timeoutMs;
      for (;;) {
        let runs = false;
        try {
          runs = await instanceRuns();
        } catch (error) {
          if (!(error instanceof CfApiError)) throw error;
        }
        if (runs && (await answersReady())) return true;
        if (deps.clock() >= deadline) return false;
        await sleep(pollMs);
      }
    },

    async stopEvidence() {
      const guid = await appGuid();
      const lines: string[] = [];
      try {
        const events = await api(
          `/v3/audit_events?target_guids=${guid}&order_by=-created_at&per_page=20`,
          eventsSchema,
        );
        for (const event of events.resources.filter((e) => EVIDENCE_EVENT.test(e.type)).slice(0, 5))
          lines.push(`${event.created_at} ${event.type}`);
      } catch (error) {
        lines.push(`the platform events of ${app} could not be read: ${messageOf(error)}`);
      }
      let logs: CfResult | null = null;
      try {
        await confirmTarget();
        logs = await run(["logs", app, "--recent"], { timeoutMs: 60_000 });
      } catch (error) {
        lines.push(`the logs of ${app} were not read: ${messageOf(error)}`);
      }
      if (logs === null) return lines;
      if (logs.code !== 0) lines.push(`cf logs ${app} --recent exited with ${logs.code}`);
      else
        for (const line of (deps.redact?.(logs.stdout) ?? logs.stdout)
          .split("\n")
          .filter((l) => TEARDOWN_LINE.test(l) && FAILURE_WORD.test(l))
          .slice(-5))
          lines.push(line.trim().slice(0, 300));
      return lines;
    },

    async applyManifest() {
      const { text, vars } = releaseManifest();
      await requireStopped("apply the manifest");
      const values = await resolveVars(vars);
      await withManifestFiles(text, values, async (manifestFile, varsFile) => {
        await confirmTarget();
        const args = ["apply-manifest", "-f", manifestFile, "--vars-file", varsFile];
        const result = await run(args, { timeoutMs: 600_000 });
        if (result.code !== 0)
          throw new OpsError(
            `cf apply-manifest for ${app} exited with ${result.code}; the app stays stopped, with the configuration it had or a part of the new one, and what cf said is not shown, since it can hold values of the manifest`,
            1,
            "target",
            {
              hint: `compare the entry of ${app} in ${config.manifest ?? "the manifest"} with the quota, the routes and the services of ${config.org}/${config.space}`,
            },
          );
      });
    },

    async checkReleaseConfiguration(_release, options) {
      if (config.manifest === undefined) return { fingerprint: null, env: {} };
      const { text, vars } = releaseManifest();
      if (options.resolveSources) await resolveVars(vars);
      const sources = Object.fromEntries(vars.map((name) => [name, config.vars[name] ?? null]));
      return {
        fingerprint: createHash("sha256")
          .update(JSON.stringify({ manifest: text, sources }))
          .digest("hex"),
        env: Object.fromEntries(
          Object.entries(manifestEnv(text)).map(([name, value]) => [name, value !== null && value !== ""]),
        ),
      };
    },

    async setDroplet(guid) {
      if (!GUID.test(guid)) throw new OpsError(`${guid} is not a droplet guid`, 2, "target");
      await requireStopped("set the droplet");
      await api(
        `/v3/apps/${await appGuid()}/relationships/current_droplet`,
        currentDropletSchema,
        "PATCH",
        JSON.stringify({ data: { guid } }),
      );
    },

    async currentDroplet() {
      const droplet = await get(reads.currentDroplet(await appGuid())).catch((error: unknown) => {
        if (error instanceof CfApiError && error.titles.includes("CF-ResourceNotFound")) return null;
        throw error;
      });
      return droplet?.guid ?? null;
    },

    async applyReleaseConfiguration() {
      if (config.manifest !== undefined) await target.applyManifest();
    },

    preflight: () => preflight(session),
    stage: (release) => stagePackage(session, release),
    readConfiguration: (secretNames) => readConfiguration(session, secretNames),
    compareSecrets: (salt, fingerprints) => compareSecrets(session, salt, fingerprints),
    restoreConfiguration: (recorded) => restoreConfiguration(session, recorded),
    probeReady: () => probeReady(session),
    crashEvents: (since) => crashEvents(session, since),
    listDroplets: () => listDroplets(session),
    listRevisions: () => listRevisions(session),
    deleteDroplet: (guid) => deleteDroplet(session, guid),
    saveDroplet: (guid, file) => saveDroplet(session, guid, file),
    restoreDroplet: (file) => restoreDroplet(session, file),
  };
  return target;
}

/** The factory kestrel-ops imports for `"adapter": "@michaelthielemann/kestrel-target-cloudfoundry"`. */
export const createTarget: TargetFactory = (config, deps) => cloudFoundryTarget(config, deps);
