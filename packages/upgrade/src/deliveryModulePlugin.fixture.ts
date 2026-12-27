import { join } from "node:path";
import { insertModuleListEntry } from "./edits.ts";
import { setDependencyRange } from "./packageJson.ts";
import type { Rule, UpgradePlugin } from "./plugin.ts";
import { loadBackendProject } from "./project.ts";
import { KESTREL_RANGE } from "./ruleHelpers.ts";
import { useToken } from "./useToken.ts";

const DIRECT = "@michaelthielemann/kestrel-events-direct";

/** Adds `events-direct` after `events-inmemory` when no delivery module is configured: an edit that adds a module, and the package it needs, to the project. */
export const deliveryModuleRule: Rule = {
  id: "host/delivery-module",
  check(ctx) {
    const tokens = ctx.project.input.config.modules.map((m) => useToken(m.use));
    if (!tokens.includes("events-inmemory") || tokens.includes("events-direct") || tokens.includes("events-queue"))
      return [];
    const configSource = ctx.readFile(ctx.project.configFile) ?? "";
    const pkgFile = join(ctx.root, "package.json");
    const configEdit = insertModuleListEntry(ctx.project.configFile, configSource, {
      anchorUse: "@michaelthielemann/kestrel-events-inmemory",
      position: "after",
      use: DIRECT,
      config: "{}",
    });
    const edits =
      configEdit === undefined
        ? []
        : [
            configEdit,
            setDependencyRange(pkgFile, ctx.readFile(pkgFile) ?? "{}", "dependencies", DIRECT, KESTREL_RANGE),
          ];
    return [
      {
        id: "host/delivery-module",
        rule: "host/delivery-module",
        severity: "error",
        tier: "source",
        where: { file: ctx.project.configFile },
        message: "no delivery module next to events-inmemory",
        suggestion: "add events-direct",
        fix: edits.length === 0 ? { kind: "manual" } : { kind: "auto", edits },
        docs: "n/a",
      },
    ];
  },
};

/** A host plugin that loads a backend project the way the built-in loader does and adds {@link deliveryModuleRule}. */
export const deliveryModulePlugin: UpgradePlugin = {
  kind: "delivery-host",
  detect: () => true,
  load: (_root, scratchDir) => loadBackendProject(scratchDir),
  rules: [deliveryModuleRule],
};
