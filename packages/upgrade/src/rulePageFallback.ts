import { pipelineSteps } from "@michaelthielemann/kestrel/definePipeline";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { isRecord } from "./guards.ts";
import type { Rule, RuleContext } from "./plugin.ts";
import { infoFinding, moduleEntry, pluginKindOf, upgradingDocs } from "./ruleHelpers.ts";

const RESOLVE = "site.resolve:";

function fillingSteps(ctx: RuleContext): string[] {
  return ctx.project.input.pipelines.flatMap(({ name, steps }) =>
    pipelineSteps(steps)
      .filter(
        (step) => step.startsWith(RESOLVE) && parseStepArgument(step.slice(RESOLVE.length)).raw.fallback === "true",
      )
      .map((step) => `"${step}" of the pipeline "${name}"`),
  );
}

/**
 * `delivery/page-fallback`: `delivery-static` without `fallback` over more than one language delivers each page with its own
 * values from 7.0.0 on; 6.x filled its empty fields from the default language. Silent under a host plugin, whose config is
 * not the project's to edit.
 */
export const pageFallbackRule: Rule = {
  id: "delivery/page-fallback",
  since: "7.0.0",
  check(ctx) {
    const delivery = moduleEntry(ctx, "delivery-static");
    if (
      delivery === undefined ||
      pluginKindOf(ctx) !== undefined ||
      (isRecord(delivery.config) && delivery.config.fallback !== undefined)
    )
      return [];
    const content = moduleEntry(ctx, "content-default")?.config;
    if (isRecord(content) && (!Array.isArray(content.locales) || content.locales.length < 2)) return [];
    const filling = fillingSteps(ctx);
    return [
      infoFinding(
        `delivery/page-fallback:${delivery.use}`,
        "delivery/page-fallback",
        `${delivery.use} sets no fallback, so from 7.0.0 on an empty field of a translation stays empty on its page, in sitemap.xml, llms.txt and the search files; 6.x fills it from the default language, noindex included`,
        `fallback: true keeps the behaviour of 6.x; fallback: false states the one of 7.0${filling.length === 0 ? "" : `, and fallback=true then goes out of ${filling.join(" and ")} too, or the live answer shows other values than the static files`}`,
        { module: delivery.use, path: "fallback" },
        upgradingDocs("delivery-page-fallback"),
      ),
    ];
  },
};
