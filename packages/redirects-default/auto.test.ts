import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boot, KestrelBootError, type ModuleDefinition } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createRedirects, type Config, type Move } from "./impl.ts";
import module from "./module.ts";
import { RedirectRuleError } from "./rules.ts";

const config = {
  type: "redirects",
  field: "rules",
  prefix: "site/",
  key: "redirects.json",
  reservedPaths: ["/admin", "/api"],
};

function fakeContent(rules: unknown = []): Content {
  const doc: ContentDocument = { id: "redirects", createdAt: 1, updatedAt: 1, rules };
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    model: () => ({ types: {} }),
    validate: () => ({ ok: true, data: {} }),
    async get() {
      return ok(doc);
    },
    list: notImplemented,
    create: notImplemented,
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

function fakeBlobs(): Blobstore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  return {
    blobs,
    async put(k, data) {
      blobs.set(k, data);
      return ok();
    },
    async get(k) {
      return ok(blobs.get(k) ?? null);
    },
    async remove(k) {
      blobs.delete(k);
      return ok();
    },
    async move(from, to) {
      const b = blobs.get(from);
      if (!b) return err(failure("NOT_FOUND", `${from} not found`));
      blobs.set(to, b);
      blobs.delete(from);
      return ok();
    },
    async list() {
      return ok([]);
    },
  };
}

const quiet = { step() {}, info() {}, error() {} };

function move(partial: Partial<Move> & Pick<Move, "type" | "id" | "locale" | "seq">): Move {
  return { from: null, to: null, ...partial };
}

async function domain(rules: unknown = []) {
  return createRedirects(config, {
    content: fakeContent(rules),
    blobs: fakeBlobs(),
    db: createFakePersistence(),
    logger: quiet,
  });
}

describe("automatic redirects: recording moves", () => {
  it("a rename creates a redirect from the old to the new path", async () => {
    const r = await domain();
    expect(
      expectOk(await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })])),
    ).toEqual({ recorded: 1 });
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/b", status: 301 });
  });

  it("a second rename answers with the newest path from both the first and the second old path, without chaining", async () => {
    const r = await domain();
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/b", to: "/c", seq: 2 })]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/c", status: 301 });
    expect(expectOk(await r.lookup("/b"))).toEqual({ to: "/c", status: 301 });
  });

  it("ends in the same state when the moves are delivered in reverse order", async () => {
    const forward = await domain();
    await forward.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    await forward.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/b", to: "/c", seq: 2 })]);

    const reversed = await domain();
    await reversed.recordMoves([
      move({ type: "page", id: "d1", locale: "de", from: "/b", to: "/c", seq: 2 }),
      move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 }),
    ]);

    expect(expectOk(await reversed.lookup("/a"))).toEqual(expectOk(await forward.lookup("/a")));
    expect(expectOk(await reversed.lookup("/b"))).toEqual(expectOk(await forward.lookup("/b")));
  });

  it("a replay of an old move after another document took its from path creates nothing", async () => {
    const r = await domain();
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    await r.recordMoves([move({ type: "page", id: "d2", locale: "de", from: null, to: "/a", seq: 2 })]);
    expect(expectOk(await r.lookup("/a"))).toBeNull();

    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    expect(expectOk(await r.lookup("/a"))).toBeNull();
  });

  it("a swap inside one run leaves both paths unredirected", async () => {
    const r = await domain();
    await r.recordMoves([
      move({ type: "page", id: "a", locale: "de", from: "/a", to: "/b", seq: 5 }),
      move({ type: "page", id: "b", locale: "de", from: "/b", to: "/a", seq: 5 }),
    ]);
    expect(expectOk(await r.lookup("/a"))).toBeNull();
    expect(expectOk(await r.lookup("/b"))).toBeNull();
  });

  it("to: null ends redirects to that document", async () => {
    const r = await domain();
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/b", status: 301 });
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/b", to: null, seq: 2 })]);
    expect(expectOk(await r.lookup("/a"))).toBeNull();
    expect(expectOk(await r.lookup("/b"))).toBeNull();
  });

  it("the same event twice changes nothing", async () => {
    const r = await domain();
    const moves = [move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })];
    await r.recordMoves(moves);
    const before = expectOk(await r.listAuto());
    await r.recordMoves(moves);
    expect(expectOk(await r.listAuto())).toEqual(before);
  });
});

describe("automatic redirects: reserved paths", () => {
  it("a move away from a reserved path is neither looked up nor published", async () => {
    const blobs = fakeBlobs();
    const infos: string[] = [];
    const r = await createRedirects(config, {
      content: fakeContent(),
      blobs,
      db: createFakePersistence(),
      logger: { ...quiet, info: (message: string) => void infos.push(message) },
    });
    await r.recordMoves([
      move({ type: "page", id: "d1", locale: "de", from: "/admin", to: "/control", seq: 1 }),
      move({ type: "page", id: "d2", locale: "de", from: "/api/x", to: "/y", seq: 1 }),
      move({ type: "page", id: "d3", locale: "de", from: "/administration", to: "/office", seq: 1 }),
    ]);

    expect(expectOk(await r.lookup("/admin"))).toBeNull();
    expect(expectOk(await r.lookup("/api/x"))).toBeNull();
    expect(expectOk(await r.lookup("/administration"))).toEqual({ to: "/office", status: 301 });

    expect(expectOk(await r.render()).map((rule) => rule.from)).toEqual(["/administration"]);
    expect(expectOk(await r.export())).toEqual({ rules: 1, skipped: [], skippedRules: [] });
    const published: unknown = JSON.parse(new TextDecoder().decode(blobs.blobs.get("site/redirects.json")));
    expect(published).toEqual([expect.objectContaining({ from: "/administration" })]);
    const line =
      "redirects/default: 2 automatic redirect(s) left out, because the old address is at a reserved path, which the server answers itself";
    expect(infos).toEqual([line, line]);
  });

  it("accepts an editor rule that points at a reserved path an automatic redirect leaves", async () => {
    const r = await createRedirects(config, {
      content: fakeContent(),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: quiet,
    });
    await r.recordMoves([
      move({ type: "page", id: "d1", locale: "de", from: "/admin", to: "/control", seq: 1 }),
      move({ type: "page", id: "d2", locale: "de", from: "/old-news", to: "/news", seq: 1 }),
    ]);

    expect(expectOk(await r.validate([{ from: "/old", to: "/admin" }]))).toBeUndefined();
    await expect(r.validate([{ from: "/older", to: "/old-news" }])).rejects.toThrow(/redirect loop/);
    const loop = await r.validate([{ from: "/older", to: "/old-news" }]).catch((error: unknown) => error);
    expect(loop).toBeInstanceOf(RedirectRuleError);
    expect(loop instanceof RedirectRuleError && loop.toDetails()).toEqual({
      row: 1,
      field: "to",
      reason: "automatic-redirect-loop",
      path: "/old-news",
    });
    for (const target of ["/old-news/", "/old-news?from=older"]) {
      const spelled = await r.validate([{ from: "/older", to: target }]).catch((error: unknown) => error);
      expect(spelled instanceof RedirectRuleError && spelled.toDetails()).toEqual({
        row: 1,
        field: "to",
        reason: "automatic-redirect-loop",
        path: "/old-news",
      });
    }
  });
});

describe("automatic redirects: admin removal", () => {
  it("a removed automatic redirect stays removed when the move that created it is replayed", async () => {
    const r = await domain();
    const moves = [move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })];
    await r.recordMoves(moves);
    expect(expectOk(await r.removeAuto("a"))).toBeUndefined();
    expect(expectOk(await r.lookup("/a"))).toBeNull();

    await r.recordMoves(moves);
    expect(expectOk(await r.lookup("/a"))).toBeNull();
  });

  it("answers NOT_FOUND for a path with no automatic redirect", async () => {
    const r = await domain();
    const error = expectErr(await r.removeAuto("nope"), "NOT_FOUND");
    expect(error.status).toBe(404);
  });

  it("listAuto sorts by from", async () => {
    const r = await domain();
    await r.recordMoves([
      move({ type: "page", id: "d1", locale: "de", from: "/z", to: "/z2", seq: 1 }),
      move({ type: "page", id: "d2", locale: "de", from: "/a", to: "/a2", seq: 1 }),
    ]);
    expect(expectOk(await r.listAuto()).map((a) => a.from)).toEqual(["/a", "/z"]);
  });
});

describe("automatic redirects: concurrent deliveries", () => {
  for (const order of ["older first", "newer first"] as const) {
    it(`two deliveries recorded at the same time end with the newer state (${order})`, async () => {
      const r = await domain();
      await r.recordMoves([move({ type: "page", id: "b", locale: "de", from: null, to: "/b", seq: 1 })]);
      const older = [move({ type: "page", id: "b", locale: "de", from: "/b", to: "/c", seq: 5 })];
      const newer = [move({ type: "page", id: "a", locale: "de", from: null, to: "/b", seq: 6 })];
      const results = await Promise.all(
        order === "older first"
          ? [r.recordMoves(older), r.recordMoves(newer)]
          : [r.recordMoves(newer), r.recordMoves(older)],
      );
      for (const result of results) expectOk(result);
      expect(expectOk(await r.lookup("/b"))).toBeNull();
      expect(expectOk(await r.lookup("/c"))).toBeNull();
      expect(expectOk(await r.listAuto())).toEqual([]);
    });
  }
});

describe("automatic redirects: editor precedence", () => {
  it("an automatic redirect into a path an editor rule redirects back answers nothing instead of looping", async () => {
    const r = await createRedirects(config, {
      content: fakeContent([{ from: "/b", to: "/a" }]),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: quiet,
    });
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    expect(expectOk(await r.lookup("/b"))).toEqual({ to: "/a", status: 301 });
    expect(expectOk(await r.lookup("/a"))).toBeNull();
  });

  it("an old path with a trailing slash redirects too", async () => {
    const r = await domain();
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/alt", to: "/neu", seq: 1 })]);
    expect(expectOk(await r.lookup("/alt/"))).toEqual({ to: "/neu", status: 301 });
  });

  it("an editor rule wins over an automatic one, and redirects.json lists editor rules first", async () => {
    const r = await createRedirects(config, {
      content: fakeContent([{ from: "/a", to: "/edited" }]),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: quiet,
    });
    await r.recordMoves([
      move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 }),
      move({ type: "page", id: "d2", locale: "de", from: "/0", to: "/c", seq: 1 }),
    ]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/edited", status: 301 });

    const rendered = expectOk(await r.render());
    expect(rendered.map(({ from, target }) => [from, target])).toEqual([
      ["/a", "/edited"],
      ["/0", "/c"],
    ]);
  });

  it("skips an automatic redirect whose target path an editor rule matches", async () => {
    const r = await createRedirects(config, {
      content: fakeContent([{ from: "/b", to: "/final" }]),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: quiet,
    });
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    const rendered = expectOk(await r.render());
    expect(rendered.some((rule) => rule.target === "/b")).toBe(false);
  });

  it("validate reports an editor rule that redirects into an existing automatic redirect", async () => {
    const r = await domain();
    await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]);
    await expect(r.validate([{ from: "/x", to: "/a" }])).rejects.toThrow(/^Row 1:/);
  });
});

describe("redirects.recordMoves step", () => {
  async function stepsWith(persistence = createFakePersistence()) {
    const deps: Deps = {
      get<T>(contract: Contract<T>): T {
        if (contract.name === CONTENT.name) return boundaryCast<T>(fakeContent(), "host");
        if (contract.name === PERSISTENCE.name) return boundaryCast<T>(persistence, "host");
        return boundaryCast<T>(fakeBlobs(), "host");
      },
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    };
    const instance = await module.setup(module.configSchema.parse({ prefix: "site/" }), deps);
    return module.steps!(instance);
  }

  it("rejects a malformed payload with VALIDATION", async () => {
    const steps = await stepsWith();
    const ctx = createContext({
      trigger: { kind: "event", name: "site.pathsMoved" },
      payload: { moves: [{ type: "page" }] },
    });
    const error = expectErr(await steps.recordMoves(ctx), "VALIDATION");
    expect(error.status).toBe(400);
  });

  it("accepts the empty locale of a model without locales", async () => {
    const steps = await stepsWith();
    const ctx = createContext({
      trigger: { kind: "event", name: "site.pathsMoved" },
      payload: { moves: [{ type: "page", id: "d1", locale: "", from: "/a", to: "/b", seq: 1 }] },
    });
    expectOk(await steps.recordMoves(ctx));
  });

  it("reports how many moves were recorded", async () => {
    const steps = await stepsWith();
    const ctx = createContext({
      trigger: { kind: "event", name: "site.pathsMoved" },
      payload: { moves: [{ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 }] },
    });
    const done = expectOk(await steps.recordMoves(ctx));
    expect(done.result).toEqual({ autoRedirects: { recorded: 1 } });
  });

  it("names the list and the place of a rule that redirects into an automatic redirect", async () => {
    const steps = await stepsWith();
    expectOk(
      await steps.recordMoves(
        createContext({
          trigger: { kind: "event", name: "site.pathsMoved" },
          payload: { moves: [{ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 }] },
        }),
      ),
    );
    const rules = [
      { from: "/x", to: "/y" },
      { from: "/z", to: "/a" },
    ];
    const error = expectErr(
      await steps.validate(createContext({ trigger: { kind: "http", name: "setRedirects" }, payload: { rules } })),
      "VALIDATION",
    );
    expect(error.details).toEqual({
      row: 2,
      field: "to",
      reason: "automatic-redirect-loop",
      path: "/a",
      fields: [{ field: "rules", path: "/rules/1/to", message: error.message.replace(/^redirects: /, "") }],
    });
  });

  it("recordMoves, listAuto and removeAuto run through the runner with their declared writes", async () => {
    const persistence = createFakePersistence();
    const deps: Deps = {
      get<T>(contract: Contract<T>): T {
        if (contract.name === CONTENT.name) return boundaryCast<T>(fakeContent(), "host");
        if (contract.name === PERSISTENCE.name) return boundaryCast<T>(persistence, "host");
        return boundaryCast<T>(fakeBlobs(), "host");
      },
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    };
    const instance = await module.setup(module.configSchema.parse({ prefix: "site/" }), deps);
    const run = (steps: string[], input: Record<string, unknown>) =>
      runPipeline(definePipeline({ name: "test", steps }), input, { modules: [{ module, instance }] });
    const recorded = await run(["redirects.recordMoves", "redirects.export"], {
      trigger: { kind: "event", name: "site.pathsMoved" },
      payload: { moves: [{ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 }] },
    });
    expect(recorded.status).toBe(200);
    expect(recorded.result).toMatchObject({ autoRedirects: { recorded: 1 }, redirects: { rules: 1 } });
    expect((await run(["redirects.listAuto"], {})).result).toEqual([
      { from: "/a", to: "/b", type: "page", docId: "d1", locale: "de", seq: 1 },
    ]);
    expect((await run(["redirects.removeAuto"], { params: { path: "a" } })).status).toBe(200);
  });

  it("removeAuto reads params.path without a leading slash and answers NOT_FOUND when nothing is there", async () => {
    const steps = await stepsWith();
    const ctx = createContext({
      trigger: { kind: "http", name: "DELETE /admin/redirects/auto/*path" },
      params: { path: "nope" },
    });
    const error = expectErr(await steps.removeAuto(ctx), "NOT_FOUND");
    expect(error.status).toBe(404);
  });
});

describe("redirects/default at boot", () => {
  const empty = z.object({}).strict();
  const contentModule: ModuleDefinition = {
    name: "content/default",
    provides: [CONTENT],
    requires: [],
    configSchema: empty,
    setup: async () => fakeContent(),
  };
  const blobstoreModule: ModuleDefinition = {
    name: "blobstore/memory",
    provides: [BLOBSTORE],
    requires: [],
    configSchema: empty,
    setup: async () => fakeBlobs(),
  };
  const persistenceModule: ModuleDefinition = {
    name: "persistence/memory",
    provides: [PERSISTENCE],
    requires: [],
    configSchema: empty,
    setup: async () => createFakePersistence(),
  };
  const redirects = (cfg: Record<string, unknown> = {}) => ({
    use: "@michaelthielemann/kestrel-redirects-default",
    config: cfg,
  });

  it("fails without a persistence@2 provider, naming the contract", async () => {
    const booting = boot({
      config: { modules: [{ use: "./content-default" }, { use: "./blobstore-memory" }, redirects()], triggers: [] },
      modules: {
        "./content-default": contentModule,
        "./blobstore-memory": blobstoreModule,
        "@michaelthielemann/kestrel-redirects-default": module,
      },
      pipelines: [],
      logger: silentLogger,
    });
    await expect(booting).rejects.toThrow(
      new KestrelBootError(
        "redirects/default",
        'requires "persistence@2" but no active module provides it',
        "missing-provider",
      ),
    );
    await expect(booting).rejects.toMatchObject({ code: "missing-provider" });
  });

  it("boots with a persistence@2 provider and requires it", async () => {
    expect(module.requires.map((c) => c.name)).toContain("persistence@2");
    const kestrel = await boot({
      config: {
        modules: [
          { use: "./content-default" },
          { use: "./blobstore-memory" },
          { use: "./persistence-memory" },
          redirects(),
        ],
        triggers: [],
        http: null,
      },
      modules: {
        "./content-default": contentModule,
        "./blobstore-memory": blobstoreModule,
        "./persistence-memory": persistenceModule,
        "@michaelthielemann/kestrel-redirects-default": module,
      },
      pipelines: [],
      logger: silentLogger,
    });
    expect(kestrel.describe().modules.find((m) => m.name === "redirects/default")?.requires).toEqual([
      "content@1",
      "blobstore@1",
      "persistence@2",
    ]);
    await kestrel.stop();
  });
});

describe("how long an automatic redirect may be kept", () => {
  async function published(autoMaxAge: number | false | undefined) {
    const blobs = fakeBlobs();
    const parsed = boundaryCast<Config>(
      module.configSchema.parse(autoMaxAge === undefined ? {} : { autoMaxAge }),
      "host",
    );
    const r = await createRedirects(parsed, {
      content: fakeContent([{ from: "/event", to: "/aktion" }]),
      blobs,
      db: createFakePersistence(),
      logger: silentLogger,
    });
    expectOk(await r.recordMoves([move({ type: "page", id: "d1", locale: "de", from: "/a", to: "/b", seq: 1 })]));
    expectOk(await r.export("run"));
    const listed = boundaryCast<Array<Record<string, unknown>>>(
      JSON.parse(new TextDecoder().decode(blobs.blobs.get("redirects.json"))),
      "json",
    );
    return { r, listed: listed.map(({ from, maxAge }) => [from, maxAge]) };
  }

  it("is 3600 seconds by default, in the list and in the lookup, and a rule of an editor says nothing", async () => {
    const { r, listed } = await published(undefined);
    expect(listed).toEqual([
      ["/event", undefined],
      ["/a", 3600],
    ]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/b", status: 301, maxAge: 3600 });
    expect(expectOk(await r.lookup("/event"))).toEqual({ to: "/aktion", status: 301 });
  });

  it("is what autoMaxAge says", async () => {
    const { r, listed } = await published(60);
    expect(listed).toEqual([
      ["/event", undefined],
      ["/a", 60],
    ]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/b", status: 301, maxAge: 60 });
  });

  it("is 0 with autoMaxAge 0, which lets a browser keep nothing", async () => {
    const { r, listed } = await published(0);
    expect(listed).toEqual([
      ["/event", undefined],
      ["/a", 0],
    ]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/b", status: 301, maxAge: 0 });
  });

  it("is not said with autoMaxAge false", async () => {
    const { r, listed } = await published(false);
    expect(listed).toEqual([
      ["/event", undefined],
      ["/a", undefined],
    ]);
    expect(expectOk(await r.lookup("/a"))).toEqual({ to: "/b", status: 301 });
  });
});
