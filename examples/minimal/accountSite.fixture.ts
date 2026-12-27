import { rmSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, afterEach, expect } from "vitest";
import { z } from "zod";
import {
  boot,
  defineModule,
  silentLogger,
  type Kestrel,
  type Logger,
  type ModuleDefinition,
} from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { ok } from "@michaelthielemann/kestrel/result";
import authn from "@michaelthielemann/kestrel-authn-multi";
import authz from "@michaelthielemann/kestrel-authz-roles";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import events from "@michaelthielemann/kestrel-events-inmemory";
import persistence from "@michaelthielemann/kestrel-persistence-sqlite";
import { tempDir } from "../../test-fixtures/tempDir.ts";

export type Json = Record<string, unknown>;

export const PASSWORD = "a-long-enough-password";
export const ROLES = { owner: ["*"], manager: ["users.manage", "pages.*"], member: ["pages.read"] };
export const BOOTSTRAP = { username: "first", passwordHash: hashPassword(PASSWORD), roles: ["owner"] };
export const MAY = ["authn.requireUser", "authz.requireRole", "authz.require:users.manage"];

const PIPELINES: Record<string, PipelineDefinition["steps"]> = {
  login: ["authn.login"],
  signUp: ["authn.createUser", "authz.fields:signUps?shape=item"],
  me: ["authn.requireUser", "authn.loadIdentity"],
  createUser: [...MAY, "authn.createUser"],
  updateUser: [...MAY, { atomic: ["authn.updateUser"] }],
  setPassword: [...MAY, "authn.setPassword"],
  siteDeactivates: [{ atomic: ["authn.deactivateUser"] }],
};

const dirs: string[] = [];
const running: Kestrel[] = [];

/** A booted site whose pipelines answer without a transport in front of them. */
export interface Site {
  kestrel: Kestrel;
  lines: string[];
  raised: Json[];
  run(
    name: string,
    input?: {
      token?: string | undefined;
      id?: string;
      params?: Record<string, string>;
      body?: Json;
      kind?: "http" | "cron";
    },
  ): Promise<{ status: number; code?: string; details: Json; result: Json }>;
  login(username: string, password?: string): Promise<string | undefined>;
  add(token: string | undefined, username: string, roles: string[]): Promise<string>;
}

export interface Options {
  dir?: string;
  authnConfig?: Json;
  pipelines?: Record<string, PipelineDefinition["steps"]>;
  /** The path of a pipeline in place of `/<name>/:id`. */
  paths?: Record<string, string>;
  /** What `authz/roles` declares in place of an owner, a manager and a member. */
  roles?: Record<string, string[]>;
  /** The module that grants rights in place of `authz/roles`. */
  rights?: [string, ModuleDefinition, Json];
  /** A module of the site beside the others. */
  own?: ModuleDefinition;
}

/** Boots accounts, roles and events over a store in `dir`, a directory of its own by default. `pipelines` adds to the ones every test needs, or stands in for one of the same name. */
export async function site({
  dir = tempDir("kestrel-accounts-"),
  authnConfig = { bootstrap: BOOTSTRAP },
  pipelines = {},
  paths = {},
  roles = ROLES,
  rights,
  own,
}: Options = {}): Promise<Site> {
  dirs.push(dir);
  const lines: string[] = [];
  const raised: Json[] = [];
  const note = (...args: unknown[]) => void lines.push(inspect(args, { depth: 6 }));
  const logger: Logger = { ...silentLogger, info: note, warn: note, error: note };
  const recorder = defineModule({
    name: "custom/recorder",
    provides: [],
    requires: [],
    configSchema: z.object({}).strict(),
    setup: async () => ({}),
    steps: () => ({ event: async (ctx: Context) => (raised.push(boundaryCast<Json>(ctx.payload, "json")), ok(ctx)) }),
    describe: () => ({
      event: {
        effect: "none",
        summary: "notes an event",
        reads: ["payload"],
        writes: [],
        input: { type: "object", additionalProperties: true },
      },
    }),
  });
  const all = { ...PIPELINES, ...pipelines, record: ["custom.event"] };
  const routed = Object.keys(all).filter((name) => name !== "record" && !name.startsWith("site"));
  const modules: Array<[string, ModuleDefinition, Json]> = [
    ["store", persistence, { file: join(dir, "site.db") }],
    ["events", events, {}],
    ["direct", eventsDirect, {}],
    rights ?? [
      "authz",
      authz,
      {
        roles,
        publicWrites: ["login", "signUp"],
        permissionlessPipelines: ["me"],
        anonymousFields: { signUps: ["id", "roles"] },
      },
    ],
    ["authn", authn, { minPasswordLength: 8, ...authnConfig }],
    ["recorder", recorder, {}],
    ...(own === undefined ? [] : [["own", own, {}] satisfies [string, ModuleDefinition, Json]]),
  ];
  const kestrel = await boot({
    config: {
      modules: modules.map(([use, , config]) => ({ use, config })),
      triggers: [
        ...routed.map((name) => ({ http: `POST ${paths[name] ?? `/${name}/:id`}`, pipeline: name })),
        ...["user.passwordSet", "user.rolesSet"].map((event) => ({ event, pipeline: "record" })),
      ],
      http: null,
    },
    modules: Object.fromEntries(modules.map(([use, module]) => [use, module])),
    pipelines: Object.entries(all).map(([name, steps]) => definePipeline({ name, steps })),
    logger,
  });
  running.push(kestrel);
  await kestrel.start();
  const run: Site["run"] = async (
    name,
    { token, id, params = id === undefined ? {} : { id }, body, kind = "http" } = {},
  ) => {
    const answer = await kestrel.run(name, {
      trigger: { kind, name: "test" },
      ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }),
      params,
      ...(body === undefined ? {} : { body, payload: body }),
    });
    return {
      status: answer.status,
      ...(answer.code === undefined ? {} : { code: answer.code }),
      details: boundaryCast<Json>(answer.details ?? {}, "json"),
      result: boundaryCast<Json>(answer.result ?? {}, "json"),
    };
  };
  return {
    kestrel,
    lines,
    raised,
    run,
    async login(username, password = PASSWORD) {
      const { result } = await run("login", { body: { username, password } });
      return typeof result.token === "string" ? result.token : undefined;
    },
    async add(token, username, roles) {
      const created = await run("createUser", { token, body: { username, password: PASSWORD, roles } });
      expect(created.status, JSON.stringify(created)).toBe(200);
      return String(created.result.id);
    },
  };
}

export const idOf = async (at: Site, token: string | undefined) => String((await at.run("me", { token })).result.id);
export const found = (at: Site, check: string) =>
  at.kestrel.warnings.flatMap((warning) => ("check" in warning && warning.check === check ? [warning] : []));

/** Stops every booted site, so that another one can open the same store. */
export async function stopSites(): Promise<void> {
  for (const kestrel of running.splice(0)) await kestrel.stop();
}

afterEach(stopSites);

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
