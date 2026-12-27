import { describe, it, expect } from "vitest";
import type { Manifest, PipelineManifest } from "@michaelthielemann/kestrel";
import { authzContractTests } from "@michaelthielemann/kestrel-contracts/authz.contract.test";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createContext } from "@michaelthielemann/kestrel/context";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import {
  anonymousCan,
  anonymousPipelines,
  anonymousWrite,
  answersOf,
  assertAnonymousAccess,
  createAuthzRoles,
  fieldGrantProblems,
  fieldSet,
  matches,
  missingPermissionWarnings,
  publicWriteProblems,
  publicWriteRateLimitProblems,
  rateLimitedUpFront,
  requiredPermissions,
  unknownPipelineWarnings,
  type Config,
  type GateWarning,
} from "./impl.ts";
import module from "./module.ts";

const config = {
  roles: { admin: ["*"], editor: ["pages.*", "media.read"] },
  roleClaim: "roles",
  anonymous: ["pages.read"],
};

authzContractTests(async () => ({
  authz: createAuthzRoles(config),
  allowed: { id: "e", claims: { roles: ["editor"] } },
  denied: { id: "v", claims: { roles: ["visitor"] } },
  permission: "pages.write",
}));

describe("authz/roles", () => {
  it("matches exact, wildcard and prefix permissions", () => {
    expect(matches("*", "anything.at.all")).toBe(true);
    expect(matches("pages.write", "pages.write")).toBe(true);
    expect(matches("pages.*", "pages.write")).toBe(true);
    expect(matches("pages.*", "pagesx.write")).toBe(false);
    expect(matches("pages.write", "pages.read")).toBe(false);
  });

  it("anonymous permissions come from config", () => {
    expect(anonymousCan(config, "pages.read")).toBe(true);
    expect(anonymousCan(config, "pages.write")).toBe(false);
    expect(anonymousCan({ ...config, anonymous: [] }, "pages.read")).toBe(false);
  });

  it("accepts a single role as string and ignores unknown roles", async () => {
    const authz = createAuthzRoles(config);
    expect(expectOk(await authz.can({ id: "a", claims: { roles: "admin" } }, "media.delete"))).toBe(true);
    expect(expectOk(await authz.can({ id: "b", claims: { roles: ["ghost"] } }, "pages.write"))).toBe(false);
    expect(expectOk(await authz.can({ id: "c", claims: {} }, "pages.write"))).toBe(false);
  });

  it("grants every signed-in caller what anonymous callers may do, whatever their roles", async () => {
    const authz = createAuthzRoles(config);
    expect(expectOk(await authz.can({ id: "b", claims: { roles: ["ghost"] } }, "pages.read"))).toBe(true);
    expect(expectOk(await authz.can({ id: "c", claims: {} }, "pages.read"))).toBe(true);
    expect(expectOk(await authz.can({ id: "c", claims: {} }, "pages.write"))).toBe(false);
    expect(
      expectOk(await createAuthzRoles({ ...config, anonymous: [] }).can({ id: "c", claims: {} }, "pages.read")),
    ).toBe(false);
  });

  it("two boots keep their own anonymous config; the first instance is unaffected by a later boot", async () => {
    const deps: Deps = {
      get: () => {
        throw new Error("not needed");
      },
      find: () => undefined,
      logger: { step() {}, info() {}, error() {} },
      root: process.cwd(),
      eventTriggers: [],
    };
    const first = await module.setup(module.configSchema.parse({ roles: {}, anonymous: ["pages.read"] }), deps);
    await module.setup(module.configSchema.parse({ roles: {}, anonymous: [] }), deps);
    const require = (
      module.steps!(first).require as (
        permission: string,
      ) => (ctx: ReturnType<typeof createContext>) => Promise<unknown>
    )("pages.read");
    await expect(require(createContext({ trigger: { kind: "http", name: "t" } }))).resolves.toBeDefined();
  });
});

function step(spec: string, atomic?: number): PipelineManifest["steps"][number] {
  const name = spec.split(":")[0] ?? spec;
  return {
    spec,
    name,
    module: "authz",
    description: { summary: "", reads: [], writes: [] },
    ...(atomic === undefined ? {} : { atomic }),
  };
}

function manifestOf(specs: string[]): Manifest {
  return {
    core: { version: "0.0.0" },
    contracts: [],
    modules: [],
    steps: [],
    pipelines: [{ name: "p", steps: specs.map((spec) => step(spec)) }],
    triggers: { http: [], events: [], crons: [] },
    warnings: [],
  };
}

function pipelineWith(
  name: string,
  steps: Array<{ spec: string; description?: Partial<PipelineManifest["steps"][number]["description"]> }>,
): PipelineManifest {
  return {
    name,
    steps: steps.map(({ spec, description }) => ({
      ...step(spec),
      description: { summary: "", reads: [], writes: [], ...description },
    })),
  };
}

function manifestWith(pipelines: PipelineManifest[]): Manifest {
  return {
    core: { version: "0.0.0" },
    contracts: [],
    modules: [],
    steps: [],
    pipelines,
    triggers: { http: [], events: [], crons: [] },
    warnings: [],
  };
}

describe("assertAnonymousAccess", () => {
  const anonymous = { roles: {}, roleClaim: "roles", anonymous: ["media.read"] };

  it("throws when anonymous callers lack a required permission", () => {
    const manifest = manifestWith([
      pipelineWith("serveMediaFile", [
        { spec: "authz.require:pages.read", description: {} },
        { spec: "media.serve", description: { anonymous: "required" } },
      ]),
    ]);
    expect(() => assertAnonymousAccess(anonymous, manifest)).toThrow(
      /pipeline "serveMediaFile" runs media.serve.*anonymous callers lack "pages.read"/,
    );
  });

  it("throws when anonymous is empty", () => {
    const manifest = manifestWith([
      pipelineWith("serveMediaFile", [
        { spec: "authz.require:media.read", description: {} },
        { spec: "media.serve", description: { anonymous: "required" } },
      ]),
    ]);
    expect(() => assertAnonymousAccess({ ...anonymous, anonymous: [] }, manifest)).toThrow(
      /anonymous callers lack "media.read"/,
    );
  });

  it("throws when an authn step other than authz.require requires a signed-in caller", () => {
    const manifest = manifestWith([
      pipelineWith("serveMediaFile", [
        { spec: "authn.requireUser", description: { security: "required" } },
        { spec: "media.serve", description: { anonymous: "required" } },
      ]),
    ]);
    expect(() => assertAnonymousAccess(anonymous, manifest)).toThrow(
      /pipeline "serveMediaFile" runs media.serve.*authn.requireUser requires a signed-in caller/,
    );
  });

  it("passes with an exact, wildcard-scoped or full-wildcard grant", () => {
    for (const grant of ["media.read", "media.*", "*"]) {
      const manifest = manifestWith([
        pipelineWith("serveMediaFile", [
          { spec: "authz.require:media.read", description: {} },
          { spec: "media.serve", description: { anonymous: "required" } },
        ]),
      ]);
      expect(() => assertAnonymousAccess({ ...anonymous, anonymous: [grant] }, manifest)).not.toThrow();
    }
  });

  it("throws for a pipeline without authz.require, whatever anonymous grants, since there is no permission to check", () => {
    const openManifest = manifestWith([
      pipelineWith("serveMediaFile", [{ spec: "media.serve", description: { anonymous: "required" } }]),
    ]);
    for (const grants of [[], ["media.read"], ["*"]]) {
      expect(() => assertAnonymousAccess({ ...anonymous, anonymous: grants }, openManifest)).toThrow(
        'authz/roles: pipeline "serveMediaFile" runs media.serve, whose output is also published without an access check, but has no authz.require step – gate it with authz.require:<permission> so that boot can check anonymous callers hold that permission',
      );
    }
  });

  it('leaves a pipeline without an anonymous: "required" step unaffected, even if it fully requires sign-in', () => {
    const manifest = manifestWith([
      pipelineWith("adminOnly", [
        { spec: "authn.requireUser", description: { security: "required" } },
        { spec: "media.serve", description: {} },
      ]),
    ]);
    expect(() => assertAnonymousAccess({ ...anonymous, anonymous: [] }, manifest)).not.toThrow();
  });
});

describe("requiredPermissions", () => {
  it("collects each authz.require permission of a pipeline once, in step order, including steps in an atomic group", () => {
    const pipeline: PipelineManifest = {
      name: "p",
      steps: [
        step("authz.require:a.b"),
        step("authn.requireUser"),
        step("authz.require:a.b"),
        step("authz.require:c.d", 1),
      ],
    };
    expect(requiredPermissions(pipeline)).toEqual(["a.b", "c.d"]);
  });
});

describe("authz/roles: listRoles", () => {
  it("listRoles answers the configured role names in config order", () => {
    const authz = createAuthzRoles({
      roles: { chef: ["pages.*"], autor: ["media.read"] },
      roleClaim: "roles",
      anonymous: [],
    });
    expect(authz.listRoles()).toEqual(["chef", "autor"]);
  });
});

const DANGEROUS_ROLE_NAMES = ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"];

describe("authz/roles: a role name shaped like an Object.prototype key never yields an inherited value", () => {
  const dangerousConfig = { roles: { editor: ["pages.*"] }, roleClaim: "roles", anonymous: [] };

  it.each(DANGEROUS_ROLE_NAMES)("authz.can answers false, never throws, for role %s", async (role) => {
    const authz = createAuthzRoles(dangerousConfig);
    await expect(authz.can({ id: "x", claims: { roles: [role] } }, "pages.write")).resolves.toEqual({
      ok: true,
      value: false,
    });
  });

  it.each(DANGEROUS_ROLE_NAMES)("answers denied, never throws, for a role named %s", (role) => {
    const authz = createAuthzRoles(dangerousConfig);
    const detach = authz.attach({
      describe: () => manifestOf(["authz.require:pages.read", "authz.require:pages.write"]),
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    });
    expect(authz.describePipelineAccess({ id: "x", claims: { roles: [role] } })).toEqual({ p: "denied" });
    detach();
  });

  it.each(DANGEROUS_ROLE_NAMES)(
    "module.ts's require step answers 403 FORBIDDEN, never 500, for role %s",
    async (role) => {
      const authz = createAuthzRoles(dangerousConfig);
      const require = module.steps!(authz).require("pages.write");
      const error = expectErr(await require(withIdentity({ id: "x", claims: { roles: [role] } })), "FORBIDDEN");
      expect(error.status).toBe(403);
    },
  );
});

const ctx = () => createContext({ trigger: { kind: "http", name: "t" } });
const withIdentity = (identity: { id: string; claims: Record<string, unknown> }) => ({ ...ctx(), identity });

describe("authz/roles steps", () => {
  const authz = createAuthzRoles(config);
  const require = (permission: string) => module.steps!(authz).require(permission);

  it("answers UNAUTHENTICATED without identity when canAnonymous is off", async () => {
    const error = expectErr(await require("pages.write")(ctx()), "UNAUTHENTICATED");
    expect(error.status).toBe(401);
  });

  it("passes without identity when canAnonymous grants the permission", async () => {
    expectOk(await require("pages.read")(ctx()));
  });

  it("answers FORBIDDEN when the identity lacks the permission", async () => {
    const error = expectErr(
      await require("pages.write")(withIdentity({ id: "v", claims: { roles: ["visitor"] } })),
      "FORBIDDEN",
    );
    expect(error.status).toBe(403);
  });

  it("passes when the identity has the permission", async () => {
    expectOk(await require("pages.write")(withIdentity({ id: "e", claims: { roles: ["editor"] } })));
  });

  it("names the entry and the field of an answer that nests too deep to be cut", async () => {
    const seo: unknown = JSON.parse(`${"[".repeat(100_000)}${"]".repeat(100_000)}`);
    const cut = module.steps!(createAuthzRoles({ ...config, anonymousFields: { pages: ["id", "seo"] } })).fields;
    const failed = expectErr(
      await cut("pages?shape=list")({
        ...ctx(),
        result: {
          items: [
            { id: "p1", seo: {} },
            { id: "p2", seo },
          ],
          total: 2,
        },
      }),
      "INTERNAL",
    );
    expect(failed).toMatchObject({
      message: expect.stringContaining(
        'authz/roles: pages/p2 cannot be read because of its field "seo": more than 512 lists and objects stand inside each other in it; save the entry',
      ) as unknown,
      details: { reason: "value-too-deep", type: "pages", id: "p2", field: "seo", limit: 512 },
    });
  });
});

describe("fieldSet", () => {
  const grants: Config = {
    roles: { admin: ["*"], editor: ["pages.*"], reviewer: ["media.read"], translator: ["pages.read"] },
    roleClaim: "roles",
    anonymous: ["media.read"],
    anonymousFields: { media: ["id", "path"] },
    fields: { reviewer: { media: ["folder"] }, translator: { media: ["alt"], pages: ["title"] } },
  };
  const as = (...roles: string[]) => ({ id: "u", claims: { roles } });

  it("gives an anonymous caller the anonymous grant, and nothing for a resource without one", () => {
    expect(fieldSet(grants, undefined, "media")).toEqual(["id", "path"]);
    expect(fieldSet(grants, undefined, "pages")).toBeUndefined();
  });

  it("gives everything to a caller one of whose roles has no field grant for the resource", () => {
    expect(fieldSet(grants, as("editor"), "media")).toBe("all");
    expect(fieldSet(grants, as("reviewer", "admin"), "media")).toBe("all");
    expect(fieldSet(grants, as("reviewer"), "pages")).toBe("all");
  });

  it("gives the union of every role's grant and the anonymous one when every role has a grant", () => {
    expect(fieldSet(grants, as("reviewer"), "media")).toEqual(["folder", "id", "path"]);
    expect(fieldSet(grants, as("reviewer", "translator"), "media")).toEqual(["folder", "alt", "id", "path"]);
    expect(fieldSet(grants, as("translator"), "pages")).toEqual(["title"]);
  });

  it("ignores role names the config does not define", () => {
    expect(fieldSet(grants, as("reviewer", "ghost", "constructor", "__proto__"), "media")).toEqual([
      "folder",
      "id",
      "path",
    ]);
  });

  it("treats an identity without a configured role like an anonymous caller: the anonymous grant, never everything", () => {
    expect(fieldSet(grants, as(), "media")).toEqual(["id", "path"]);
    expect(fieldSet(grants, as("ghost"), "media")).toEqual(["id", "path"]);
    expect(fieldSet(grants, as("ghost"), "pages")).toBeUndefined();
    expect(fieldSet(grants, { id: "u", claims: {} }, "pages")).toBeUndefined();
  });

  it("names every restricted answer per audience label for the step's declaration", () => {
    expect(answersOf(grants, "media")).toEqual({
      anonymous: ["id", "path"],
      "role:reviewer": ["folder", "id", "path"],
      "role:translator": ["alt", "id", "path"],
    });
    expect(answersOf(grants, "pages")).toEqual({ "role:translator": ["title"] });
    expect(answersOf(grants, "settings")).toEqual({});
  });
});

function described(
  spec: string,
  description: Partial<PipelineManifest["steps"][number]["description"]> = {},
): PipelineManifest["steps"][number] {
  const colon = spec.indexOf(":");
  const name = colon === -1 ? spec : spec.slice(0, colon);
  return {
    spec,
    name,
    module: name.split(".")[0] ?? "",
    description: { summary: "", reads: [], writes: [], effect: "read", ...description },
  };
}

const MEDIA_ITEM = {
  type: "object",
  properties: {
    id: { type: "string" },
    folder: { type: "string" },
    variants: {
      type: "array",
      items: {
        type: "object",
        properties: { path: { type: "string" }, bytes: { type: "number" } },
        required: ["path", "bytes"],
      },
    },
  },
  required: ["id", "folder", "variants"],
  additionalProperties: false,
};
const MEDIA_LIST = {
  type: "object",
  properties: { items: { type: "array", items: MEDIA_ITEM }, total: { type: "number" } },
  required: ["items", "total"],
};
const REDIRECT_HIT = {
  type: "object",
  properties: {
    redirect: { type: "object", properties: { to: { type: "string" } }, required: ["to"], additionalProperties: false },
  },
  required: ["redirect"],
  additionalProperties: false,
};
const identify = described("authn.identifyUser", { writes: ["token?", "identity?"], security: "optional" });
const gate = (permission: string) => described(`authz.require:${permission}`, { security: "required" });
const fields = (arg: string) =>
  described(`authz.fields:${arg}`, { reads: ["identity?", "result?"], writes: ["result?"] });
const getMedia = described("media.get", { writes: ["result"], output: MEDIA_ITEM });
const listMedia = described("media.list", { writes: ["result"], output: MEDIA_LIST });
const serve = described("media.serve", { writes: ["result"], binary: true });
const lookup = described("redirects.lookup", { writes: ["result?"], terminalOutput: REDIRECT_HIT });

function fieldManifest(
  pipelines: Array<[string, Array<PipelineManifest["steps"][number]>]>,
  http = pipelines.map(([name]) => name),
): Manifest {
  return {
    core: { version: "0.0.0" },
    contracts: [],
    modules: [],
    steps: [],
    pipelines: pipelines.map(([name, steps]) => ({ name, steps })),
    triggers: {
      http: http.map((pipeline) => ({ method: "GET", path: `/${pipeline}`, pipeline })),
      events: [],
      crons: [],
    },
    warnings: [],
  };
}

describe("anonymousPipelines", () => {
  const config: Config = { roles: {}, roleClaim: "roles", anonymous: ["media.read"] };

  it("lists the HTTP pipelines an anonymous caller reaches and whose answer goes to that caller", () => {
    const manifest = fieldManifest(
      [
        ["getMedia", [identify, gate("media.read"), getMedia]],
        ["open", [getMedia]],
        ["signedIn", [described("authn.requireUser", { writes: ["identity"], security: "required" }), getMedia]],
        ["ungranted", [identify, gate("media.write"), getMedia]],
        [
          "login",
          [
            described("authn.login", { writes: ["token", "identity", "result"] }),
            described("events.relay", { writes: ["result._events"] }),
          ],
        ],
        ["noAnswer", [identify, gate("media.read")]],
        ["cron", [getMedia]],
      ],
      ["getMedia", "open", "signedIn", "ungranted", "login", "noAnswer"],
    );
    expect(anonymousPipelines(config, manifest).map((p) => p.name)).toEqual(["getMedia", "open"]);
  });
});

describe("fieldGrantProblems", () => {
  const config: Config = {
    roles: { editor: ["*"] },
    roleClaim: "roles",
    anonymous: ["media.read", "pages.read"],
    anonymousFields: {
      media: ["id", "variants[].path"],
      mediaFile: ["headers.cache-control"],
      pages: ["redirect", "id"],
    },
    fields: {},
  };
  const passing = (): Array<[string, Array<PipelineManifest["steps"][number]>]> => [
    ["getMedia", [identify, gate("media.read"), getMedia, fields("media?shape=item")]],
    ["listMedia", [identify, gate("media.read"), listMedia, fields("media?shape=list")]],
    ["serveMediaFile", [identify, gate("media.read"), serve, fields("mediaFile?shape=file")]],
    [
      "resolvePage",
      [
        identify,
        gate("pages.read"),
        lookup,
        described("site.resolve", {
          writes: ["result"],
          output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        }),
        fields("pages?shape=item"),
      ],
    ],
  ];

  it("passes a set of pipelines that end with the step, grants that name declared fields and a covered early answer", () => {
    expect(fieldGrantProblems(config, fieldManifest(passing()))).toEqual([]);
  });

  it("refuses an anonymously answered pipeline that does not end with the step, naming the shape to cut", () => {
    const pipelines = passing();
    pipelines[1] = ["listMedia", [identify, gate("media.read"), listMedia]];
    expect(fieldGrantProblems(config, fieldManifest(pipelines))).toEqual([
      'authz/roles: pipeline "listMedia" answers anonymous callers but does not end with authz.fields:<resource>?shape=list – end it with the step, so that its answer carries only the fields anonymous callers may see; authz.fields is no access gate: a pipeline that changes data needs authn.requireUser and authz.requireRole before that step, or an entry in publicWrites and a rate limit when it is meant to be reachable without signing in',
    ]);
  });

  it("does not check a pipeline behind authn.requireUser or an ungranted permission, nor the login pipeline", () => {
    const manifest = fieldManifest([
      ...passing(),
      ["adminMedia", [described("authn.requireUser", { writes: ["identity"], security: "required" }), getMedia]],
      ["writeMedia", [identify, gate("media.write"), getMedia]],
      ["login", [described("authn.login", { writes: ["token", "identity", "result"] })]],
    ]);
    expect(fieldGrantProblems(config, manifest)).toEqual([]);
  });

  it("refuses a step after authz.fields", () => {
    const pipelines = passing();
    pipelines[0] = [
      "getMedia",
      [
        identify,
        gate("media.read"),
        getMedia,
        fields("media?shape=item"),
        described("images.attach", { writes: ["result.variants?"] }),
      ],
    ];
    expect(fieldGrantProblems(config, fieldManifest(pipelines))).toContain(
      'authz/roles: pipeline "getMedia" runs images.attach after authz.fields:media?shape=item – authz.fields must be the last step',
    );
  });

  it("lets a step that writes nothing read the cut answer after authz.fields", () => {
    const pipelines = passing();
    pipelines[0] = [
      "getMedia",
      [
        identify,
        gate("media.read"),
        getMedia,
        fields("media?shape=item"),
        described("archive.append", { reads: ["result"], writes: [] }),
      ],
    ];
    expect(fieldGrantProblems(config, fieldManifest(pipelines))).toEqual([]);
  });

  it("refuses a shape parameter the declared output does not fit, naming the shape it has", () => {
    const pipelines = passing();
    pipelines[0] = ["getMedia", [identify, gate("media.read"), getMedia, fields("media?shape=list")]];
    expect(fieldGrantProblems(config, fieldManifest(pipelines))).toEqual([
      'authz/roles: pipeline "getMedia" ends with authz.fields:media?shape=list, but its declared output is not a list ({ items, total }) – write authz.fields:media?shape=item',
    ]);
    pipelines[0] = ["getMedia", [identify, gate("media.read"), getMedia, fields("media?shape=file")]];
    expect(fieldGrantProblems(config, fieldManifest(pipelines))).toEqual([
      'authz/roles: pipeline "getMedia" ends with authz.fields:media?shape=file, but its declared output is not a file – write authz.fields:media?shape=item',
    ]);
  });

  describe("a list cut as one item", () => {
    const LINK = {
      type: "object",
      properties: { label: { type: "string" }, path: { type: "string" } },
      required: ["label", "path"],
    };
    const MENU = {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        secret: { type: "string" },
        items: { type: "array", items: LINK },
      },
      required: ["id", "title", "secret", "items"],
    };
    const getMenu = described("menus.get", { writes: ["result"], output: MENU });
    const listMenus = described("menus.list", {
      writes: ["result"],
      output: {
        type: "object",
        properties: { items: { type: "array", items: MENU }, total: { type: "number" } },
        required: ["items", "total"],
      },
    });
    const menus: Config = {
      roles: { editor: ["*"], reviewer: ["menus.read"] },
      roleClaim: "roles",
      anonymous: ["menus.read"],
      anonymousFields: { menu: ["id", "title", "items"] },
      fields: {},
    };

    const pagedMenus = described("menus.page", {
      writes: ["result"],
      output: {
        type: "object",
        properties: { items: { type: "array", items: MENU }, total: { type: "number" }, cursor: { type: "string" } },
        required: ["items", "total"],
      },
    });

    it("refuses ?shape=item on a { items, total } answer with no member of its own, whatever the grant", () => {
      for (const menu of [["id", "title", "items"], ["items"], ["items", "total"]]) {
        const manifest = fieldManifest([
          ["getMenu", [identify, gate("menus.read"), getMenu, fields("menu?shape=item")]],
          ["listMenus", [identify, gate("menus.read"), listMenus, fields("menu?shape=item")]],
        ]);
        expect(
          fieldGrantProblems({ ...menus, anonymousFields: { menu } }, manifest).filter((p) =>
            p.includes('"listMenus"'),
          ),
        ).toEqual([
          'authz/roles: pipeline "listMenus" ends with authz.fields:menu?shape=item, but its declared output is a list ({ items, total }) with no member of its own – write authz.fields:menu?shape=list',
        ]);
      }
    });

    it("refuses ?shape=item on an answer that reads as a list when a granted path exists only on its elements", () => {
      const manifest = fieldManifest([
        ["getMenu", [identify, gate("menus.read"), getMenu, fields("menu?shape=item")]],
        ["pageMenus", [identify, gate("menus.read"), pagedMenus, fields("menu?shape=item")]],
      ]);
      expect(fieldGrantProblems(menus, manifest)).toEqual([
        'authz/roles: pipeline "pageMenus" ends with authz.fields:menu?shape=item, but its declared output reads as a list ({ items, total }) and anonymousFields.menu names "id", which only its items declare – write authz.fields:menu?shape=list',
      ]);
      expect(
        fieldGrantProblems(
          { ...menus, anonymousFields: { menu: ["items"] }, fields: { reviewer: { menu: ["title"] } } },
          manifest,
        ),
      ).toEqual([
        'authz/roles: pipeline "pageMenus" ends with authz.fields:menu?shape=item, but its declared output reads as a list ({ items, total }) and fields.reviewer.menu names "title", which only its items declare – write authz.fields:menu?shape=list',
      ]);
    });

    it("accepts ?shape=item on one menu whose items member is a list, and ?shape=list on the lists", () => {
      const manifest = fieldManifest([
        ["getMenu", [identify, gate("menus.read"), getMenu, fields("menu?shape=item")]],
        ["listMenus", [identify, gate("menus.read"), listMenus, fields("menu?shape=list")]],
        ["pageMenus", [identify, gate("menus.read"), pagedMenus, fields("menu?shape=list")]],
      ]);
      expect(fieldGrantProblems(menus, manifest)).toEqual([]);
    });
  });

  it("accepts ?shape=item for an item whose output has an items member, and finds its paths", () => {
    const itemWithItems = described("media.get", {
      writes: ["result"],
      output: {
        type: "object",
        properties: {
          id: { type: "string" },
          items: {
            type: "array",
            items: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
          },
        },
        required: ["id", "items"],
      },
    });
    const manifest = fieldManifest([
      ["getBundle", [identify, gate("media.read"), itemWithItems, fields("bundle?shape=item")]],
    ]);
    expect(fieldGrantProblems({ ...config, anonymousFields: { bundle: ["id", "items[].label"] } }, manifest)).toEqual(
      [],
    );
  });

  it("refuses an anonymously answered resource without an anonymous grant", () => {
    const { mediaFile: _mediaFile, ...rest } = config.anonymousFields!;
    void _mediaFile;
    expect(fieldGrantProblems({ ...config, anonymousFields: rest }, fieldManifest(passing()))).toEqual([
      'authz/roles: pipeline "serveMediaFile" answers anonymous callers and ends with authz.fields:mediaFile, but anonymousFields grants nothing for "mediaFile"',
    ]);
  });

  it("refuses a grant naming a field no pipeline of its resource declares, with the way to write it where there is one", () => {
    const problems = fieldGrantProblems(
      {
        ...config,
        anonymousFields: { ...config.anonymousFields, media: ["id", "folderr", "variants.path"] },
        fields: { editor: { media: ["headers.x"] } },
      },
      fieldManifest(passing()),
    );
    expect(problems).toEqual([
      'authz/roles: anonymousFields.media names "folderr", which no pipeline ending with authz.fields:media declares',
      'authz/roles: anonymousFields.media names "variants.path", which no pipeline ending with authz.fields:media declares – "variants" is a list, write "variants[].path"',
      'authz/roles: fields.editor.media names "headers.x", which no pipeline ending with authz.fields:media declares',
    ]);
  });

  it("accepts only headers.<name> for a file answer", () => {
    const problems = fieldGrantProblems(
      {
        ...config,
        anonymousFields: { ...config.anonymousFields, mediaFile: ["headers", "id", "headers.cache-control"] },
      },
      fieldManifest(passing()),
    );
    expect(problems).toEqual([
      'authz/roles: anonymousFields.mediaFile names "headers", which no pipeline ending with authz.fields:mediaFile declares – name each header as "headers.<name>"',
      'authz/roles: anonymousFields.mediaFile names "id", which no pipeline ending with authz.fields:mediaFile declares – name each header as "headers.<name>"',
    ]);
  });

  it("refuses a grant for a resource no pipeline cuts", () => {
    expect(
      fieldGrantProblems(
        {
          ...config,
          anonymousFields: { ...config.anonymousFields, settings: ["id"] },
          fields: { editor: { users: ["id"] } },
        },
        fieldManifest(passing()),
      ),
    ).toEqual([
      'authz/roles: anonymousFields grants fields of "settings", but no pipeline ends with authz.fields:settings',
      'authz/roles: fields.editor grants fields of "users", but no pipeline ends with authz.fields:users',
    ]);
  });

  it("refuses an early answer before the step that carries an ungranted member or is open", () => {
    const ungranted = fieldGrantProblems(
      { ...config, anonymousFields: { ...config.anonymousFields, pages: ["id"] } },
      fieldManifest(passing()),
    );
    expect(ungranted).toEqual([
      'authz/roles: pipeline "resolvePage" can end at redirects.lookup before authz.fields:pages, and that answer carries "redirect", which anonymousFields.pages does not grant',
    ]);
    const pipelines = passing();
    const openLookup = described("redirects.lookup", {
      writes: ["result?"],
      terminalOutput: { type: "object", properties: { redirect: { type: "string" } }, required: ["redirect"] },
    });
    pipelines[3] = [
      "resolvePage",
      [
        identify,
        gate("pages.read"),
        openLookup,
        described("site.resolve", {
          writes: ["result"],
          output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        }),
        fields("pages?shape=item"),
      ],
    ];
    expect(fieldGrantProblems(config, fieldManifest(pipelines))).toEqual([
      'authz/roles: pipeline "resolvePage" can end at redirects.lookup before authz.fields:pages, and that answer is an open object at the root, which no grant can bound',
    ]);
  });

  it("refuses an early answer before the step that a role's field grant does not cover, also where no anonymous caller reaches", () => {
    const signedIn = described("authn.requireUser", { writes: ["identity"], security: "required" });
    const resolve = described("site.resolve", {
      writes: ["result"],
      output: {
        type: "object",
        properties: { id: { type: "string" }, title: { type: "string" } },
        required: ["id", "title"],
      },
    });
    const manifest = fieldManifest([
      ["resolvePage", [signedIn, gate("pages.read"), lookup, resolve, fields("pages?shape=item")]],
    ]);
    const roles = { roles: { editor: ["*"], reviewer: ["pages.read"] }, roleClaim: "roles", anonymous: [] };
    expect(
      fieldGrantProblems({ ...roles, anonymousFields: {}, fields: { reviewer: { pages: ["id", "title"] } } }, manifest),
    ).toEqual([
      'authz/roles: pipeline "resolvePage" can end at redirects.lookup before authz.fields:pages, and that answer carries "redirect", which fields.reviewer.pages does not grant',
    ]);
    expect(
      fieldGrantProblems(
        { ...roles, anonymousFields: { pages: ["id"] }, fields: { reviewer: { pages: ["title", "redirect"] } } },
        manifest,
      ),
    ).toEqual([
      'authz/roles: pipeline "resolvePage" can end at redirects.lookup before authz.fields:pages, and that answer carries "redirect", which anonymousFields.pages does not grant',
    ]);
    expect(
      fieldGrantProblems(
        { ...roles, anonymousFields: { pages: ["id", "redirect"] }, fields: { reviewer: { pages: ["title"] } } },
        manifest,
      ),
    ).toEqual([]);
  });

  it("is what attach throws, one problem per line", () => {
    const pipelines = passing();
    pipelines[0] = ["getMedia", [identify, gate("media.read"), getMedia]];
    pipelines[1] = ["listMedia", [identify, gate("media.read"), listMedia]];
    const authz = createAuthzRoles({
      ...config,
      anonymousFields: { mediaFile: ["headers.cache-control"], pages: ["redirect", "id"] },
    });
    expect(() =>
      authz.attach({
        describe: () => fieldManifest(pipelines),
        observe: () => () => {},
        health: () => ({ ok: true, restartRequired: false, modules: [] }),
      }),
    ).toThrow(
      'authz/roles: pipeline "getMedia" answers anonymous callers but does not end with authz.fields:<resource>?shape=item – end it with the step, so that its answer carries only the fields anonymous callers may see; authz.fields is no access gate: a pipeline that changes data needs authn.requireUser and authz.requireRole before that step, or an entry in publicWrites and a rate limit when it is meant to be reachable without signing in\nauthz/roles: pipeline "listMedia" answers anonymous callers but does not end with authz.fields:<resource>?shape=list – end it with the step, so that its answer carries only the fields anonymous callers may see; authz.fields is no access gate: a pipeline that changes data needs authn.requireUser and authz.requireRole before that step, or an entry in publicWrites and a rate limit when it is meant to be reachable without signing in',
    );
  });
});

describe("publicWriteProblems", () => {
  const config: Config = { roles: { editor: ["pages.*"] }, roleClaim: "roles", anonymous: ["pages.read"] };
  const signedIn = described("authn.requireUser", { writes: ["identity"], security: "required" });
  const requireRole = described("authz.requireRole", { reads: ["identity?"], writes: [], effect: "none" });
  const removeRevision = described("revisions.remove:pages", { writes: [], effect: "write" });
  const removePage = described("content.remove:pages", {
    writes: ["result"],
    effect: "write",
    output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  });
  const login = described("authn.login", {
    writes: ["identity", "result"],
    effect: "write",
    output: { type: "object", properties: { token: { type: "string" } }, required: ["token"] },
  });
  const search = described("content.list:pages", { writes: ["result"] });
  const unlabelled: PipelineManifest["steps"][number] = {
    spec: "archive.append",
    name: "archive.append",
    module: "archive",
    description: { summary: "", reads: [], writes: [] },
  };

  function writeManifest(
    pipelines: Array<[string, Array<PipelineManifest["steps"][number]>]>,
    method = "DELETE",
  ): Manifest {
    return {
      ...fieldManifest(pipelines, []),
      triggers: {
        http: pipelines.map(([pipeline]) => ({ method, path: `/api/${pipeline}/:id`, pipeline })),
        events: [],
        crons: [],
      },
    };
  }

  const expected = (pipeline: string, route: string, step: string, effect = "writes") =>
    `authz/roles: pipeline "${pipeline}" (${route}) lets a caller without an identity reach ${step}, which ${effect} – run authn.requireUser and authz.requireRole before that step, or name the pipeline in publicWrites when it is meant to be reachable without signing in`;

  it("names a DELETE pipeline whose write step a caller without an identity reaches, also behind an anonymous permission and before authz.fields", () => {
    const manifest = writeManifest([
      ["removeRevision", [removeRevision]],
      ["removePage", [identify, gate("pages.read"), removePage, fields("pages?shape=item")]],
    ]);
    expect(publicWriteProblems(config, manifest)).toEqual([
      expected("removeRevision", "DELETE /api/removeRevision/:id", "revisions.remove:pages"),
      expected("removePage", "DELETE /api/removePage/:id", "content.remove:pages"),
    ]);
  });

  it("refuses the pipeline at attach with every other problem, and boots it once publicWrites names it", () => {
    const manifest = writeManifest([["removeRevision", [removeRevision]]]);
    const introspection = {
      describe: () => manifest,
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    };
    expect(() => createAuthzRoles(config).attach(introspection)).toThrow(
      expected("removeRevision", "DELETE /api/removeRevision/:id", "revisions.remove:pages"),
    );
    expect(() =>
      createAuthzRoles({ ...config, publicWrites: ["removeRevision"] }).attach(introspection)(),
    ).not.toThrow();
  });

  it("checks every method, GET included, and only pipelines an HTTP trigger runs", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"])
      expect(publicWriteProblems(config, writeManifest([["removeRevision", [removeRevision]]], method))).toHaveLength(
        1,
      );
    expect(publicWriteProblems(config, fieldManifest([["removeRevision", [removeRevision]]], []))).toEqual([]);
  });

  it("leaves out a pipeline that only reads, whatever its method", () => {
    expect(
      publicWriteProblems(
        config,
        writeManifest([["searchPages", [identify, gate("pages.read"), search, fields("pages?shape=list")]]], "POST"),
      ),
    ).toEqual([]);
  });

  it("counts a step without an effect as a write", () => {
    expect(publicWriteProblems(config, writeManifest([["append", [identify, unlabelled]]], "GET"))).toEqual([
      expected("append", "GET /api/append/:id", "archive.append", "declares no effect, which counts as a write"),
    ]);
  });

  it("passes a pipeline whose gate stands before its first write step: a signed-in caller or a permission anonymous lacks", () => {
    const manifest = writeManifest([
      ["signedIn", [signedIn, requireRole, removePage]],
      ["permission", [gate("pages.write"), removePage]],
    ]);
    expect(publicWriteProblems(config, manifest)).toEqual([]);
  });

  it("names a pipeline whose gate comes only after a write step, and checks every write step, not the first one alone", () => {
    const manifest = writeManifest([
      ["lateGate", [removePage, signedIn, requireRole]],
      ["lateGrant", [identify, removeRevision, gate("pages.write")]],
      ["afterLogin", [login, removePage]],
    ]);
    expect(publicWriteProblems(config, manifest)).toEqual([
      expected("lateGate", "DELETE /api/lateGate/:id", "content.remove:pages"),
      expected("lateGrant", "DELETE /api/lateGrant/:id", "revisions.remove:pages"),
      expected("afterLogin", "DELETE /api/afterLogin/:id", "authn.login"),
    ]);
  });

  it("finds the first write step a caller without an identity reaches, or none", () => {
    const pipeline = (steps: Array<PipelineManifest["steps"][number]>): PipelineManifest => ({ name: "p", steps });
    expect(anonymousWrite(config, pipeline([identify, removeRevision, removePage]))?.spec).toBe(
      "revisions.remove:pages",
    );
    expect(anonymousWrite(config, pipeline([signedIn, removePage]))).toBeUndefined();
    expect(anonymousWrite(config, pipeline([identify, search]))).toBeUndefined();
  });

  it("does not count a leading ratelimit.check run as a write, and still finds a write step before the gate", () => {
    const check = described("ratelimit.check:greet", { writes: [], effect: "write" });
    const other = described("ratelimit.reset:greet", { writes: [], effect: "write" });
    const pipeline = (steps: Array<PipelineManifest["steps"][number]>): PipelineManifest => ({ name: "p", steps });
    expect(anonymousWrite(config, pipeline([check, signedIn, requireRole, removePage]))).toBeUndefined();
    expect(anonymousWrite(config, pipeline([check, check, signedIn, removePage]))).toBeUndefined();
    expect(anonymousWrite(config, pipeline([check, other, signedIn]))?.spec).toBe("ratelimit.reset:greet");
    expect(anonymousWrite(config, pipeline([other, check, signedIn]))?.spec).toBe("ratelimit.reset:greet");
    expect(anonymousWrite(config, pipeline([check, identify, removePage]))?.spec).toBe("content.remove:pages");
    expect(anonymousWrite(config, pipeline([removePage, check, signedIn]))?.spec).toBe("content.remove:pages");
    expect(anonymousWrite(config, pipeline([check, check]))).toBeUndefined();
  });

  it("boots a pipeline that limits first and then requires a signed-in caller without publicWrites", () => {
    const check = described("ratelimit.check:greet", { writes: [], effect: "write" });
    const manifest = writeManifest([["greet", [check, signedIn, requireRole, removePage]]]);
    expect(publicWriteProblems(config, manifest)).toEqual([]);
    const early = writeManifest([["greet", [removePage, check, signedIn]]]);
    expect(publicWriteProblems(config, early)).toHaveLength(1);
  });
});

describe("publicWriteRateLimitProblems", () => {
  const config: Config = { roles: { editor: ["pages.*"] }, roleClaim: "roles", anonymous: ["pages.read"] };
  const login = described("authn.login", { writes: ["identity", "result"], effect: "write" });
  const limit = described("ratelimit.check:login", { writes: [], effect: "write" });
  const pipelines: Array<[string, Array<PipelineManifest["steps"][number]>]> = [
    ["login", [login]],
    ["limited", [limit, login]],
    ["late", [login, limit]],
  ];

  function writeManifest(rateLimit: boolean): Manifest {
    return {
      ...fieldManifest(pipelines, []),
      steps: rateLimit
        ? [
            {
              name: "ratelimit.check",
              module: "ratelimit/memory",
              factory: true,
              description: { summary: "", reads: [], writes: [], effect: "write" },
            },
          ]
        : [],
      triggers: {
        http: pipelines.map(([pipeline]) => ({ method: "POST", path: `/api/${pipeline}`, pipeline })),
        events: [],
        crons: [],
      },
    };
  }

  it("reports a publicWrites pipeline without ratelimit.check before its first step outside ratelimit, only when a module registers ratelimit.check", () => {
    const listed = { ...config, publicWrites: ["login", "limited", "late"] };
    expect(publicWriteRateLimitProblems(listed, writeManifest(false))).toEqual([]);
    const problems = publicWriteRateLimitProblems(listed, writeManifest(true));
    expect(problems.map((line) => /pipeline "([^"]+)"/.exec(line)?.[1])).toEqual(["login", "late"]);
    expect(problems[0]).toBe(
      'authz/roles: pipeline "login" is in publicWrites but does not run ratelimit.check before its first step outside ratelimit, so a caller without an identity can repeat it without limit – put ratelimit.check:<bucket> first, or name the pipeline in unlimitedPublicWrites when something in front of the server limits it',
    );
  });

  it("leaves out a pipeline unlimitedPublicWrites names", () => {
    const problems = publicWriteRateLimitProblems(
      { ...config, publicWrites: ["login", "limited", "late"], unlimitedPublicWrites: ["login"] },
      writeManifest(true),
    );
    expect(problems.map((line) => /pipeline "([^"]+)"/.exec(line)?.[1])).toEqual(["late"]);
  });

  it("stops attach with every such pipeline, and attaches once each is limited or named", () => {
    const manifest = writeManifest(true);
    const introspection = {
      describe: () => manifest,
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
    };
    expect(() =>
      createAuthzRoles({ ...config, publicWrites: ["login", "limited", "late"] }).attach(introspection),
    ).toThrow(/pipeline "login" is in publicWrites[^\n]*\n[^\n]*pipeline "late" is in publicWrites/);
    expect(() =>
      createAuthzRoles({
        ...config,
        publicWrites: ["login", "limited", "late"],
        unlimitedPublicWrites: ["login", "late"],
      }).attach(introspection)(),
    ).not.toThrow();
  });

  it("tells ratelimit.check up front from one after the first other step", () => {
    expect(rateLimitedUpFront([{ name: "ratelimit.peek" }, { name: "ratelimit.check" }, { name: "authn.login" }])).toBe(
      true,
    );
    expect(rateLimitedUpFront([{ name: "authn.login" }, { name: "ratelimit.check" }])).toBe(false);
    expect(rateLimitedUpFront([])).toBe(false);
  });
});

describe("unknownPipelineWarnings", () => {
  const config: Config = { roles: { editor: ["pages.*"] }, roleClaim: "roles", anonymous: [] };
  const manifest = {
    pipelines: [
      { name: "login", steps: [] },
      { name: "me", steps: [] },
    ],
  };

  it("names every entry of publicWrites, rolelessPipelines and permissionlessPipelines that no booted pipeline has", () => {
    const warnings = unknownPipelineWarnings(
      {
        ...config,
        publicWrites: ["login", "logn"],
        rolelessPipelines: ["me", "mee"],
        permissionlessPipelines: ["me", "logout", "profile"],
      },
      manifest,
    );
    expect(warnings).toEqual([
      {
        check: "unknown-pipeline",
        pipeline: "logn",
        message: 'authz/roles: publicWrites names "logn", which is no booted pipeline, so the entry has no effect',
        hint: "correct the name in publicWrites, or remove the entry",
      },
      {
        check: "unknown-pipeline",
        pipeline: "mee",
        message: 'authz/roles: rolelessPipelines names "mee", which is no booted pipeline, so the entry has no effect',
        hint: "correct the name in rolelessPipelines, or remove the entry",
      },
      {
        check: "unknown-pipeline",
        pipeline: "profile",
        message:
          'authz/roles: permissionlessPipelines names "profile", which is no booted pipeline, so the entry has no effect',
        hint: "correct the name in permissionlessPipelines, or remove the entry",
      },
    ]);
  });

  it("names an entry of unlimitedPublicWrites that no booted pipeline has or that publicWrites does not name", () => {
    const warnings = unknownPipelineWarnings(
      { ...config, publicWrites: ["login"], unlimitedPublicWrites: ["login", "me", "logn"] },
      manifest,
    );
    expect(warnings).toEqual([
      {
        check: "unknown-pipeline",
        pipeline: "logn",
        message:
          'authz/roles: unlimitedPublicWrites names "logn", which is no booted pipeline, so the entry has no effect',
        hint: "correct the name in unlimitedPublicWrites, or remove the entry",
      },
      {
        check: "unknown-pipeline",
        pipeline: "me",
        message:
          'authz/roles: unlimitedPublicWrites names "me", which publicWrites does not name, so the entry has no effect',
        hint: "remove the entry, or, when the pipeline is meant to write for callers without an identity, name it in publicWrites too",
      },
    ]);
  });

  it("leaves out the default entries me and logout, booted or not", () => {
    expect(
      unknownPipelineWarnings(
        { ...config, rolelessPipelines: ["me", "logout"], permissionlessPipelines: ["logout"] },
        { pipelines: [] },
      ),
    ).toEqual([]);
  });
});

describe("missingPermissionWarnings", () => {
  const config: Config = { roles: { editor: ["pages.*"] }, roleClaim: "roles", anonymous: ["pages.read"] };
  const signedIn = described("authn.requireUser", { writes: ["identity"], security: "required" });
  const requireRole = described("authz.requireRole", { reads: ["identity?"], writes: [] });
  const changeUsers = described("authn.createUser", { writes: ["result"], effect: "write" });

  function routed(
    pipelines: Array<[string, Array<PipelineManifest["steps"][number]>]>,
    http = pipelines.map(([name]) => name),
  ): Manifest {
    return {
      ...fieldManifest(pipelines, http),
      triggers: {
        http: http.map((pipeline) => ({
          method: pipeline === "createUser" ? "POST" : "GET",
          path: `/${pipeline}`,
          pipeline,
        })),
        events: [],
        crons: [],
      },
    };
  }

  const expected = (pipeline: string, route: string): GateWarning => ({
    check: "missing-permission",
    pipeline,
    message: `authz/roles: pipeline "${pipeline}" on ${route} needs a signed-in caller but runs no authz.require step, so every account with a configured role may call it`,
    hint: "add authz.require:<permission> for what it does, or name the pipeline in permissionlessPipelines when every signed-in account may run it",
  });

  it("reports an HTTP pipeline that requires a signed-in caller without an authz.require step, with its routes", () => {
    const manifest = routed([
      ["createUser", [signedIn, requireRole, changeUsers]],
      ["listUsers", [signedIn, requireRole, described("authn.listUsers", { writes: ["result"] })]],
    ]);
    expect(missingPermissionWarnings(config, manifest)).toEqual([
      expected("createUser", "POST /createUser"),
      expected("listUsers", "GET /listUsers"),
    ]);
  });

  it("reports nothing for a pipeline with an authz.require step, in an atomic group or after the work step as well", () => {
    const manifest = routed([
      ["gated", [signedIn, requireRole, { ...gate("users.manage"), atomic: 1 }, changeUsers]],
      ["gatedLate", [signedIn, requireRole, changeUsers, gate("users.manage")]],
    ]);
    expect(missingPermissionWarnings(config, manifest)).toEqual([]);
  });

  it("reports nothing for a pipeline that does not require a signed-in caller or has no HTTP trigger", () => {
    const manifest = routed(
      [
        ["public", [identify, gate("pages.read"), getMedia]],
        ["internal", [signedIn, requireRole, changeUsers]],
      ],
      ["public"],
    );
    expect(missingPermissionWarnings(config, manifest)).toEqual([]);
  });

  it("exempts me and logout by default, and exactly the pipelines permissionlessPipelines names when it is set", () => {
    const manifest = routed([
      ["me", [signedIn, requireRole]],
      ["logout", [signedIn]],
      ["changePassword", [signedIn, requireRole, changeUsers]],
    ]);
    expect(missingPermissionWarnings(config, manifest).map((w) => w.pipeline)).toEqual(["changePassword"]);
    expect(
      missingPermissionWarnings({ ...config, permissionlessPipelines: ["changePassword"] }, manifest).map(
        (w) => w.pipeline,
      ),
    ).toEqual(["me", "logout"]);
    expect(
      missingPermissionWarnings({ ...config, permissionlessPipelines: ["me", "logout", "changePassword"] }, manifest),
    ).toEqual([]);
  });

  it("is reported through warn from attach", () => {
    const manifest = routed([["createUser", [signedIn, requireRole, changeUsers]]]);
    const reported: unknown[] = [];
    createAuthzRoles(config).attach({
      describe: () => manifest,
      observe: () => () => {},
      health: () => ({ ok: true, restartRequired: false, modules: [] }),
      warn: (warning) => reported.push(warning),
    })();
    expect(reported).toEqual([expected("createUser", "POST /createUser")]);
  });
});
