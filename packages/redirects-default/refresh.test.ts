import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT, type Content } from "@michaelthielemann/kestrel-contracts/content";
import { failure, ok, err } from "@michaelthielemann/kestrel-contracts/errors";
import { EVENTS, type EventData, type Events } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boot, type Kestrel, type ModuleDefinition } from "@michaelthielemann/kestrel";
import type { TriggerConfig } from "@michaelthielemann/kestrel/defineConfig";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger, type Logger } from "@michaelthielemann/kestrel/logger";
import { createRedirects, REDIRECTS_STALE, type Move } from "./impl.ts";
import module from "./module.ts";

const CONFIG = { type: "redirects", field: "rules", prefix: "", key: "redirects.json", reservedPaths: [] };
const unused = () => Promise.reject(new Error("not needed"));

function contentWith(rules: unknown): Content & { rules: unknown; updatedAt: number } {
  const state = { rules, updatedAt: 1 };
  return Object.assign(state, {
    model: () => ({ types: {} }),
    validate: () => ({ ok: true as const, data: {} }),
    get: async () => ok({ id: "redirects", createdAt: 1, updatedAt: state.updatedAt, rules: state.rules }),
    list: unused,
    create: unused,
    set: unused,
    update: unused,
    remove: unused,
    removeTranslation: unused,
  });
}

function memoryBlobs(): Blobstore & { text(): string | null; writes: string[]; hold: Array<Promise<void>> } {
  const blobs = new Map<string, Uint8Array>();
  const state = { writes: [] as string[], hold: [] as Array<Promise<void>> };
  return Object.assign(state, {
    text: () => {
      const data = blobs.get("redirects.json");
      return data === undefined ? null : new TextDecoder().decode(data);
    },
    async put(key: string, data: Uint8Array) {
      await state.hold.shift();
      state.writes.push(new TextDecoder().decode(data));
      blobs.set(key, data);
      return ok();
    },
    get: async (key: string) => ok(blobs.get(key) ?? null),
    remove: async () => ok(),
    move: async () => ok(),
    list: async () => ok([]),
  });
}

const moved = (id: string, from: string | null, to: string, seq: number): Move => ({
  type: "pages",
  id,
  locale: "de",
  from,
  to,
  seq,
});

async function domain(options: { rules?: unknown; events?: Events; logger?: Logger } = {}) {
  const content = contentWith(options.rules ?? []);
  const blobs = memoryBlobs();
  const redirects = await createRedirects(CONFIG, {
    content,
    blobs,
    db: createFakePersistence(),
    events: options.events,
    logger: options.logger ?? silentLogger,
  });
  return { redirects, blobs, content };
}

describe("redirects/default: asking for redirects.json", () => {
  it("raises redirects.stale with a key that joins waiting requests", async () => {
    const raised: Array<[string, EventData]> = [];
    const { redirects } = await domain({
      events: { emit: async (name, data) => void raised.push([name, data]), on: () => () => {} },
    });
    expectOk(await redirects.requestRefresh());
    expect(raised).toEqual([[REDIRECTS_STALE, { coalesceKey: "redirects" }]]);
  });

  it("answers TRANSIENT with the cause when the request cannot be stored", async () => {
    const { redirects } = await domain({
      events: { emit: async () => Promise.reject(new Error("disk full")), on: () => () => {} },
    });
    const error = expectErr(await redirects.requestRefresh(), "TRANSIENT");
    expect(error.message).toBe("redirects/default: could not ask for an export of redirects.json: disk full");
  });
});

describe("redirects/default: whether redirects.json is up to date", () => {
  async function refreshed(rules: unknown = [], logger?: Logger) {
    const site = await domain({ rules, ...(logger === undefined ? {} : { logger }) });
    let run = 0;
    const refresh = async (): Promise<"written" | "current"> => {
      const id = `refresh-${(run += 1)}`;
      if (expectOk(await site.redirects.isCurrent(id))) return "current";
      expectOk(await site.redirects.export(id));
      return "written";
    };
    expect(await refresh()).toBe("written");
    expect(await refresh()).toBe("current");
    return { ...site, refresh };
  }

  it("is not while the file is missing or differs, and is after an export", async () => {
    const { redirects, refresh } = await refreshed();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    expect(await refresh()).toBe("written");
    expect(await refresh()).toBe("current");
  });

  it("stays up to date when a page without a former path gets one", async () => {
    const { redirects, refresh } = await refreshed();
    expectOk(await redirects.recordMoves([moved("p1", null, "/a", 1)]));
    expect(await refresh()).toBe("current");
  });

  it("is not after a redirect that came and went since the last export, although the list is the same", async () => {
    const { redirects, blobs, refresh } = await refreshed();
    expectOk(await redirects.recordMoves([moved("p1", "/x", "/y", 1)]));
    expect(expectOk(await redirects.lookup("/x"))).toEqual({ to: "/y", status: 301 });
    expectOk(await redirects.recordMoves([moved("p2", null, "/x", 2)]));
    expect(blobs.text()).toBe("[]");
    expect(await refresh()).toBe("written");
    expect(blobs.text()).toBe("[]");
    expect(await refresh()).toBe("current");
  });

  it("is not when such a redirect came and went between a check and its export", async () => {
    const { redirects, refresh } = await refreshed();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    expect(expectOk(await redirects.isCurrent("slow"))).toBe(false);
    expectOk(await redirects.recordMoves([moved("p2", "/x", "/y", 2)]));
    expectOk(await redirects.recordMoves([moved("p3", null, "/x", 3)]));
    expectOk(await redirects.export("slow"));
    expect(await refresh()).toBe("written");
    expect(await refresh()).toBe("current");
  });

  it("is not after an admin removed an automatic redirect", async () => {
    const { redirects, refresh } = await refreshed();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    expect(await refresh()).toBe("written");
    expectOk(await redirects.removeAuto("/a"));
    expectOk(await redirects.export("removal"));
    expect(await refresh()).toBe("written");
    expect(await refresh()).toBe("current");
  });

  it("is not for a retry of a run that ended after its check, although another export wrote the list meanwhile", async () => {
    const { redirects, refresh } = await refreshed();
    expectOk(await redirects.recordMoves([moved("p1", "/a", "/b", 1)]));
    expect(expectOk(await redirects.isCurrent("ended"))).toBe(false);
    expectOk(await redirects.export("other"));
    expect(await refresh()).toBe("written");
    expect(await refresh()).toBe("current");
  });

  it("is not for the first check of a process, whose file may hold a change nobody heard of", async () => {
    const { redirects } = await domain();
    expectOk(await redirects.export("other"));
    expect(expectOk(await redirects.isCurrent("first"))).toBe(false);
  });

  it("does not log the rows an export leaves out", async () => {
    const lines: string[] = [];
    const { redirects } = await refreshed([{ from: "", to: "/x" }], {
      step() {},
      info: (m) => void lines.push(m),
      error: (m) => void lines.push(m),
    });
    expect(lines).toHaveLength(1);
    expectOk(await redirects.isCurrent("again"));
    expect(lines).toHaveLength(1);
  });
});

describe("redirects/default: exports at the same time", () => {
  it("run one after the other, so an older list never replaces a newer one", async () => {
    const { redirects, blobs } = await domain();
    let release: () => void = () => {};
    blobs.hold.push(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const older = redirects.export("older");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const recorded = redirects.recordMoves([moved("p1", "/a", "/b", 1)]);
    const newer = redirects.export("newer");
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    expectOk(await older);
    expectOk(await recorded);
    expectOk(await newer);
    expect(blobs.writes).toHaveLength(2);
    expect(blobs.text()).toContain('"/b"');
  });
});

describe("redirects/default: wiring of the requests", () => {
  const empty = z.object({}).strict();
  const provider = (
    name: string,
    contract: ModuleDefinition["provides"][number],
    instance: () => unknown,
  ): ModuleDefinition => ({
    name,
    provides: [contract],
    requires: [],
    configSchema: empty,
    setup: async () => instance(),
  });
  const raised: string[] = [];
  const bus: ModuleDefinition = {
    name: "events/recording",
    provides: [EVENTS],
    requires: [],
    configSchema: empty,
    setup: async () => ({ emit: async (name: string) => void raised.push(name), on: () => () => {} }),
    triggers: { event: () => () => {} },
  };
  const REQUEST = definePipeline({
    name: "pathsMovedRedirects",
    steps: ["redirects.recordMoves", "redirects.requestRefresh"],
  });
  const REFRESH = definePipeline({ name: "refreshRedirects", steps: ["redirects.skipCurrent", "redirects.export"] });

  function bootWith(options: { events: boolean; triggers: TriggerConfig[]; blobs?: Blobstore }): Promise<Kestrel> {
    const modules: Record<string, ModuleDefinition> = {
      "./content": provider("content/default", CONTENT, () => contentWith([])),
      "./blobs": provider("blobstore/memory", BLOBSTORE, () => options.blobs ?? memoryBlobs()),
      "./db": provider("persistence/memory", PERSISTENCE, createFakePersistence),
      ...(options.events ? { "./events": bus } : {}),
      "./redirects": module,
    };
    return boot({
      config: {
        modules: Object.keys(modules).map((use) => ({ use, config: {} })),
        triggers: options.triggers,
        http: null,
      },
      modules,
      pipelines: [REQUEST, REFRESH],
      logger: silentLogger,
    });
  }

  const STALE: TriggerConfig = { event: "redirects.stale", pipeline: "refreshRedirects" };
  const CRON: TriggerConfig = { cron: "*/5 * * * *", pipeline: "refreshRedirects" };

  it("refuses to boot without an event bus, naming the pipeline and the fix", async () => {
    await expect(bootWith({ events: false, triggers: [CRON] })).rejects.toThrow(
      'redirects/default: redirects.requestRefresh runs in pathsMovedRedirects, but no active module provides "events@1", so nothing hears the request; add an events module, or run redirects.export in its place',
    );
  });

  it("refuses to boot when no pipeline writes the file on the request", async () => {
    await expect(bootWith({ events: true, triggers: [CRON] })).rejects.toThrow(
      'redirects/default: redirects.requestRefresh runs in pathsMovedRedirects, but no trigger runs a pipeline with redirects.export on "redirects.stale", so redirects.json would not follow a moved page; add the trigger { event: "redirects.stale", pipeline: "refreshRedirects" } and the pipeline refreshRedirects with redirects.skipCurrent and redirects.export',
    );
  });

  it("warns when no cron makes up for a lost request", async () => {
    const kestrel = await bootWith({ events: true, triggers: [STALE] });
    expect(kestrel.describe().warnings.filter((w) => "check" in w && w.check === "redirects-recovery")).toEqual([
      expect.objectContaining({
        module: "redirects/default",
        hint: "run the pipeline with redirects.skipCurrent and redirects.export also on a cron, such as */5 * * * *",
      }),
    ]);
    await kestrel.stop();
  });

  it("boots without a word with the event and the cron, and ends the pipeline while the file is up to date", async () => {
    const kestrel = await bootWith({ events: true, triggers: [STALE, CRON] });
    expect(kestrel.describe().warnings.filter((w) => "module" in w && w.module === "redirects/default")).toEqual([]);
    const trigger = { kind: "cron", name: "test" } as const;
    expect((await kestrel.run("refreshRedirects", { trigger })).result).toEqual({
      redirects: { rules: 0, skipped: [], skippedRules: [] },
    });
    expect((await kestrel.run("refreshRedirects", { trigger })).result).toEqual({ skipped: "current" });
    await kestrel.stop();
  });

  it("writes the file on the next cron run after a write that failed, without another request", async () => {
    const blobs = memoryBlobs();
    const kestrel = await bootWith({ events: true, triggers: [STALE, CRON], blobs });
    const cron = { trigger: { kind: "cron", name: "*/5 * * * *" } } as const;
    expect((await kestrel.run("refreshRedirects", cron)).status).toBe(200);
    expect((await kestrel.run("refreshRedirects", cron)).result).toEqual({ skipped: "current" });
    raised.length = 0;
    expect(
      (
        await kestrel.run("pathsMovedRedirects", {
          trigger: { kind: "event", name: "site.pathsMoved" },
          payload: { moves: [moved("p1", "/a", "/b", 1)] },
        })
      ).status,
    ).toBe(200);

    const put = blobs.put.bind(blobs);
    blobs.put = async () => err(failure("TRANSIENT", "blobstore: timeout"));
    expect((await kestrel.run("refreshRedirects", { trigger: { kind: "event", name: REDIRECTS_STALE } })).status).toBe(
      503,
    );
    expect(blobs.text()).toBe("[]");
    blobs.put = put;

    expect((await kestrel.run("refreshRedirects", cron)).status).toBe(200);
    expect(blobs.text()).toContain('"/b"');
    expect(raised).toEqual([REDIRECTS_STALE]);
    expect((await kestrel.run("refreshRedirects", cron)).result).toEqual({ skipped: "current" });
    await kestrel.stop();
  });
});

describe("redirects/default: a store that fails", () => {
  it("passes on why redirects.json could not be read", async () => {
    const blobs = memoryBlobs();
    blobs.get = async () => err(failure("TRANSIENT", "blobstore: timeout"));
    const redirects = await createRedirects(CONFIG, {
      content: contentWith([]),
      blobs,
      db: createFakePersistence(),
      events: undefined,
      logger: silentLogger,
    });
    expect(expectErr(await redirects.isCurrent("run"), "TRANSIENT").message).toBe("blobstore: timeout");
  });
});
