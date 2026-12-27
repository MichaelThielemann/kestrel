import { describe, expect, it } from "vitest";
import authz, { configSchema as authzConfigSchema } from "@michaelthielemann/kestrel-authz-roles";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { ok } from "@michaelthielemann/kestrel/result";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { Context } from "@michaelthielemann/kestrel/context";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema } from "./module.ts";

const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, unique: true },
        title: { type: "text", localized: true },
        status: { type: "enum", options: ["draft", "published"], required: true },
        qty: "number",
        due: "date",
        flag: "boolean",
        body: "richtext",
        extra: "json",
      },
    },
  },
};

const ROWS = [
  { slug: "a", title: { de: "Apfel", en: "Apple" }, status: "published", qty: 1, due: "2026-01-10", flag: true },
  { slug: "b", title: { de: "Birne", en: "Pear" }, status: "draft", qty: 5, due: "2026-02-10", flag: false },
  { slug: "c", title: { de: "Kirsche", en: "Cherry" }, status: "published", qty: 9, due: "2026-03-10", flag: true },
];

async function boot() {
  const db = createFakePersistence();
  const providers = new Map<string, unknown>([[PERSISTENCE.name, db]]);
  const deps: Deps = {
    get<T>(contract: Contract<T>): T {
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
  const instance = await module.setup(configSchema.parse(MODEL), deps);
  const under = { modules: [{ module, instance }] };
  for (const row of ROWS) {
    const created = await runPipeline(
      definePipeline({ name: "seed", steps: ["content.create:notes"] }),
      {
        body: {
          slug: row.slug,
          title: row.title.de,
          status: row.status,
          qty: row.qty,
          due: Date.parse(row.due),
          flag: row.flag,
        },
      },
      under,
    );
    expect(created, JSON.stringify(created)).toMatchObject({ status: 200 });
    const english = await runPipeline(
      definePipeline({ name: "seed", steps: ["content.update:notes"] }),
      {
        params: { id: boundaryCast<{ id: string }>(created.result, "host").id },
        body: { title: row.title.en },
        query: { locale: "en" },
      },
      under,
    );
    expect(english, JSON.stringify(english)).toMatchObject({ status: 200 });
  }
  return instance;
}

const bareDeps: Deps = {
  get: () => boundaryCast<never>(undefined, "host"),
  find: () => undefined,
  logger: silentLogger,
  root: process.cwd(),
  eventTriggers: [],
};

const slugs = (res: RunResult): string[] =>
  boundaryCast<{ items: Array<{ slug: string }> }>(res.result, "host")
    .items.map((i) => i.slug)
    .sort();

async function list(arg: string, query: Record<string, unknown>) {
  const instance = await boot();
  return runPipeline(
    definePipeline({ name: "p", steps: [`content.list:notes${arg}`] }),
    { query },
    { modules: [{ module, instance }] },
  );
}

describe("content/default: list?filter=", () => {
  const ARG = "?filter=slug,status,qty,due,flag,title,createdAt";

  it("keeps the items whose field equals a bare value, an eq value, or one of an in list", async () => {
    expect(slugs(await list(ARG, { status: "published" }))).toEqual(["a", "c"]);
    expect(slugs(await list(ARG, { "status[eq]": "draft" }))).toEqual(["b"]);
    expect(slugs(await list(ARG, { "slug[in]": "a, c" }))).toEqual(["a", "c"]);
    expect(slugs(await list(ARG, { flag: "false" }))).toEqual(["b"]);
  });

  it("applies the bounds of number, date and system timestamp fields", async () => {
    expect(slugs(await list(ARG, { "qty[gte]": "5" }))).toEqual(["b", "c"]);
    expect(slugs(await list(ARG, { "qty[lte]": "5" }))).toEqual(["a", "b"]);
    expect(slugs(await list(ARG, { "due[gte]": "2026-02-01" }))).toEqual(["b", "c"]);
    expect(slugs(await list(ARG, { "due[lte]": String(Date.parse("2026-01-31")) }))).toEqual(["a"]);
    expect(slugs(await list(ARG, { "createdAt[gte]": "0" }))).toEqual(["a", "b", "c"]);
    expect(slugs(await list(ARG, { "createdAt[gte]": String(Date.now() + 100000) }))).toEqual([]);
  });

  it("counts total over the filtered set and pages it", async () => {
    const res = await list(ARG, { status: "published", limit: "1" });
    expect(boundaryCast<{ items: unknown[]; total: number }>(res.result, "host")).toMatchObject({ total: 2 });
  });

  it("filters a localized field on the column of the requested locale", async () => {
    expect(slugs(await list(ARG, { title: "Apple", locale: "en" }))).toEqual(["a"]);
    expect(slugs(await list(ARG, { title: "Apple", locale: "de" }))).toEqual([]);
    expect(slugs(await list(ARG, { title: "Apfel" }))).toEqual(["a"]);
    expect(slugs(await list(ARG, { "title[in]": "Pear,Cherry", locale: "en" }))).toEqual(["b", "c"]);
  });

  it("narrows _translations to the locales whose own values match the filter", async () => {
    const res = await list(ARG, { title: "Apple", locale: "en" });
    const [item] = boundaryCast<{ items: Array<{ _translations: Record<string, boolean> }> }>(res.result, "host").items;
    expect(item?._translations).toEqual({ de: false, en: true });
  });

  it("ignores a parameter for a field the step argument does not list", async () => {
    expect(slugs(await list("?filter=slug", { status: "draft" }))).toEqual(["a", "b", "c"]);
    expect(slugs(await list("", { status: "draft" }))).toEqual(["a", "b", "c"]);
  });

  it("never lets a request override a fixed filter of the step argument", async () => {
    const arg = "?status=published&filter=slug,qty";
    expect(slugs(await list(arg, { status: "draft" }))).toEqual(["a", "c"]);
    expect(slugs(await list(arg, { status: "draft", "qty[gte]": "5" }))).toEqual(["c"]);
  });

  it("refuses a value that does not fit the field with a machine-readable reason", async () => {
    for (const query of [
      { "due[gte]": "soon" },
      { "qty[in]": "1,x" },
      { "status[in]": "draft,archived" },
      { slug: "" },
    ]) {
      const res = await list(ARG, query);
      expect(res, JSON.stringify(query)).toMatchObject({
        status: 400,
        code: "VALIDATION",
        details: { reason: "invalid-filter-value" },
      });
    }
  });

  it("refuses a value the described parameter's schema rejects, naming the parameter", async () => {
    for (const [key, value] of [
      ["status", "archived"],
      ["qty", "many"],
      ["flag", "yes"],
      ["createdAt[gte]", "1.5"],
    ] as const) {
      const res = await list(ARG, { [key]: value });
      expect(res, key).toMatchObject({ status: 400, code: "VALIDATION" });
      expect(res.details?.problems, key).toEqual([expect.objectContaining({ path: `$.${key}` })]);
    }
  });

  it("refuses an operator the field type does not take, naming field and operator", async () => {
    for (const [key, field, operator] of [
      ["slug[gte]", "slug", "gte"],
      ["flag[in]", "flag", "in"],
      ["status[like]", "status", "like"],
      ["qty[]", "qty", ""],
    ] as const) {
      const res = await list(ARG, { [key]: "1" });
      expect(res, key).toMatchObject({
        status: 400,
        code: "VALIDATION",
        details: { reason: "unsupported-filter-operator", field, operator },
      });
    }
  });

  it("refuses two operators or two values for one field", async () => {
    expect(await list(ARG, { "qty[gte]": "1", "qty[lte]": "9" })).toMatchObject({
      status: 400,
      details: { reason: "conflicting-filter-operators", field: "qty" },
    });
    expect(await list(ARG, { status: "draft", "status[in]": "draft,published" })).toMatchObject({
      status: 400,
      details: { reason: "conflicting-filter-operators" },
    });
    expect(await list(ARG, { qty: ["1", "2"] })).toMatchObject({ status: 400, code: "VALIDATION" });
  });

  it("fails to build the step with step-argument for an unusable filter argument", async () => {
    const instance = await boot();
    const steps = module.steps!(instance);
    for (const arg of [
      "notes?filter=",
      "notes?filter=nope",
      "notes?filter=body",
      "notes?filter=extra",
      "notes?status=published&filter=status",
      "notes?filter=sort",
      "notes?filter=limit",
      "notes?fallback=true&filter=slug",
    ]) {
      expect(() => steps.list(arg), arg).toThrow(
        expect.objectContaining({ code: "step-argument", module: "content/default" }),
      );
    }
  });

  it("describes the parameters with the operators of each type and declares searchedFields", async () => {
    const instance = await boot();
    const list = module.describe!(instance).list;
    const description = typeof list === "function" ? list("notes?filter=slug,status,qty,due,flag,id") : list;
    const query = boundaryCast<Record<string, Record<string, unknown>>>(description.query, "host");
    expect(
      Object.keys(query)
        .filter((key) => /^(slug|status|qty|due|flag|id)/.test(key))
        .sort(),
    ).toEqual(
      [
        "slug",
        "slug[eq]",
        "slug[in]",
        "status",
        "status[eq]",
        "status[in]",
        "qty",
        "qty[eq]",
        "qty[in]",
        "qty[gte]",
        "qty[lte]",
        "due",
        "due[eq]",
        "due[in]",
        "due[gte]",
        "due[lte]",
        "flag",
        "flag[eq]",
        "id",
        "id[eq]",
        "id[in]",
      ].sort(),
    );
    expect(query.status).toMatchObject({ type: "string", enum: ["draft", "published"] });
    expect(query.qty).toMatchObject({ type: "number" });
    expect(description.writes).toEqual(["result", "searchedFields?"]);
    const plain = module.describe!(instance).list;
    expect((typeof plain === "function" ? plain("notes") : plain).writes).toEqual(["result"]);
  });

  it("names the filtered fields on the context, without the system fields, and only when a filter applied", async () => {
    const instance = await boot();
    let seen: unknown = "unset";
    const probe = async (ctx: Context) => {
      seen = ctx.searchedFields;
      return ok(ctx);
    };
    const run = (query: Record<string, unknown>) =>
      runPipeline(
        definePipeline({ name: "p", steps: [`content.list:notes${ARG}`, "probe.read"] }),
        { query },
        { modules: [{ module, instance }], steps: { "probe.read": probe }, writes: { "probe.read": [] } },
      );
    await run({ status: "draft", "qty[gte]": "1", "createdAt[gte]": "0" });
    expect(seen).toEqual(["status", "qty"]);
    await run({ limit: "1" });
    expect(seen).toBeUndefined();
  });
});

describe("content/default: list?filter= under a field grant", () => {
  const authzConfig = authzConfigSchema.parse({
    roles: { editor: ["*"], reviewer: ["notes.read"] },
    anonymous: ["notes.read"],
    anonymousFields: { notes: ["slug", "title", "status", "id"] },
    fields: { reviewer: { notes: ["qty"] } },
  });

  async function request(query: Record<string, unknown>, role?: string) {
    const instance = await boot();
    const authzInstance = await authz.setup(authzConfig, bareDeps);
    const signIn = async (ctx: Context) =>
      ok(role === undefined ? ctx : { ...ctx, identity: { id: "u", claims: { roles: [role] } } });
    return runPipeline(
      definePipeline({
        name: "grant",
        steps: [
          "probe.signIn",
          "authz.require:notes.read",
          `content.list:notes${"?filter=slug,status,qty,due,createdAt,id"}`,
          "authz.fields:notes?shape=list",
        ],
      }),
      { query },
      {
        modules: [
          { module, instance },
          { module: authz, instance: authzInstance },
        ],
        steps: { "probe.signIn": signIn },
        writes: { "probe.signIn": ["identity?"] },
      },
    );
  }

  it("refuses a filter on a field the caller's grant does not name whole, with a stable reason and the field", async () => {
    const res = await request({ qty: "5" });
    expect(res).toMatchObject({
      status: 400,
      code: "VALIDATION",
      details: { reason: "unreadable-field", field: "qty" },
    });
    expect(await request({ "due[gte]": "2026-01-01" })).toMatchObject({
      status: 400,
      details: { reason: "unreadable-field", field: "due" },
    });
  });

  it("refuses the filter whatever its operator, so a count or a hit never shows the withheld field", async () => {
    expect(await request({ "qty[in]": "1,5" })).toMatchObject({ status: 400, details: { reason: "unreadable-field" } });
    expect(await request({ "qty[lte]": "1" })).toMatchObject({ status: 400, details: { reason: "unreadable-field" } });
  });

  it("answers a filter on fields the grant names whole, and on the system fields", async () => {
    expect(await request({ status: "published", "createdAt[gte]": "0" })).toMatchObject({ status: 200 });
    expect(slugs(await request({ "slug[in]": "a,b" }))).toEqual(["a", "b"]);
  });

  it("lets a role whose grant names the field filter it, and a role without a field grant filter anything", async () => {
    expect(await request({ qty: "5" }, "reviewer")).toMatchObject({ status: 200 });
    expect(await request({ "due[gte]": "2026-01-01" }, "reviewer")).toMatchObject({
      status: 400,
      details: { reason: "unreadable-field", field: "due" },
    });
    expect(await request({ "due[gte]": "2026-01-01" }, "editor")).toMatchObject({ status: 200 });
  });

  it("does not refuse a parameter the step did not apply as a filter", async () => {
    const instance = await boot();
    const authzInstance = await authz.setup(authzConfig, bareDeps);
    const res = await runPipeline(
      definePipeline({
        name: "g",
        steps: ["authz.require:notes.read", "content.list:notes?filter=slug", "authz.fields:notes?shape=list"],
      }),
      { query: { qty: "5" } },
      {
        modules: [
          { module, instance },
          { module: authz, instance: authzInstance },
        ],
      },
    );
    expect(res.status).toBe(200);
  });
});
