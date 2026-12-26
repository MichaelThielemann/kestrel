import { join } from "node:path";
import { boundaryCast } from "../../packages/core/src/cast.ts";
import { definePipeline } from "../../packages/core/src/definePipeline.ts";
import { isRecord } from "../../packages/core/src/guards.ts";
import { boot, loadConfig, loadModules, loadPipelines, type Logger } from "../../packages/core/src/index.ts";
import { withDataIn } from "../exampleData.ts";

export type Json = Record<string, unknown>;

/** What a write answered: refused for what its body holds, or the document. */
export type Answer = { refused: true } | { json: Json };

/** The running example, asked over HTTP as its administrator. */
export interface Site {
  /** Sends a write whose body holds the value under test. Any answer but 200 and 400 is an error. */
  write(method: string, path: string, body: Json | FormData, token?: string): Promise<Answer>;
  /** Any other request, which must succeed. */
  ask(method: string, path: string, body?: Json | FormData): Promise<Json>;
  /** The token of a sign-in, or undefined for a name and a password that match no account. */
  signIn(username: string, password: string): Promise<string | undefined>;
  stop(): Promise<void>;
}

const ADMIN = { username: "admin", password: "kestrel-demo" };
const RENEW_AFTER_MS = 120_000;
const NO_LIMIT = 1_000_000;

const NOT_IN_THE_EXAMPLE = [
  { http: "POST /import/users/:id", pipeline: "importUser", steps: ["authz.require:users.manage", "authz.validateRoles:roles", "authn.importUser"] },
  { http: "POST /import/media/:id", pipeline: "importMedia", steps: ["authz.require:media.write", "sanitize.svg", "media.uploadWithId"] },
  { http: "POST /import/media/:id/texts", pipeline: "importMediaTexts", steps: ["authz.require:media.write", "media.importTexts"] },
  { http: "PUT /media/:id/file", pipeline: "replaceMedia", steps: ["authz.require:media.write", "sanitize.svg", "media.replace"] },
];
const NEWS_WORKFLOW = { collections: { news: { template: "default", transitions: { publish: { from: "draft", to: "published", schedulable: true, comment: "optional" } } } } };

function configured({ use, config }: { use: string; config?: unknown }): unknown {
  if (use.endsWith("/kestrel-workflow-default")) return NEWS_WORKFLOW;
  if (!isRecord(config)) return config;
  if (use.endsWith("/kestrel-media-default")) return { ...config, replaceOriginals: true };
  if (use.endsWith("/kestrel-authn-multi")) return { ...config, hashFormat: "scrypt" };
  if (!isRecord(config.buckets)) return config;
  return { ...config, buckets: Object.fromEntries(Object.entries(config.buckets).map(([name, bucket]) => [name, isRecord(bucket) ? { ...bucket, limit: NO_LIMIT } : bucket])) };
}

/**
 * Starts the example of the repository on a free port, with its data under `data`. It gets a route for the steps that
 * write and that it has no pipeline for, files that can be replaced, no limit on sign-ins, the password hash that costs
 * less, and a workflow that takes a comment when it publishes and none when it takes back.
 */
export async function startSite(root: string, data: string, logger: Logger): Promise<Site> {
  const example = join(root, "examples", "minimal");
  const own = withDataIn(await loadConfig(join(example, "kestrel.config.ts")), data);
  const config = {
    ...own,
    http: { ...(isRecord(own.http) ? own.http : {}), port: 0, host: "127.0.0.1" },
    modules: own.modules.map((module) => ({ ...module, config: configured(module) })),
    triggers: [...own.triggers, ...NOT_IN_THE_EXAMPLE.map(({ http, pipeline }) => ({ http, pipeline }))],
  };
  const added = NOT_IN_THE_EXAMPLE.map(({ pipeline, steps }) => definePipeline({ name: pipeline, steps: ["authn.requireUser", "authz.requireRole", ...steps] }));
  const pipelines = [...(await loadPipelines(example, own.pipelinesDir ?? "./pipelines")), ...added];
  const kestrel = await boot({ config, modules: await loadModules(example, own), pipelines, logger, root: example, validateOutput: true });
  const { http } = await kestrel.start();
  const base = `http://127.0.0.1:${http?.port ?? 0}`;

  const send = async (method: string, path: string, body?: Json | FormData, token?: string): Promise<{ status: number; json: Json }> => {
    const headers = { ...(token === undefined ? {} : { authorization: `Bearer ${token}` }), ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }) };
    const response = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, json: text === "" ? {} : boundaryCast<Json>(JSON.parse(text), "json") };
  };
  const problem = (method: string, path: string, { status, json }: { status: number; json: Json }): Error => new Error(`${method} ${path.replaceAll(/[0-9a-f-]{36}/g, ":id")} answered ${status} ${String(json.code)}: ${String(json.error)}`);

  let session = { token: "", since: 0 };
  const tokenNow = async (): Promise<string> => {
    if (Date.now() - session.since < RENEW_AFTER_MS) return session.token;
    const answer = await send("POST", "/login", ADMIN);
    if (answer.status !== 200) throw problem("POST", "/login", answer);
    session = { token: String(answer.json.token), since: Date.now() };
    return session.token;
  };

  return {
    write: async (method, path, body, token) => {
      const answer = await send(method, path, body, token ?? (await tokenNow()));
      if (answer.status === 400) return { refused: true };
      if (answer.status !== 200) throw problem(method, path, answer);
      return { json: answer.json };
    },
    ask: async (method, path, body) => {
      const answer = await send(method, path, body, await tokenNow());
      if (answer.status !== 200) throw problem(method, path, answer);
      return answer.json;
    },
    signIn: async (username, password) => {
      const answer = await send("POST", "/login", { username, password });
      if (answer.status !== 200 && answer.status !== 401) throw problem("POST", "/login", answer);
      return answer.status === 200 ? String(answer.json.token) : undefined;
    },
    stop: async () => {
      await kestrel.stop();
    },
  };
}
