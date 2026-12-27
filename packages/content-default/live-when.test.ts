import { describe, expect, it } from "vitest";
import { z } from "zod";
import { checkBoot } from "@michaelthielemann/kestrel";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import module, { configSchema } from "./module.ts";

const MODEL = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true, localized: true },
        title: { type: "text", required: true, localized: true },
        status: { type: "enum", options: ["draft", "review", "published"], required: true, localized: true },
      },
    },
    notes: { kind: "multi", fields: { title: "text" } },
  },
};

const persistence = defineModule({
  name: "persistence/fake",
  provides: [PERSISTENCE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakePersistence();
  },
});

const authn = defineModule({
  name: "authn/stub",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ requireUser: async (ctx: Context) => ok(ctx) }),
  describe: () => ({ requireUser: { summary: "require a user", reads: [], writes: [] } }),
});

interface Wiring {
  config?: Record<string, unknown>;
  http?: Record<string, string[]>;
  other?: Record<string, string[]>;
  triggers?: { cron: string; pipeline: string }[];
}

function check(wiring: Wiring) {
  const http = wiring.http ?? {};
  const other = wiring.other ?? {};
  return checkBoot(
    {
      config: {
        modules: [
          { use: "./persistence-fake.ts" },
          { use: "@michaelthielemann/kestrel-content-default", config: { ...MODEL, ...wiring.config } },
          { use: "./authn.ts" },
        ],
        triggers: [
          ...Object.keys(http).map((name) => ({ http: `GET /${name}/:id`, pipeline: name })),
          ...(wiring.triggers ?? []),
        ],
        http: null,
      },
      modules: {
        "./persistence-fake.ts": persistence,
        "@michaelthielemann/kestrel-content-default": module,
        "./authn.ts": authn,
      },
      pipelines: Object.entries({ ...http, ...other }).map(([name, steps]) => definePipeline({ name, steps })),
      logger: silentLogger,
    },
    { setup: "all" },
  );
}

const LIVE = { liveWhen: { pages: { status: "published" } } };

describe("content/default liveWhen config", () => {
  it("defaults to no liveWhen and no unfilteredPipelines", () => {
    expect(configSchema.parse(MODEL)).toMatchObject({ liveWhen: {}, unfilteredPipelines: {} });
  });

  it("refuses an unknown type, an unknown field and a condition no step argument can state, naming the path", () => {
    const parsed = configSchema.safeParse({
      ...MODEL,
      liveWhen: { pagse: { status: "published" }, pages: { staus: "published", status: { gt: 1 } } },
      unfilteredPipelines: { notse: ["listNotes"] },
    });
    expect(parsed.success).toBe(false);
    const issues = parsed.success ? [] : parsed.error.issues.map((issue) => [issue.path.join("."), issue.message]);
    expect(issues).toEqual([
      ["liveWhen.pagse", 'the content model has no type "pagse"'],
      ["liveWhen.pages.staus", '"pages" has no field "staus"'],
      [
        "liveWhen.pages.status",
        '{"gt":1} is no condition a step argument can state: use a scalar, { eq }, { ne } or { in }',
      ],
      ["unfilteredPipelines.notse", 'the content model has no type "notse"'],
    ]);
  });

  it("accepts a scalar and the eq, ne and in conditions", () => {
    const conditions = ["published", { eq: "published" }, { ne: "draft" }, { in: ["review", "published"] }];
    for (const status of conditions)
      expect(configSchema.safeParse({ ...MODEL, liveWhen: { pages: { status } } }).success).toBe(true);
  });
});

describe("content/default liveWhen boot check", () => {
  it("fails the boot for an anonymous HTTP read of a liveWhen type without the condition, naming every offending step", async () => {
    const result = await check({
      config: LIVE,
      http: { listPages: ["content.list:pages"], readPage: ["content.get:pages?status=draft"] },
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: "attach-failed", module: "content/default" });
    expect(result.errors[0]?.reason).toContain(
      'pipeline "listPages": content.list:pages must carry status=published, the liveWhen of "pages"',
    );
    expect(result.errors[0]?.reason).toContain(
      'pipeline "readPage": content.get:pages?status=draft must carry status=published',
    );
  });

  it("accepts a read whose argument states the condition, also through eq, ne and in", async () => {
    const cases: [unknown, string][] = [
      ["published", "published"],
      [{ eq: "published" }, "published"],
      [{ ne: "draft" }, "review"],
      [{ in: ["review", "published"] }, "review"],
    ];
    for (const [status, value] of cases) {
      const result = await check({
        config: { liveWhen: { pages: { status } } },
        http: { listPages: [`content.list:pages?status=${value}`], readPage: [`content.get:pages?status=${value}`] },
      });
      expect(result.errors).toEqual([]);
    }
    const refused = await check({
      config: { liveWhen: { pages: { status: { ne: "draft" } } } },
      http: { listPages: ["content.list:pages?status=draft"] },
    });
    expect(refused.errors[0]?.reason).toContain('must carry status matching {"ne":"draft"}');
  });

  it("leaves types without liveWhen, pipelines without an HTTP trigger and reads after authn.requireUser unchecked", async () => {
    const result = await check({
      config: LIVE,
      http: { listNotes: ["content.list:notes"], previewPage: ["authn.requireUser", "content.get:pages"] },
      other: { nightly: ["content.list:pages"] },
      triggers: [{ cron: "0 3 * * *", pipeline: "nightly" }],
    });
    expect(result.errors).toEqual([]);
  });

  it("checks a read before authn.requireUser", async () => {
    const result = await check({ config: LIVE, http: { mixed: ["content.list:pages", "authn.requireUser"] } });
    expect(result.errors[0]?.reason).toContain('pipeline "mixed": content.list:pages must carry status=published');
  });

  it("checks nothing without liveWhen", async () => {
    expect((await check({ http: { listPages: ["content.list:pages"] } })).errors).toEqual([]);
  });

  it("skips a pipeline unfilteredPipelines names for the type, and only for that type", async () => {
    const config = {
      liveWhen: { pages: { status: "published" }, notes: { title: "x" } },
      unfilteredPipelines: { pages: ["sitemap"] },
    };
    expect((await check({ config, http: { sitemap: ["content.list:pages"] } })).errors).toEqual([]);
    const other = await check({ config, http: { sitemap: ["content.list:pages", "content.list:notes"] } });
    expect(other.errors[0]?.reason).toContain('pipeline "sitemap": content.list:notes must carry title=x');
    expect(other.errors[0]?.reason).not.toContain("content.list:pages ");
  });

  it("warns about a type in unfilteredPipelines without a liveWhen entry", async () => {
    const result = await check({
      config: { ...LIVE, unfilteredPipelines: { notes: ["listNotes"] } },
      http: { listNotes: ["content.list:notes"] },
    });
    expect(result.errors).toEqual([]);
    const warnings = result.warnings
      .filter((warning) => warning.code === "module-warning")
      .map(({ message, hint }) => [message, hint]);
    expect(warnings).toEqual([
      [
        'unfilteredPipelines.notes has no effect: liveWhen has no entry for "notes", so no read of it is checked',
        'add the conditions of "notes" to liveWhen, or remove the entry',
      ],
    ]);
  });

  it("warns about a name in unfilteredPipelines that is no pipeline or that no HTTP trigger reaches", async () => {
    const result = await check({
      config: { ...LIVE, unfilteredPipelines: { pages: ["missing", "nightly"] } },
      other: { nightly: ["content.list:pages"] },
      triggers: [{ cron: "0 3 * * *", pipeline: "nightly" }],
    });
    expect(result.errors).toEqual([]);
    const warnings = result.warnings
      .filter((warning) => warning.code === "module-warning")
      .map(({ message, hint }) => [message, hint]);
    expect(warnings).toEqual([
      [
        'unfilteredPipelines.pages names "missing", which is not a pipeline, so the entry has no effect',
        "correct the name, or remove the entry",
      ],
      [
        'unfilteredPipelines.pages names "nightly", which no HTTP trigger reaches, so the entry has no effect',
        "remove the entry",
      ],
    ]);
  });
});
