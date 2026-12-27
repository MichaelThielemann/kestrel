import { describe, it, expect } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { Content, ContentDocument } from "@michaelthielemann/kestrel-contracts/content";
import { err, failure, ok } from "@michaelthielemann/kestrel-contracts/errors";
import { PERSISTENCE, type Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, DONE } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { createRedirects, requestPath } from "./impl.ts";
import module from "./module.ts";
import { RedirectRuleError } from "./rules.ts";

const config = {
  type: "redirects",
  field: "rules",
  prefix: "site/",
  key: "redirects.json",
  reservedPaths: ["/admin", "/api"],
};

function fakeContent(initial?: unknown): {
  content: Content;
  reads: () => number;
  set(rules: unknown, updatedAt: number): void;
} {
  let doc: ContentDocument | null =
    initial === undefined ? null : ({ id: "redirects", createdAt: 1, updatedAt: 1, rules: initial } as const);
  let reads = 0;
  const content: Pick<Content, "get"> = {
    async get(type: string) {
      reads += 1;
      return ok(type === "redirects" ? doc : null);
    },
  };
  return {
    content: boundaryCast<Content>(content, "host"),
    reads: () => reads,
    set: (rules, updatedAt) => (doc = { id: "redirects", createdAt: 1, updatedAt, rules } as const),
  };
}

function fakeBlobs(failPut = false): Blobstore & { blobs: Map<string, { data: Uint8Array; contentType: string }> } {
  const blobs = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    blobs,
    async put(k, data, options) {
      if (failPut) return err(failure("TRANSIENT", "s3 down"));
      blobs.set(k, { data, contentType: options?.contentType ?? "application/octet-stream" });
      return ok();
    },
    async get(k) {
      return ok(blobs.get(k)?.data ?? null);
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

function stubLogger() {
  const errors: string[] = [];
  const logger: Logger = { step() {}, info() {}, error: (m) => errors.push(m) };
  return { logger, errors };
}

const rules = [
  { from: "/blog/*", to: "/artikel/$1" },
  { from: "/event", to: "/aktion", status: "302" },
];

describe("requestPath", () => {
  it("adds the leading slash and strips the query", () => {
    expect(requestPath("blog/x?y=1")).toBe("/blog/x");
    expect(requestPath("")).toBe("/");
    expect(requestPath("/a/")).toBe("/a/");
  });
});

describe("validate", () => {
  it("accepts good rules and absent rules, rejects bad rows with the row number", async () => {
    const r = await createRedirects(config, {
      content: fakeContent().content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await r.validate(rules))).toBeUndefined();
    expect(expectOk(await r.validate(null))).toBeUndefined();
    await expect(r.validate([{ from: "/a", to: "/b/$1" }])).rejects.toThrow(RedirectRuleError);
    await expect(r.validate([{ from: "/a", to: "/b/$1" }])).rejects.toThrow(/^Row 1:/);
  });
});

describe("reserved paths", () => {
  it("validate rejects a source under a reserved path with the row number", async () => {
    const r = await createRedirects(config, {
      content: fakeContent().content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    await expect(
      r.validate([
        { from: "/a", to: "/b" },
        { from: "/admin/x", to: "/c" },
      ]),
    ).rejects.toThrow(/^Row 2: .*reserved path \/admin/);
  });
  it("lookup and export leave out a stored rule under a reserved path and log it", async () => {
    const stored = [
      { from: "/admin/login", to: "/gone" },
      { from: "/old", to: "/new" },
    ];
    const { logger, errors } = stubLogger();
    const c = fakeContent(stored);
    const blobs = fakeBlobs();
    const r = await createRedirects(config, { content: c.content, blobs, db: createFakePersistence(), logger });
    expect(expectOk(await r.lookup("/admin/login"))).toBeNull();
    expect(expectOk(await r.lookup("/old"))).toEqual({ to: "/new", status: 301 });
    expect(errors.some((line) => /Row 1: .*reserved path \/admin/.test(line))).toBe(true);
    const exported = expectOk(await r.export());
    expect(exported.rules).toBe(1);
    expect(exported.skipped).toEqual([expect.stringMatching(/^Row 1: .*reserved path/)]);
    expect(exported.skippedRules).toEqual([{ row: 1, field: "from", reason: "reserved-path", path: "/admin" }]);
  });
});

describe("stored rows that cannot be read", () => {
  it("lookup and export leave out a row whose status is not text or a number", async () => {
    const stored: unknown = JSON.parse('[{"from":"/ok","to":"/t"},{"from":"/a","to":"/b","status":{"toString":1}}]');
    const r = await createRedirects(config, {
      content: fakeContent(stored).content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await r.lookup("/ok"))).toEqual({ to: "/t", status: 301 });
    expect(expectOk(await r.lookup("/a"))).toBeNull();
    const exported = expectOk(await r.export());
    expect(exported.rules).toBe(1);
    expect(exported.skippedRules).toEqual([{ row: 2, field: "status", reason: "invalid-status" }]);
  });
});

describe("lookup", () => {
  it("matches first-wins, substitutes $n, returns null without a hit or without a singleton", async () => {
    const c = fakeContent(rules);
    const r = await createRedirects(config, {
      content: c.content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await r.lookup("/blog/hallo"))).toEqual({ to: "/artikel/hallo", status: 301 });
    expect(expectOk(await r.lookup("/event/"))).toEqual({ to: "/aktion", status: 302 });
    expect(expectOk(await r.lookup("/nope"))).toBeNull();
    const empty = await createRedirects(config, {
      content: fakeContent().content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await empty.lookup("/blog/x"))).toBeNull();
  });
  it("recompiles only when updatedAt changes and skips broken rows once per version", async () => {
    const c = fakeContent(rules);
    const { logger, errors } = stubLogger();
    const r = await createRedirects(config, {
      content: c.content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger,
    });
    await r.lookup("/a");
    await r.lookup("/b");
    expect(c.reads()).toBe(2);
    c.set(
      [
        { from: "/bad?x", to: "/c" },
        { from: "/neu", to: "/n" },
      ],
      2,
    );
    expect(expectOk(await r.lookup("/neu"))).toEqual({ to: "/n", status: 301 });
    expect(expectOk(await r.lookup("/neu"))).toEqual({ to: "/n", status: 301 });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/Row 1/);
  });
  it("corrects a list for a comparison with the stored one, keeps an address that is stored as sent and refuses none", async () => {
    const redirects = (stored: unknown) =>
      createRedirects(config, {
        content: fakeContent(stored).content,
        blobs: fakeBlobs(),
        db: createFakePersistence(),
        logger: stubLogger().logger,
      });
    const r = await redirects([{ from: " /a", to: "b" }, { from: "/ /", to: "/c" }, "no row"]);
    expect(
      expectOk(
        await r.correct([{ from: " /a", to: " b" }, { from: "/ /", to: "/c" }, "no row", { from: " /a", to: 7 }]),
      ),
    ).toEqual([{ from: " /a", to: "/b" }, { from: "/ /", to: "/c" }, "no row", { from: "/a", to: 7 }]);
    expect(expectOk(await r.correct("no list"))).toBe("no list");
    const empty = await redirects(undefined);
    expect(expectOk(await empty.correct([{ from: "/ /", to: "b " }]))).toEqual([{ from: "/ /", to: "/b" }]);
  });
  it("passes a persistence failure through as TRANSIENT", async () => {
    const content: Pick<Content, "get"> = {
      async get() {
        return err(failure("TRANSIENT", "db busy"));
      },
    };
    const r = await createRedirects(config, {
      content: boundaryCast<Content>(content, "host"),
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expectErr(await r.correct([{ from: "/x", to: "/y" }]), "TRANSIENT");
    const error = expectErr(await r.lookup("/x"), "TRANSIENT");
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
  });
});

describe("lookup with a malformed rule list", () => {
  it("fails open (null, one logger error, no repeat on the second lookup)", async () => {
    const c = fakeContent({ a: 1 });
    const { logger, errors } = stubLogger();
    const r = await createRedirects(config, {
      content: c.content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger,
    });
    expect(expectOk(await r.lookup("/x"))).toBeNull();
    expect(expectOk(await r.lookup("/x"))).toBeNull();
    expect(errors).toHaveLength(1);
  });
  it("export still throws – a broken container must not silently publish []", async () => {
    const c = fakeContent({ a: 1 });
    const r = await createRedirects(config, {
      content: c.content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    await expect(r.export()).rejects.toThrow(/must be a list/);
  });
});

describe("export", () => {
  it("writes the compiled list to prefix+key and reports skipped rows", async () => {
    const c = fakeContent([...rules, { from: "/bad?x", to: "/c" }]);
    const blobs = fakeBlobs();
    const { logger, errors } = stubLogger();
    const r = await createRedirects(config, { content: c.content, blobs, db: createFakePersistence(), logger });
    const out = expectOk(await r.export());
    expect(out).toEqual({
      rules: 2,
      skipped: [expect.stringMatching(/^Row 3:/)],
      skippedRules: [{ row: 3, field: "from", reason: "query-or-fragment" }],
    });
    expect(errors).toHaveLength(1);
    const blob = blobs.blobs.get("site/redirects.json");
    expect(blob?.contentType).toBe("application/json");
    const parsed = boundaryCast<Array<{ target: string; status: number }>>(
      JSON.parse(new TextDecoder().decode(blob?.data)),
      "json",
    );
    expect(parsed.map((x) => [x.target, x.status])).toEqual([
      ["/artikel/$1", 301],
      ["/aktion", 302],
    ]);
  });
  it("writes [] when the singleton is absent and passes a blobstore failure through as TRANSIENT", async () => {
    const blobs = fakeBlobs();
    const r = await createRedirects(config, {
      content: fakeContent().content,
      blobs,
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await r.export())).toEqual({ rules: 0, skipped: [], skippedRules: [] });
    expect(new TextDecoder().decode(blobs.blobs.get("site/redirects.json")?.data)).toBe("[]");
    const failing = await createRedirects(config, {
      content: fakeContent(rules).content,
      blobs: fakeBlobs(true),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    const error = expectErr(await failing.export(), "TRANSIENT");
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
  });
});

describe("render", () => {
  it("returns the publishable rules", async () => {
    const r = await createRedirects(config, {
      content: fakeContent(rules).content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await r.render()).map((x) => x.target)).toEqual(["/artikel/$1", "/aktion"]);
    const empty = await createRedirects(config, {
      content: fakeContent().content,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expect(expectOk(await empty.render())).toEqual([]);
  });
});

describe("module steps", () => {
  async function steps(initial?: unknown, blobs = fakeBlobs(), db: Persistence = createFakePersistence()) {
    const c = fakeContent(initial);
    const { logger } = stubLogger();
    const deps: Deps = {
      get<T>(contract: Contract<T>): T {
        if (contract.name === "content@1") return boundaryCast<T>(c.content, "host");
        if (contract.name === PERSISTENCE.name) return boundaryCast<T>(db, "host");
        return boundaryCast<T>(blobs, "host");
      },
      find: () => undefined,
      logger,
      root: process.cwd(),
      eventTriggers: [],
    };
    const instance = await module.setup(module.configSchema.parse({ prefix: "site/" }), deps);
    return module.steps!(instance);
  }
  const ctx = (params: Record<string, string> = {}, payload: Record<string, unknown> = {}) =>
    createContext({ trigger: { kind: "http", name: "GET /site/*path" }, params, payload });

  it("lookup ends the pipeline with a redirect result, passes through otherwise", async () => {
    const s = await steps(rules);
    const done = expectOk(await s.lookup(ctx({ path: "blog/x?a=1" })));
    expect(done.result).toEqual({ redirect: { to: "/artikel/x", status: 301 } });
    expect(Reflect.get(done, DONE)).toBe(true);
    const passedThrough = expectOk(await s.lookup(ctx({ path: "kein-treffer" })));
    expect(passedThrough).toMatchObject({ params: { path: "kein-treffer" } });
    expect(Reflect.get(passedThrough, DONE)).toBeUndefined();
  });

  it("lookup wins over what a later site.resolve would find (ctx.done short-circuits the pipeline)", async () => {
    const s = await steps(rules);
    const done = expectOk(await s.lookup(ctx({ path: "event" })));
    expect(done.result).toEqual({ redirect: { to: "/aktion", status: 302 } });
  });

  it("lookup keeps an absolute https:// target unchanged, substituting $1", async () => {
    const s = await steps([{ from: "/old/*", to: "https://new.example.com/$1" }]);
    const done = expectOk(await s.lookup(ctx({ path: "old/hallo" })));
    expect(done.result).toEqual({ redirect: { to: "https://new.example.com/hallo", status: 301 } });
  });
  it("validate fails with VALIDATION and the row message, passes absent field", async () => {
    const s = await steps();
    const error = expectErr(await s.validate(ctx({}, { rules: [{ from: "/a", to: "/$1" }] })), "VALIDATION");
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/^redirects: Row 1/);
    expect(error.details).toEqual({
      row: 1,
      field: "to",
      reason: "placeholder-out-of-range",
      fields: [{ field: "rules", path: "/rules/0/to", message: error.message.replace(/^redirects: /, "") }],
    });
    expect(expectOk(await s.validate(ctx({}, {}))).result).toBeUndefined();
  });
  it("export returns a summary and passes a blobstore TRANSIENT failure through", async () => {
    const ok1 = await steps(rules);
    expect(expectOk(await ok1.export(ctx())).result).toMatchObject({
      redirects: { rules: 2, skipped: [], skippedRules: [] },
    });
    const withPrevious = { ...ctx(), result: { documents: 3 } };
    const merged = expectOk(await ok1.export(withPrevious));
    expect(merged.result).toEqual({ documents: 3, redirects: { rules: 2, skipped: [], skippedRules: [] } });
    const bad = await steps(rules, fakeBlobs(true));
    const error = expectErr(await bad.export(ctx()), "TRANSIENT");
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
  });
  it("render sets the rule list as result", async () => {
    const s = await steps(rules);
    const result = expectOk(await s.render(ctx())).result as Array<{ status: number }>;
    expect(result).toEqual([expect.objectContaining({ status: 301 }), expect.objectContaining({ status: 302 })]);
  });
});

describe("match", () => {
  const stored = [
    { from: "/blog/*", to: "/artikel/$1" },
    { from: "/event", to: "/aktion", status: "302" },
    { from: "/docs/**", to: "/hilfe/$1", status: "308" },
  ];
  const make = async (rows?: unknown, overrides: Partial<typeof config> = {}) =>
    createRedirects(
      { ...config, ...overrides },
      {
        content: fakeContent(rows).content,
        blobs: fakeBlobs(),
        db: createFakePersistence(),
        logger: stubLogger().logger,
      },
    );

  it("answers per path the stored rule that covers it, by its row in the stored list, and null for the rest", async () => {
    const r = await make(stored);
    const { matches, skippedRules } = expectOk(await r.match(["/blog/hallo", "/event", "/docs/a/b", "/nope"]));
    expect(matches).toEqual([
      { path: "/blog/hallo", rule: { row: 1, from: "/blog/*", to: "/artikel/$1", status: 301 } },
      { path: "/event", rule: { row: 2, from: "/event", to: "/aktion", status: 302 } },
      { path: "/docs/a/b", rule: { row: 3, from: "/docs/**", to: "/hilfe/$1", status: 308 } },
      { path: "/nope", rule: null },
    ]);
    expect(skippedRules).toEqual([]);
  });

  it("normalises a path as lookup does: leading slash, no query, a trailing slash is tolerated", async () => {
    const r = await make(stored);
    const { matches } = expectOk(await r.match(["event/", "/event?x=1", "/blog/hallo/", "/blog"]));
    expect(matches.map((m) => m.rule?.row ?? null)).toEqual([2, 2, 1, null]);
    expect(matches.map((m) => m.path)).toEqual(["event/", "/event?x=1", "/blog/hallo/", "/blog"]);
  });

  it("matches a locale-prefixed path literally, as lookup does", async () => {
    const r = await make([{ from: "/en/about", to: "/en/about-us" }]);
    const { matches } = expectOk(await r.match(["/en/about", "/about"]));
    expect(matches.map((m) => m.rule?.row ?? null)).toEqual([1, null]);
  });

  it("answers the first of several rules that match, as lookup does", async () => {
    const r = await make([
      { from: "/a/*", to: "/one" },
      { from: "/a/b", to: "/two" },
    ]);
    expect(expectOk(await r.match(["/a/b"])).matches[0]?.rule).toMatchObject({ row: 1, to: "/one" });
    expect(expectOk(await r.lookup("/a/b"))).toEqual({ to: "/one", status: 301 });
  });

  it("leaves out a stored rule under a reserved path and a row that cannot be read, and keeps the stored row numbers", async () => {
    const r = await make([
      { from: "/admin/login", to: "/gone" },
      { from: "/old", to: "/new" },
      { from: "/bad", to: "/x", status: "303" },
      { from: "/x/**", to: "/home" },
    ]);
    const { matches, skippedRules } = expectOk(await r.match(["/admin/login", "/old", "/bad", "/x/y"]));
    expect(matches.map((m) => m.rule?.row ?? null)).toEqual([null, 2, null, 4]);
    expect(skippedRules).toEqual([
      { row: 1, field: "from", reason: "reserved-path", path: "/admin" },
      { row: 3, field: "status", reason: "invalid-status" },
    ]);
    expect(expectOk(await r.lookup("/admin/login"))).toBeNull();
  });

  it("matches no rule beyond the longest path lookup accepts", async () => {
    const r = await make([{ from: "/**", to: "/home" }]);
    expect(expectOk(await r.match([`/${"a".repeat(2100)}`])).matches[0]?.rule).toBeNull();
  });

  it("tests the given rules instead of the stored ones, with the same canonicalisation, reserved paths and skipped rows", async () => {
    const r = await make(stored);
    const { matches, skippedRules } = expectOk(
      await r.match(
        ["/event", "/draft/", "/admin/x"],
        [
          { from: "draft", to: "/neu" },
          { from: "/admin/*", to: "/y" },
        ],
      ),
    );
    expect(matches).toEqual([
      { path: "/event", rule: null },
      { path: "/draft/", rule: { row: 1, from: "/draft", to: "/neu", status: 301 } },
      { path: "/admin/x", rule: null },
    ]);
    expect(skippedRules).toEqual([{ row: 2, field: "from", reason: "reserved-path", path: "/admin" }]);
  });

  it("tests an empty list of given rules as no rules", async () => {
    const r = await make(stored);
    expect(expectOk(await r.match(["/event"], [])).matches).toEqual([{ path: "/event", rule: null }]);
  });

  it("rejects given rules that are not a list, as validate does", async () => {
    const r = await make(stored);
    await expect(r.match(["/event"], "nope")).rejects.toMatchObject({ reason: "not-a-list" });
  });

  it("answers null for every path when the stored rules are not a list, as lookup does", async () => {
    const r = await make("nope");
    expect(expectOk(await r.match(["/event"])).matches).toEqual([{ path: "/event", rule: null }]);
  });

  it("answers null for every path without a stored singleton", async () => {
    const r = await make();
    expect(expectOk(await r.match(["/event"])).matches).toEqual([{ path: "/event", rule: null }]);
  });

  it("does not look at automatic redirects", async () => {
    const r = await make([]);
    expectOk(await r.recordMoves([{ type: "pages", id: "1", locale: "de", from: "/alt", to: "/neu", seq: 1 }]));
    expect(expectOk(await r.lookup("/alt"))).toEqual({ to: "/neu", status: 301 });
    expect(expectOk(await r.match(["/alt"])).matches).toEqual([{ path: "/alt", rule: null }]);
  });

  it("answers TRANSIENT when the settings cannot be read", async () => {
    const failing = boundaryCast<Content>({ get: async () => err(failure("TRANSIENT", "db down")) }, "host");
    const r = await createRedirects(config, {
      content: failing,
      blobs: fakeBlobs(),
      db: createFakePersistence(),
      logger: stubLogger().logger,
    });
    expectErr(await r.match(["/event"]), "TRANSIENT");
  });
});
