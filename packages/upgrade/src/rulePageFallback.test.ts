import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { JUMP_RULES } from "./jumpRules.ts";
import type { RuleContext } from "./plugin.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { pageFallbackRule } from "./rulePageFallback.ts";

const DELIVERY = "@michaelthielemann/kestrel-delivery-static";

function contextOf(
  delivery: Record<string, unknown> | undefined,
  locales: string[] = ["de", "en"],
  pluginKind?: string,
  pipelines: Array<{ name: string; steps: string[] }> = [],
): RuleContext {
  const modules = [
    { use: "@michaelthielemann/kestrel-content-default", config: { locales, types: {} } },
    ...(delivery === undefined ? [] : [{ use: DELIVERY, config: delivery }]),
  ];
  return boundaryCast<RuleContext>(
    { project: { input: { config: { modules }, pipelines } }, ...(pluginKind === undefined ? {} : { pluginKind }) },
    "host",
  );
}

describe("delivery/page-fallback", () => {
  it("names a delivery-static config without fallback and the line that keeps the values of the default language", async () => {
    const findings = await pageFallbackRule.check(contextOf({ types: { pages: {} } }));
    expect(findings).toMatchObject([
      {
        rule: "delivery/page-fallback",
        severity: "info",
        where: { module: DELIVERY, path: "fallback" },
        fix: { kind: "none" },
        docs: upgradingDocs("delivery-page-fallback"),
      },
    ]);
    expect(findings[0]?.message).toContain("noindex included");
    expect(findings[0]?.suggestion).toContain("fallback: true keeps the behaviour of 6.x");
    expect(JUMP_RULES).toContain(pageFallbackRule);
  });

  it("names each step that resolves a page with the default language as well, so that both answers agree", async () => {
    const step = "site.resolve:pages?home=home&fallback=true";
    const [finding] = await pageFallbackRule.check(
      contextOf({}, ["de", "en"], undefined, [
        { name: "resolvePage", steps: ["authn.identifyUser", step] },
        { name: "listPages", steps: ["content.list:pages"] },
      ]),
    );
    expect(finding?.suggestion).toContain(`"${step}" of the pipeline "resolvePage"`);
    expect(finding?.suggestion).toContain("fallback: true keeps the behaviour of 6.x");
    expect((await pageFallbackRule.check(contextOf({})))[0]?.suggestion).not.toContain("pipeline");
  });

  it("is silent once fallback is set, with one language, without the module and under a host plugin", async () => {
    for (const ctx of [
      contextOf({ fallback: true }),
      contextOf({ fallback: false }),
      contextOf({}, ["de"]),
      contextOf(undefined),
      contextOf({}, ["de", "en"], "host"),
    ]) {
      expect(await pageFallbackRule.check(ctx)).toEqual([]);
    }
  });
});
