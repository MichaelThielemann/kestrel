import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { routeWith, routesConfig } from "./routes.ts";
import { missingPathRefusals, translationRefusable } from "./wiring.ts";

const config = routesConfig({
  routes: { pages: routeWith({ parentField: "parent" }), blog: routeWith({ mount: true }) },
  prefixPrimary: false,
  reservedPaths: [],
  mounts: { type: "settings", field: "mounts" },
});

const step = (spec: string, writes: string[] = []) => ({ spec, name: spec.split(":")[0] ?? spec, description: { writes } });
const manifest = (pipelines: Record<string, ReturnType<typeof step>[]>) =>
  boundaryCast<Parameters<typeof missingPathRefusals>[0]>({ pipelines: Object.entries(pipelines).map(([name, steps]) => ({ name, steps })) }, "json");

const answers = (spec: string) => step(spec, ["result"]);
const deletes = (type: string) => [step(`site.indexPath:${type}`)];

describe("missingPathRefusals", () => {
  it("reports a type that can have children or mounts only", () => {
    const found = missingPathRefusals(manifest({ asks: [answers("x.list:pages?deletedBy=deletePage")], deletePage: deletes("pages") }), config);
    expect(found.map((warning) => warning.pipeline)).toEqual(["asks"]);
    expect(missingPathRefusals(manifest({ asks: [answers("x.list:blog?deletedBy=deleteBlog")], deleteBlog: deletes("blog") }), config)).toEqual([]);
  });

  it("reports the mount target without parents while some route can be mounted", () => {
    const flat = (mount: boolean) => ({ ...config, routes: { pages: routeWith({}), blog: routeWith({ mount }) } });
    const asking = manifest({ asks: [answers("x.list:pages?deletedBy=deletePage")], deletePage: deletes("pages") });
    expect(missingPathRefusals(asking, flat(true))).toHaveLength(1);
    expect(missingPathRefusals(asking, flat(false))).toEqual([]);
  });

  it("asks nothing of a step that only adds to the answer", () => {
    const pipelines = manifest({
      asks: [answers("x.list:pages?deletedBy=deletePage"), step("site.refusals:pages?deletedBy=deletePage", ["result.refusals?"]), step("y.more:pages?deletedBy=deletePage", ["result.refusals?"])],
      deletePage: deletes("pages"),
    });
    expect(missingPathRefusals(pipelines, config)).toEqual([]);
  });
});

describe("translationRefusable", () => {
  const model = (slugLocalized: boolean, statusLocalized: boolean) =>
    boundaryCast<Parameters<typeof translationRefusable>[1]>({ types: { pages: { fields: { slug: { type: "slug", localized: slugLocalized }, status: { type: "text", localized: statusLocalized }, title: { type: "text", localized: true } } }, blog: { fields: { slug: { type: "slug", localized: slugLocalized }, status: { type: "text", localized: statusLocalized }, title: { type: "text", localized: true } } } } }, "json");
  const routed = routesConfig({ routes: { pages: routeWith({ parentField: "parent", liveWhen: { status: "published" } }), blog: routeWith({ liveWhen: { status: "published" } }) }, prefixPrimary: false, reservedPaths: [], mounts: null });

  it("holds for a type others take their path from, or one that stays published without the translation", () => {
    expect(translationRefusable(routed, model(true, true))("pages")).toBe(true);
    expect(translationRefusable(routed, model(true, true))("blog")).toBe(false);
    expect(translationRefusable(routed, model(true, false))("blog")).toBe(true);
    expect(translationRefusable(routed, model(false, false))("pages")).toBe(true);
    expect(translationRefusable(routed, model(false, true))("pages")).toBe(false);
    const lenient = { ...routed, routes: { pages: { ...routed.routes.pages!, requireTranslatedFields: false } } };
    expect(translationRefusable(lenient, model(false, false))("pages")).toBe(false);
  });
});
