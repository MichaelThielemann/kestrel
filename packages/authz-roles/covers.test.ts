import { describe, expect, it } from "vitest";
import { rightsContractTests } from "@michaelthielemann/kestrel-contracts/rights.contract.test";
import type { Identity } from "@michaelthielemann/kestrel-contracts/authn";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createAuthzRoles, type Config } from "./impl.ts";

const holder = (...roles: string[]): Identity => ({ id: roles.join("+"), claims: { roles } });
const CONFIG: Config = {
  roleClaim: "roles",
  anonymous: ["news.read"],
  roles: {
    all: ["*"],
    pages: ["pages.*"],
    listed: ["pages.read", "pages.write"],
    deep: ["pages.archive.*"],
    reader: ["pages.read"],
    public: ["news.read"],
    none: [],
  },
};

rightsContractTests(async () => ({
  rights: createAuthzRoles(CONFIG),
  all: holder("all"),
  some: holder("pages"),
  none: holder("public"),
  granting: { role: "listed", permission: "pages.write", without: "reader" },
}));

const pipelines = (...entries: Array<[string, string[]]>) =>
  boundaryCast<Pick<Manifest, "pipelines">>(
    {
      pipelines: entries.map(([name, steps]) => ({
        name,
        steps: steps.map((spec) => ({ spec, name: spec.split(":")[0] })),
      })),
    },
    "host",
  );
const BOOTED = pipelines(
  ["readPage", ["authz.require:pages.read", "authz.fields:pages?shape=item"]],
  ["savePage", ["authz.require:pages.write", "authz.keepFields:pages"]],
  ["listUsers", ["authz.require:users.read", "authz.fields:users?shape=array"]],
);

describe("comparing the permissions of two identities", () => {
  const authz = createAuthzRoles(CONFIG);
  const covers = async (own: Identity | undefined, other: Identity) => expectOk(await authz.covers(own, other));

  it("takes a wildcard only from the same or a wider one", async () => {
    expect(await covers(holder("all"), holder("all"))).toBe(true);
    expect(await covers(holder("all"), holder("pages"))).toBe(true);
    expect(await covers(holder("pages"), holder("deep"))).toBe(true);
    expect(await covers(holder("pages"), holder("listed"))).toBe(true);
    expect(await covers(holder("listed"), holder("pages"))).toBe(false);
    expect(await covers(holder("deep"), holder("pages"))).toBe(false);
    expect(await covers(holder("pages"), holder("all"))).toBe(false);
  });

  it("adds up the roles of one identity and what every caller may do", async () => {
    expect(await covers(holder("reader", "deep"), holder("deep", "reader"))).toBe(true);
    expect(await covers(holder("reader"), holder("deep", "reader"))).toBe(false);
    expect(await covers(undefined, holder("public"))).toBe(true);
    expect(await covers(undefined, holder("reader"))).toBe(false);
  });

  it("counts a role the configuration does not declare as nothing for its holder and as everything against others", async () => {
    expect(await covers(holder("gone"), holder("reader"))).toBe(false);
    expect(await covers(holder("gone", "pages"), holder("reader"))).toBe(true);
    for (const own of [undefined, holder("pages"), holder("gone"), holder("gone", "pages")])
      expect(await covers(own, holder("reader", "gone"))).toBe(false);
    expect(await covers(holder("all"), holder("reader", "gone"))).toBe(true);
  });

  it("names the roles that grant some permissions, by themselves or together with what every caller may do", () => {
    expect(authz.rolesWith(["pages.write"])).toEqual(["all", "pages", "listed"]);
    expect(authz.rolesWith(["pages.write", "pages.archive.read"])).toEqual(["all", "pages"]);
    expect(authz.rolesWith(["news.read"])).toEqual(authz.listRoles());
  });

  it("names the roles an identity covers", () => {
    expect(authz.grantableRoles(holder("pages"))).toEqual(["pages", "listed", "deep", "reader", "public", "none"]);
    expect(authz.grantableRoles(undefined)).toEqual(["public", "none"]);
  });
});

describe("comparing what two identities see", () => {
  const roles = {
    full: ["*"],
    whole: ["pages.*"],
    part: ["pages.*"],
    less: ["pages.*"],
    inside: ["pages.*"],
    manager: ["pages.*", "users.*"],
    other: ["news.*"],
  };
  const fields = {
    part: { pages: ["id", "title"] },
    less: { pages: ["id"] },
    inside: { pages: ["id", "title", "seo.description"] },
    manager: { users: ["id"] },
  };
  const config: Config = { roleClaim: "roles", anonymous: [], anonymousFields: { pages: ["id"] }, roles, fields };

  it("needs every field the other one keeps, whole where the other keeps it whole", async () => {
    const authz = createAuthzRoles(config, BOOTED);
    const covers = async (own: string, other: string) => expectOk(await authz.covers(holder(own), holder(other)));
    expect(await covers("whole", "part")).toBe(true);
    expect(await covers("part", "whole")).toBe(false);
    expect(await covers("part", "less")).toBe(true);
    expect(await covers("less", "part")).toBe(false);
    expect(await covers("inside", "part")).toBe(true);
    expect(await covers("part", "inside")).toBe(false);
    const whole = createAuthzRoles(
      { ...config, fields: { ...fields, less: { pages: ["id", "title", "seo"] } } },
      BOOTED,
    );
    expect(expectOk(await whole.covers(holder("less"), holder("inside")))).toBe(true);
    expect(expectOk(await whole.covers(holder("inside"), holder("less")))).toBe(false);
  });

  it("leaves out answers the other one does not reach", async () => {
    const authz = createAuthzRoles(config, BOOTED);
    expect(expectOk(await authz.covers(holder("manager"), holder("whole")))).toBe(true);
    expect(expectOk(await authz.covers(holder("part"), holder("other")))).toBe(false);
    expect(expectOk(await authz.covers(holder("part", "other"), holder("other")))).toBe(true);
  });

  it("counts every answer a grant names while the pipelines are unknown", async () => {
    const authz = createAuthzRoles(config);
    expect(expectOk(await authz.covers(holder("manager"), holder("whole")))).toBe(false);
    expect(expectOk(await authz.covers(holder("full"), holder("whole")))).toBe(true);
  });
});
