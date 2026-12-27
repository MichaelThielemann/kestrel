import { describe, expect, it } from "vitest";
import { customFailure, failure } from "@michaelthielemann/kestrel/errors";
import { claimedConcurrently } from "./blockers.ts";
import { routesConfig } from "./routes.ts";
import type { PathPreview } from "./paths.ts";
import { shownPreview, withoutAddress } from "./shown.ts";

describe("a refusal of an address for a run that may not see a field it is made of", () => {
  it("keeps the reason and loses the address another save claimed at the same time", () => {
    const claimed = claimedConcurrently(
      { locales: ["de"], defaultLocale: "de", config: routesConfig({ routes: { pages: {} } }) },
      [{ id: "a", tail: "hidden-parent/one", locale: "de" }],
      failure("CONFLICT", "taken"),
    );
    expect(claimed.details).toEqual({ reason: "claimed-concurrently", paths: ["/hidden-parent/one"] });
    expect(withoutAddress(claimed)).toMatchObject({
      code: "CONFLICT",
      message: "site/default: a path of this change was claimed by a concurrent save; save again",
      details: { reason: "claimed-concurrently", paths: [] },
    });
  });

  it("says nothing of a path that starts with a locale code but that", () => {
    const refused = failure("VALIDATION", '"en" is a locale code and cannot start a path', {
      details: {
        fields: [
          {
            field: "slug",
            message: '"en" is a locale code and cannot start a path',
            reason: "locale",
            path: "/en/one",
            locale: "de",
            segment: "en",
          },
        ],
      },
    });
    expect(withoutAddress(refused)).toMatchObject({
      code: "VALIDATION",
      message: "the address starts with a locale code",
      details: {
        fields: [{ field: "slug", message: "the address starts with a locale code", reason: "locale", locale: "de" }],
      },
    });
  });

  it("leaves every other refusal as it is", () => {
    for (const error of [
      failure("TRANSIENT", "down"),
      failure("VALIDATION", "no slug", {
        details: { fields: [{ field: "slug", message: "no slug", reason: "ownSlugMissing", locale: "en" }] },
      }),
      customFailure("TOO_MANY", 429, "later"),
    ])
      expect(withoutAddress(error)).toBe(error);
  });
});

describe("the preview of an address for a run that may not see every field", () => {
  const route = routesConfig({
    routes: { pages: { parentField: "parent", labelField: "title", liveWhen: { status: "published" } } },
  }).routes.pages;
  if (route === undefined) throw new Error("the route is missing");
  const other = { type: "pages", id: "b", label: "Hidden title" };
  const TAKEN: PathPreview = {
    path: "/hidden-parent/one",
    reachable: true,
    reason: "taken",
    reasonDetail: { code: "taken" },
    conflict: { path: "/hidden-parent/one", locale: "de", ...other },
    shadows: [{ ...other, path: "/hidden-parent/one" }],
    exposesParentSlug: { ...other, id: "c" },
  };
  const NOTICE = { code: "withheld-fields", message: "Fields this account may not see are left out." };
  const seen = (...except: string[]) => shownPreview({ except }, "pages", route, TAKEN);

  it("is whole for a run that sees all, and names no other entry by a label that one may not see", () => {
    expect(shownPreview(undefined, "pages", route, TAKEN)).toBe(TAKEN);
    expect(seen("slug", "parent", "status")).toEqual({
      ...TAKEN,
      conflict: { ...TAKEN.conflict, label: "b" },
      shadows: [{ ...other, label: "b", path: "/hidden-parent/one" }],
      exposesParentSlug: { type: "pages", id: "c", label: "c" },
      notice: NOTICE,
    });
  });

  it.each([
    ["parent", ["slug", "title", "status"]],
    ["slug", ["parent", "title", "status"]],
  ])("shows no address where the %s is hidden, and still says what is wrong with it", (_hidden, except) => {
    const shown = seen(...except);
    expect(JSON.stringify(shown)).not.toContain("hidden-parent");
    expect(shown).toMatchObject({
      path: "",
      reachable: true,
      reason: "the address is taken",
      reasonDetail: { code: "taken" },
      conflict: { id: "b", path: "" },
      shadows: [{ id: "b", path: "" }],
      exposesParentSlug: null,
      notice: NOTICE,
    });
    const reserved = shownPreview({ except }, "pages", route, {
      ...TAKEN,
      reason: "the path /hidden-parent/one lies under the reserved path /hidden-parent",
      reasonDetail: { code: "reserved", reservedPath: "/hidden-parent" },
      conflict: null,
    });
    expect(reserved).toMatchObject({
      reason: "the address lies under a reserved path",
      reasonDetail: { code: "reserved" },
      conflict: null,
    });
    expect(JSON.stringify(reserved)).not.toContain("hidden-parent");
  });

  it("does not say whether the entry or a page above is live where the field that decides it is hidden", () => {
    expect(seen("slug", "parent", "title")).toMatchObject({
      path: "/hidden-parent/one",
      reachable: false,
      exposesParentSlug: null,
    });
  });
});
