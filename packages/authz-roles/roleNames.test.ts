import { describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import type { ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createAuthzRoles, type AuthzRoles, type Config } from "./impl.ts";

const configOf = (roles: Config["roles"], fields?: Config["fields"]): Config => ({
  roles,
  roleClaim: "roles",
  anonymous: [],
  ...(fields === undefined ? {} : { fields }),
});
const holding = (...roles: string[]) => ({ id: "u", claims: { roles } });

const NO_PIPELINES: Manifest = {
  core: { version: "0.0.0" },
  contracts: [],
  modules: [],
  steps: [],
  pipelines: [],
  triggers: { http: [], events: [], crons: [] },
  warnings: [],
};

function warningsOf(authz: AuthzRoles): ModuleWarningInput[] {
  const reported: ModuleWarningInput[] = [];
  authz.attach({
    describe: () => NO_PIPELINES,
    observe: () => () => {},
    health: () => ({ ok: true, restartRequired: false, modules: [] }),
    warn: (warning) => void reported.push(warning),
  });
  return reported;
}

describe("authz/roles with a role name an account stores in another form", () => {
  const authz = createAuthzRoles(
    configOf(
      { admin: ["*"], " Re\u0301dac\u0007teur": ["pages.*"] },
      { " Re\u0301dac\u0007teur": { pages: ["title"] } },
    ),
  );

  it("lists the corrected name and grants it what the configured one grants", async () => {
    expect(authz.listRoles()).toEqual(["admin", "R\u00e9dacteur"]);
    expect(expectOk(await authz.can(holding("R\u00e9dacteur"), "pages.write"))).toBe(true);
    expect(expectOk(await authz.can(holding("R\u00e9dacteur"), "media.write"))).toBe(false);
    expect(authz.fieldsFor(holding("R\u00e9dacteur"), "pages")).toEqual(new Map([["title", true]]));
  });

  it("keeps the permissions and fields of an account that stores the configured form", async () => {
    const stored = holding(" Re\u0301dac\u0007teur");
    expect(expectOk(await authz.can(stored, "pages.write"))).toBe(true);
    expect(authz.hasRole(stored)).toBe(true);
    expect(authz.fieldsFor(stored, "pages")).toEqual(new Map([["title", true]]));
  });

  it("warns with both forms, and not at all for a name that is stored as it is", () => {
    expect(warningsOf(createAuthzRoles(configOf({ admin: ["*"], " Re\u0301dac\u0007teur": ["pages.*"] })))).toEqual([
      {
        check: "role-name-corrected",
        message:
          'authz/roles: the role " Re\u0301dac\\u0007teur" in roles is "R\u00e9dacteur" here, because an account stores a role name without control characters, in Unicode NFC and without white space at its edges',
        hint: 'write "R\u00e9dacteur" in roles and fields',
      },
    ]);
    expect(warningsOf(createAuthzRoles(configOf({ admin: ["*"], "Chief Editor": ["pages.*"] })))).toEqual([]);
  });

  it("gives no account the permissions of another role, and says which name cannot be given", async () => {
    const colliding = createAuthzRoles(configOf({ editor: ["pages.read"], "editor ": ["*"], "\u0007": ["media.*"] }));
    expect(colliding.listRoles()).toEqual(["editor", "editor ", "\u0007"]);
    expect(expectOk(await colliding.can(holding("editor"), "pages.write"))).toBe(false);
    expect(expectOk(await colliding.can(holding("editor "), "pages.write"))).toBe(true);
    expect(warningsOf(colliding)).toEqual([
      {
        check: "role-name-unusable",
        message:
          'authz/roles: the role "editor " in roles can be given to no account, because it is stored as "editor", which is another role; an account that already holds it keeps its permissions',
        hint: "give the role a name of its own",
      },
      {
        check: "role-name-unusable",
        message:
          'authz/roles: the role "\\u0007" in roles can be given to no account, because nothing is left of it without control characters and white space at its edges; an account that already holds it keeps its permissions',
        hint: "give the role a name of its own",
      },
    ]);
  });

  it("says that a name of more than 200 characters can be given to no account, and keeps it for one that holds it", async () => {
    const atLimit = "\u{1F600}".repeat(200);
    const long = `${atLimit}x`;
    const authz = createAuthzRoles(configOf({ [atLimit]: ["pages.read"], [long]: ["*"], [` ${long}`]: ["media.*"] }));
    expect(authz.listRoles()).toEqual([atLimit, long, ` ${long}`]);
    expect(expectOk(await authz.can(holding(long), "pages.write"))).toBe(true);
    const cause =
      "can be given to no account, because it has 201 characters, more than the 200 allowed; an account that already holds it keeps its permissions";
    expect(warningsOf(authz)).toEqual([
      {
        check: "role-name-unusable",
        message: `authz/roles: the role "${long}" in roles ${cause}`,
        hint: "give the role a shorter name",
      },
      {
        check: "role-name-unusable",
        message: `authz/roles: the role " ${long}" in roles ${cause}`,
        hint: "give the role a shorter name",
      },
    ]);
  });
});
