import { beforeEach, describe, expect, it } from "vitest";
import type { Identity } from "./authn.ts";
import type { Rights } from "./rights.ts";
import { expectOk } from "./testing/result.ts";

export interface RightsFixture {
  rights: Rights;
  /** Has every right there is. */
  all: Identity;
  /** Has some rights a caller who is not signed in does not have, and not all. */
  some: Identity;
  /** Has no right but those of a caller who is not signed in. */
  none: Identity;
  /** A declared role with a permission of its own, and one without it. */
  granting: { role: string; permission: string; without: string };
}

export function rightsContractTests(make: () => Promise<RightsFixture>) {
  describe("rights@1", () => {
    let f: RightsFixture;
    beforeEach(async () => {
      f = await make();
    });

    it("covers an identity with the same rights", async () => {
      for (const identity of [f.all, f.some, f.none]) expect(expectOk(await f.rights.covers(identity, { ...identity, id: "another" }))).toBe(true);
    });

    it("covers one with fewer rights and none with more", async () => {
      expect(expectOk(await f.rights.covers(f.all, f.some))).toBe(true);
      expect(expectOk(await f.rights.covers(f.some, f.none))).toBe(true);
      expect(expectOk(await f.rights.covers(f.some, f.all))).toBe(false);
      expect(expectOk(await f.rights.covers(f.none, f.some))).toBe(false);
    });

    it("counts a caller who is not signed in as one without rights of its own", async () => {
      expect(expectOk(await f.rights.covers(undefined, f.none))).toBe(true);
      expect(expectOk(await f.rights.covers(undefined, f.some))).toBe(false);
    });

    it("names every role once", () => {
      expect(new Set(f.rights.listRoles()).size).toBe(f.rights.listRoles().length);
    });

    it("names the roles that grant all of some permissions, every role for none", () => {
      const { role, permission, without } = f.granting;
      expect(f.rights.rolesWith([])).toEqual(f.rights.listRoles());
      expect(f.rights.rolesWith([permission])).toContain(role);
      expect(f.rights.rolesWith([permission])).not.toContain(without);
      expect(f.rights.rolesWith([permission, "a permission nobody grants by name"])).not.toContain(without);
    });
  });
}
