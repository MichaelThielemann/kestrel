import { join } from "node:path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function relocated(value: unknown, dir: string): unknown {
  if (typeof value === "string" && value.startsWith("./data/")) return join(dir, value.slice("./data/".length));
  if (isRecord(value))
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, relocated(child, dir)]));
  return value;
}

/** The example's module config with every path under `./data/` moved under `dir`, so a test that boots the example does not take the instance lock of the database other test files boot on. */
export function withDataIn<M extends { config?: unknown }, C extends { modules: readonly M[] }>(
  config: C,
  dir: string,
): C {
  return { ...config, modules: config.modules.map((module) => ({ ...module, config: relocated(module.config, dir) })) };
}

const COMMENTED = { permission: "news.publish", schedulable: true, comment: "optional" };
const NEWS_WORKFLOW = {
  collections: {
    news: {
      template: "default",
      transitions: {
        publish: { from: "draft", to: "published", ...COMMENTED },
        unpublish: { from: "published", to: "draft", ...COMMENTED },
      },
    },
  },
};

/** The example's module config with a workflow whose transitions take a comment, so a test can send one. */
export function withComments<M extends { use: string; config?: unknown }, C extends { modules: readonly M[] }>(
  config: C,
): C {
  return {
    ...config,
    modules: config.modules.map((module) =>
      module.use.endsWith("/kestrel-workflow-default") ? { ...module, config: NEWS_WORKFLOW } : module,
    ),
  };
}
