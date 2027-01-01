import { boot, type Kestrel, type Logger, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import type { Authz } from "@michaelthielemann/kestrel-contracts/authz";
import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { EventData, Events } from "@michaelthielemann/kestrel-contracts/events";
import { hashPassword } from "@michaelthielemann/kestrel-contracts/helpers/password";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsModule from "@michaelthielemann/kestrel-events-inmemory";
import eventsQueue from "@michaelthielemann/kestrel-events-queue";
import inboxModule from "@michaelthielemann/kestrel-inbox-default";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";

const PASSWORD = "a-long-enough-password";
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const PARAMS = "collection,id,locale,transition,plannedAt,blocked.code,blocked.details.locale,blocked.details.total,blocked.details.latenessSeconds";

const PIPELINES = [
  definePipeline({ name: "login", steps: ["authn.login"] }),
  definePipeline({ name: "createUser", steps: [...SIGNED, "authz.require:users.manage", "authn.createUser"] }),
  definePipeline({ name: "updateUser", steps: [...SIGNED, "authz.require:users.manage", { atomic: ["authn.updateUser"] }] }),
  definePipeline({ name: "deactivateUser", steps: [...SIGNED, "authz.require:users.manage", { atomic: ["authn.deactivateUser"] }] }),
  definePipeline({ name: "deleteUser", steps: [...SIGNED, "authz.require:users.manage", { atomic: ["authn.deleteUser"] }, "events.emit:user.deleted?with=result"] }),
  definePipeline({ name: "reassignWorkflowActor", steps: ["authn.verifyUser:result.reassignTo", "workflow.reassignActor"] }),
  definePipeline({ name: "removeUserInbox", steps: ["inbox.removeUser"] }),
  definePipeline({ name: "createPage", steps: [...SIGNED, "authz.require:pages.write", { atomic: ["workflow.guard:pages", "content.create:pages"] }] }),
  definePipeline({ name: "updatePage", steps: [...SIGNED, "authz.require:pages.write", { atomic: ["workflow.guard:pages", "content.update:pages"] }] }),
  definePipeline({ name: "deletePage", steps: [...SIGNED, "authz.require:pages.write", { atomic: ["content.remove:pages", "workflow.remove:pages"] }] }),
  definePipeline({ name: "deletePageAlone", steps: [...SIGNED, "authz.require:pages.write", "content.remove:pages"] }),
  definePipeline({ name: "publishPage", steps: [...SIGNED, "authz.require:pages.publish", { atomic: ["workflow.apply:pages?transition=publish"] }] }),
  definePipeline({ name: "planPagePublish", steps: [...SIGNED, "authz.require:pages.publish", { atomic: ["workflow.schedule:pages?transition=publish"] }] }),
  definePipeline({ name: "unplanPagePublish", steps: [...SIGNED, "authz.require:pages.publish", "workflow.unschedule:pages?transition=publish"] }),
  definePipeline({ name: "pageWorkflow", steps: [...SIGNED, "authz.require:pages.manage", "workflow.status:pages"] }),
  definePipeline({ name: "emitDueTransitions", steps: ["workflow.emitDue", "workflow.emitMissed"] }),
  definePipeline({ name: "runScheduledPagesTransition", steps: [{ atomic: ["workflow.applyScheduled:pages"] }] }),
  definePipeline({ name: "notifyMissedPages", steps: ["workflow.loadMissed:pages", "authn.checkRecipient:userId?permission=pages.manage", `inbox.deliver:workflow.missed?to=userId&params=${PARAMS}`] }),
  definePipeline({ name: "inboxMessages", steps: [...SIGNED, "inbox.list"] }),
  definePipeline({ name: "eventsDeliveryStatus", steps: [...SIGNED, "events.readDeliveryStatus"] }),
];

/** What a test changes about the providers of a booted site while it runs. */
export interface Tampering {
  /** Changes the store in place before any module gets it. */
  persistence?: (db: Persistence) => void;
  /** Changes the permission check in place. */
  authz?: (authz: Authz) => void;
  /** Changes the event bus in place. */
  events?: (events: Events) => void;
  /** Whether the commit of the next atomic group fails. */
  refuseCommit?: () => boolean;
}

export interface SiteOptions {
  file?: string;
  /** Whether other processes open `file` at the same time. */
  shared?: boolean;
  delivery?: "direct" | "queue";
  /** `false` leaves `workflow.missed` without a trigger, so a test runs `notifyMissedPages` itself. */
  notify?: boolean;
  /** `false` leaves `workflow.emitMissed` out of the cron pipeline. */
  report?: boolean;
  workflow?: Record<string, unknown>;
  tampering?: Tampering;
  logger?: Logger;
}

export interface InboxItem {
  type: string;
  params: Record<string, string | number | boolean>;
}

/** A booted instance with accounts, pages under the `default` workflow, planning, events and an inbox. */
export interface Site {
  kestrel: Kestrel;
  /** Every `workflow.missed` raised in this process, in order. */
  missed: EventData[];
  run(pipeline: string, user: string, input?: { params?: Record<string, string>; body?: Record<string, unknown>; query?: Record<string, unknown> }): Promise<RunResult>;
  addUser(name: string, roles: string[]): Promise<string>;
  /** A draft page with every required field filled. */
  addPage(user: string): Promise<string>;
  /** Plans the publication of a page and answers the id of the plan. */
  plan(user: string, page: string, at: number): Promise<string>;
  cron(): Promise<Record<string, unknown>>;
  /** Runs the pipeline that turns one event into a message, as its trigger does. */
  notify(event: EventData): Promise<RunResult>;
  inbox(user: string): Promise<InboxItem[]>;
}

function record(value: unknown): Record<string, unknown> {
  return boundaryCast<Record<string, unknown>>(value, "json");
}

function tampered(tampering: Tampering, missed: EventData[]): Record<"persistence" | "authz" | "events", ModuleDefinition> {
  const persistence: ModuleDefinition = {
    ...persistenceModule,
    async setup(config, deps) {
      const db = await persistenceModule.setup(config, deps);
      tampering.persistence?.(boundaryCast<Persistence>(db, "host"));
      return db;
    },
    async atomicScope(db, info, body) {
      const scope = (run: typeof body) => persistenceModule.atomicScope?.(db, info, run) ?? Promise.reject(new Error("the store runs no atomic group"));
      if (tampering.refuseCommit?.() !== true) return scope(body);
      await scope(async () => {
        await body();
        return "rollback";
      });
      return { kind: "failed", phase: "commit", error: failure("TRANSIENT", "the commit was refused") };
    },
  };
  const authz: ModuleDefinition = {
    ...authzModule,
    async setup(config, deps) {
      const provider = await authzModule.setup(config, deps);
      tampering.authz?.(boundaryCast<Authz>(provider, "host"));
      return provider;
    },
  };
  const events: ModuleDefinition = {
    ...eventsModule,
    async setup(config, deps) {
      const bus = boundaryCast<Events>(await eventsModule.setup(config, deps), "host");
      const emit = bus.emit.bind(bus);
      bus.emit = async (name, data) => {
        if (name === "workflow.missed") missed.push(data);
        return emit(name, data);
      };
      tampering.events?.(bus);
      return bus;
    },
  };
  return { persistence, authz, events };
}

export const PAGE_FIELDS = {
  title: { type: "text", required: true, localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};

/** Boots the site with the workflow module of the package under test. */
export async function bootSite(workflowModule: ModuleDefinition, options: SiteOptions = {}): Promise<Site> {
  const { file = ":memory:", shared = false, delivery = "direct", notify = true, report = true, workflow = {}, tampering = {}, logger = silentLogger } = options;
  const missed: EventData[] = [];
  const wrapped = tampered(tampering, missed);
  const kestrel = await boot({
    config: {
      modules: [
        { use: "persistence", config: { file, allowConcurrentProcesses: shared } },
        { use: "content", config: { locales: ["de", "en"], defaultLocale: "de", types: { pages: { kind: "multi", fields: PAGE_FIELDS } } } },
        { use: "authz", config: { roles: { admin: ["*"], editor: ["pages.*"], publisher: ["pages.publish", "pages.write"] } } },
        { use: "authn", config: { bootstrap: { username: "owner", passwordHash: hashPassword(PASSWORD), roles: ["admin"] } } },
        { use: "events", config: {} },
        delivery === "queue" ? { use: "delivery", config: { pollMs: 5, maxAttempts: 50, backoffSeconds: [0] } } : { use: "delivery", config: {} },
        { use: "inbox", config: { types: ["workflow.missed"] } },
        { use: "workflow", config: { collections: { pages: "default" }, ...workflow } },
      ],
      triggers: [
        { event: "workflow.due", pipeline: "runScheduledPagesTransition" },
        ...(notify ? [{ event: "workflow.missed", pipeline: "notifyMissedPages" }] : []),
        { event: "user.deleted", pipeline: "reassignWorkflowActor" },
        { event: "user.deleted", pipeline: "removeUserInbox" },
      ],
      http: null,
    },
    modules: { persistence: wrapped.persistence, content: contentModule, authz: wrapped.authz, authn: authnModule, events: wrapped.events, delivery: delivery === "queue" ? eventsQueue : eventsDirect, inbox: inboxModule, workflow: workflowModule },
    pipelines: report ? PIPELINES : [...PIPELINES.filter(({ name }) => name !== "emitDueTransitions"), definePipeline({ name: "emitDueTransitions", steps: ["workflow.emitDue"] })],
    logger,
    validateOutput: true,
  });
  await kestrel.start();

  const tokens = new Map<string, string>();
  const signIn = async (user: string): Promise<string> => {
    const session = await kestrel.run("login", { trigger: { kind: "http", name: "test" }, body: { username: user, password: PASSWORD } });
    const token = String(record(session.result).token);
    tokens.set(user, token);
    return token;
  };
  const run: Site["run"] = async (pipeline, user, input = {}) => {
    const send = (token: string) => kestrel.run(pipeline, { trigger: { kind: "http", name: "test" }, headers: { authorization: `Bearer ${token}` }, ...input });
    const known = tokens.get(user);
    const result = known === undefined ? undefined : await send(known);
    return result === undefined || result.status === 401 ? send(await signIn(user)) : result;
  };
  const answered = async (pipeline: string, user: string, input: Parameters<Site["run"]>[2]): Promise<Record<string, unknown>> => {
    const result = await run(pipeline, user, input);
    if (result.status !== 200) throw new Error(`${pipeline}: ${result.status} ${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`);
    return record(result.result);
  };

  return {
    kestrel,
    missed,
    run,
    addUser: async (name, roles) => String((await answered("createUser", "owner", { body: { username: name, password: PASSWORD, roles } })).id),
    addPage: async (user) => String((await answered("createPage", user, { body: { title: "Prices", status: "draft" } })).id),
    plan: async (user, page, at) => String((await answered("planPagePublish", user, { params: { id: page }, body: { at } })).id),
    cron: async () => record((await kestrel.run("emitDueTransitions", { trigger: { kind: "cron", name: "emitDueTransitions" } })).result),
    notify: (event) => kestrel.run("notifyMissedPages", { trigger: { kind: "event", name: "workflow.missed" }, payload: event }),
    inbox: async (user) => boundaryCast<InboxItem[]>((await answered("inboxMessages", user, {})).items, "json"),
  };
}
