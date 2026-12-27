import { removeContentFieldProperty } from "./edits.ts";
import { isRecord } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { configuredModules, finding, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";

interface RouteEntry {
  type: string;
  slugField: string;
  nested: boolean;
}

function routesOf(ctx: RuleContext): RouteEntry[] {
  const config = moduleEntry(ctx, "site-default")?.config;
  const routes = isRecord(config) && isRecord(config.routes) ? config.routes : {};
  return Object.entries(routes).map(([type, raw]) => {
    const route = isRecord(raw) ? raw : {};
    return {
      type,
      slugField: typeof route.slugField === "string" ? route.slugField : "slug",
      nested: typeof route.parentField === "string" || route.mount === true,
    };
  });
}

function providesContract(ctx: RuleContext, contract: string): boolean {
  return configuredModules(ctx.project.input).some((m) => m.provides.some((c) => c.name === contract));
}

/** `site/routed-slug-unique`: a slug field of a type in `site-default`'s `routes` marked `unique`; the path, not the slug, is unique. */
export const routedSlugUniqueRule: Rule = {
  id: "site/routed-slug-unique",
  check(ctx) {
    const content = moduleEntry(ctx, "content-default");
    const types = isRecord(content?.config) && isRecord(content.config.types) ? content.config.types : {};
    const findings: Finding[] = [];
    for (const route of routesOf(ctx)) {
      const type = types[route.type];
      const fields = isRecord(type) && isRecord(type.fields) ? type.fields : {};
      const field = fields[route.slugField];
      if (!isRecord(field) || field.unique !== true || content === undefined) continue;
      const model = ctx.project.contentModel;
      const file = model?.file ?? ctx.project.configFile;
      const source = ctx.readFile(file);
      const edit =
        source === undefined
          ? undefined
          : removeContentFieldProperty(file, source, {
              use: model?.use ?? content.use,
              typeName: route.type,
              field: route.slugField,
              key: "unique",
              ...(ctx.locateModelFields === undefined ? {} : { locateModelFields: ctx.locateModelFields }),
            });
      const message = `${route.type}.${route.slugField} is unique, but ${route.type} is routed: its public path is unique instead, and a unique slug rejects the same slug in two places without naming the occupant${route.nested ? "; with a parent field or a mount, setup fails" : ""}`;
      const suggestion = `remove unique: true from ${route.type}.${route.slugField}; the index drops at the next boot`;
      findings.push(
        finding(
          `site/routed-slug-unique:${route.type}`,
          "site/routed-slug-unique",
          message,
          edit === undefined
            ? `${suggestion} (by hand: the field's definition is not an object literal in ${file})`
            : suggestion,
          {
            file,
            module: route.nested ? "site/default" : content.use,
            path: `types.${route.type}.fields.${route.slugField}`,
          },
          edit === undefined ? undefined : [edit],
          upgradingDocs("site-routed-slug-unique"),
          route.nested ? "error" : "warning",
        ),
      );
    }
    return findings;
  },
};

/** `site/path-events`: routes configured without an `events@1` provider, or without a pipeline on `site.pathsMoved`. */
export const pathEventsRule: Rule = {
  id: "site/path-events",
  check(ctx) {
    if (routesOf(ctx).length === 0) return [];
    if (!providesContract(ctx, "events@1")) {
      return [
        finding(
          "site/path-events:events",
          "site/path-events",
          "site-default's routes need an events@1 provider to raise site.pathsMoved; setup fails without one",
          "add @michaelthielemann/kestrel-events-inmemory with events-direct or events-queue",
          { file: ctx.project.configFile, module: "site/default" },
          undefined,
          upgradingDocs("site-path-events"),
        ),
      ];
    }
    const where = { file: ctx.project.configFile, module: moduleEntry(ctx, "site-default")?.use ?? "site-default" };
    const subscribed = ctx.project.input.config.triggers.some((t) => "event" in t && t.event === "site.pathsMoved");
    if (subscribed) return [];
    return [
      finding(
        "site/path-events:consumer",
        "site/path-events",
        "site-default's routes raise site.pathsMoved, but no pipeline runs on it: renamed pages leave no redirect behind and moved static outputs are not re-rendered",
        'add triggers on "site.pathsMoved" for pipelines running redirects.recordMoves then redirects.export, and delivery.markMoved',
        where,
        undefined,
        upgradingDocs("site-path-events"),
        "warning",
      ),
    ];
  },
};

export const SITE_PATH_RULES: readonly Rule[] = [routedSlugUniqueRule, pathEventsRule];
