import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import contentModule from "@michaelthielemann/kestrel-content-default";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import {
  createFakePersistence,
  type FakePersistence,
} from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { ImportCheck } from "@michaelthielemann/kestrel-contracts/transferContext";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { routedSite } from "./__fixtures__/routed.ts";
import siteModule from "./module.ts";
import { routeWith } from "./routes.ts";

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "published"], localized: true },
        parent: { type: "ref", to: "pages" },
      },
    },
  },
};

const ROUTES = { pages: routeWith({ home: "home", liveWhen: { status: "published" }, parentField: "parent" }) };

const checkWriter = defineModule({
  name: "test/check",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  setup: async (): Promise<ImportCheck | undefined> => undefined,
  steps: (before) => ({
    before: async (ctx: Context) => ok(before === undefined ? ctx : { ...ctx, importCheck: before }),
  }),
  describe: () => ({ before: { summary: "an earlier verdict", reads: [], writes: ["importCheck?"] } }),
});

const WRITES = new Set(["createOne", "createMany", "updateOne", "updateMany", "deleteOne", "deleteMany", "scope"]);

function countingWrites(db: FakePersistence): { db: FakePersistence; writes: () => number } {
  let writes = 0;
  const counted = new Proxy(db, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || !WRITES.has(property) || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        writes++;
        return Reflect.apply(boundaryCast<(...a: unknown[]) => unknown>(value, "host"), target, args);
      };
    },
  });
  return { db: counted, writes: () => writes };
}

async function site() {
  const counter = countingWrites(createFakePersistence());
  const routed = await routedSite({ model: MODEL, routes: ROUTES, reservedPaths: ["/admin"], db: counter.db });
  const page = async (fields: Record<string, unknown>): Promise<string> =>
    expectOk(await routed.content.create("pages", { status: "published", title: String(fields.slug), ...fields })).id;
  const plan = async (
    payload: Record<string, unknown>,
    id?: string,
    before?: ImportCheck,
    shown?: readonly string[],
  ): Promise<ImportCheck | undefined> => {
    let seen: ImportCheck | undefined;
    const steps = ["test.before", "test.keep", "site.planImport:pages", "test.capture"];
    const res = await runPipeline(
      definePipeline({ name: "planPage", steps }),
      { payload, ...(id === undefined ? {} : { params: { id } }) },
      {
        modules: [
          { module: contentModule, instance: routed.raw },
          { module: siteModule, instance: routed.site },
          { module: checkWriter, instance: before },
        ],
        steps: {
          "test.keep": async (ctx: Context) =>
            ok(shown === undefined ? ctx : { ...ctx, keptFields: { except: shown } }),
          "test.capture": async (ctx: Context) => {
            seen = ctx.importCheck;
            return ok(ctx);
          },
        },
        writes: { "test.keep": ["keptFields?"] },
      },
    );
    expect(res.error).toBeUndefined();
    return seen;
  };
  return { ...routed, page, plan, writes: counter.writes };
}

describe("site.planImport", () => {
  it("answers a free path, and for an entry under an existing parent the nested one", async () => {
    const s = await site();
    const parent = await s.page({ slug: "ueber-uns" });
    expect(await s.plan({ slug: "team" }, randomUUID())).toEqual({
      status: "new",
      path: { path: "/team", conflict: null },
    });
    expect(await s.plan({ slug: "team", parent }, randomUUID(), { status: "new" })).toEqual({
      status: "new",
      path: { path: "/ueber-uns/team", conflict: null, parent },
    });
    expect(await s.plan({ slug: "team", locale: "en" }, randomUUID())).toEqual({
      status: "new",
      path: { path: "/en/team", conflict: null },
    });
  });

  it("names the document that holds a taken path and marks the entry as a conflict, but not for the document itself", async () => {
    const s = await site();
    const holder = await s.page({ slug: "kontakt" });
    expect(await s.plan({ slug: "kontakt" }, randomUUID(), { status: "new" })).toEqual({
      status: "conflict",
      reason: "path",
      path: { path: "/kontakt", conflict: { reason: "taken", id: holder } },
    });
    expect(await s.plan({ slug: "kontakt" }, holder, { status: "unchanged", existingId: holder })).toEqual({
      status: "unchanged",
      existingId: holder,
      path: { path: "/kontakt", conflict: null },
    });
    const other = await s.page({ slug: "andere" });
    expect(
      await s.plan({ slug: "kontakt" }, randomUUID(), { status: "conflict", existingId: other, reason: "unique" }),
    ).toEqual({
      status: "conflict",
      existingId: other,
      reason: "unique",
      path: { path: "/kontakt", conflict: { reason: "taken", id: holder } },
    });
  });

  it("on a re-import compares with the stored document the earlier check matched, not with the fresh id", async () => {
    const s = await site();
    const stored = await s.page({ slug: "kontakt" });
    const fresh = randomUUID();
    expect(await s.plan({ slug: "kontakt" }, fresh, { status: "unchanged", existingId: stored })).toEqual({
      status: "unchanged",
      existingId: stored,
      path: { path: "/kontakt", conflict: null },
    });
    expect(
      await s.plan({ slug: "kontakt", title: "Neu" }, fresh, {
        status: "changed",
        existingId: stored,
        reason: "differs",
      }),
    ).toEqual({ status: "changed", existingId: stored, reason: "differs", path: { path: "/kontakt", conflict: null } });
    const other = await s.page({ slug: "impressum" });
    expect(
      await s.plan({ slug: "impressum" }, fresh, { status: "changed", existingId: stored, reason: "differs" }),
    ).toEqual({
      status: "conflict",
      existingId: stored,
      reason: "path",
      path: { path: "/impressum", conflict: { reason: "taken", id: other } },
    });
  });

  it.each([
    ["parent", ["title", "slug", "status"]],
    ["slug", ["title", "parent", "status"]],
  ])("keeps the reason and no address for a run that may not see the %s", async (_hidden, shown) => {
    const s = await site();
    const parent = await s.page({ slug: "ueber-uns" });
    const holder = await s.page({ slug: "team", parent });
    const id = await s.page({ slug: "kontakt", parent });
    expect(await s.plan({ slug: "team" }, id)).toMatchObject({
      path: { path: "/ueber-uns/team", conflict: { reason: "taken", id: holder } },
    });
    expect(await s.plan({ slug: "team" }, id, undefined, shown)).toEqual({
      status: "conflict",
      reason: "path",
      path: { path: null, conflict: { reason: "taken", id: holder } },
    });
    expect(await s.plan({ slug: "frei", parent }, id, undefined, shown)).toEqual({
      status: "new",
      path: { path: null, conflict: null, ...(shown.includes("parent") ? { parent } : {}) },
    });
  });

  it("refuses a reserved path", async () => {
    const s = await site();
    expect(await s.plan({ slug: "admin" }, randomUUID())).toEqual({
      status: "conflict",
      reason: "path",
      path: { path: "/admin", conflict: { reason: "reserved" } },
    });
  });

  it("answers no path when it cannot be computed yet: a parent the store does not hold, or no slug", async () => {
    const s = await site();
    const missing = randomUUID();
    expect(await s.plan({ slug: "team", parent: missing }, randomUUID())).toEqual({
      status: "new",
      path: { path: null, conflict: null, parent: missing },
    });
    expect(await s.plan({ title: "Nur Titel" }, randomUUID())).toEqual({
      status: "new",
      path: { path: null, conflict: null },
    });
  });

  it("writes nothing", async () => {
    const s = await site();
    await s.page({ slug: "kontakt" });
    const before = s.writes();
    const emitted = s.emitted.length;
    expect(before).toBeGreaterThan(0);
    await s.plan({ slug: "kontakt" }, randomUUID());
    await s.plan({ slug: "neu" }, randomUUID());
    expect(s.writes()).toBe(before);
    expect(s.emitted).toHaveLength(emitted);
  });
});
