import { describe, expect, it } from "vitest";
import { customFailure, failure } from "@michaelthielemann/kestrel/errors";
import { claimedConcurrently } from "./blockers.ts";
import { routesConfig } from "./routes.ts";
import { withoutAddress } from "./shown.ts";

describe("a refusal of an address for a run that may not see a field it is made of", () => {
  it("keeps the reason and loses the address another save claimed at the same time", () => {
    const claimed = claimedConcurrently({ locales: ["de"], defaultLocale: "de", config: routesConfig({ routes: { pages: {} } }) }, [{ id: "a", tail: "hidden-parent/one", locale: "de" }], failure("CONFLICT", "taken"));
    expect(claimed.details).toEqual({ reason: "claimed-concurrently", paths: ["/hidden-parent/one"] });
    expect(withoutAddress(claimed)).toMatchObject({ code: "CONFLICT", message: "site/default: a path of this change was claimed by a concurrent save; save again", details: { reason: "claimed-concurrently", paths: [] } });
  });

  it("says nothing of a path that starts with a locale code but that", () => {
    const refused = failure("VALIDATION", '"en" is a locale code and cannot start a path', { details: { fields: [{ field: "slug", message: '"en" is a locale code and cannot start a path', reason: "locale", path: "/en/one", locale: "de", segment: "en" }] } });
    expect(withoutAddress(refused)).toMatchObject({ code: "VALIDATION", message: "the address starts with a locale code", details: { fields: [{ field: "slug", message: "the address starts with a locale code", reason: "locale", locale: "de" }] } });
  });

  it("leaves every other refusal as it is", () => {
    for (const error of [failure("TRANSIENT", "down"), failure("VALIDATION", "no slug", { details: { fields: [{ field: "slug", message: "no slug", reason: "ownSlugMissing", locale: "en" }] } }), customFailure("TOO_MANY", 429, "later")]) expect(withoutAddress(error)).toBe(error);
  });
});
