import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
    { use: "@michaelthielemann/kestrel-events-direct", config: {} },
  ],
  triggers: [
    { cron: "-30 3 * * *", pipeline: "nightly" },
    { cron: "*/15 * * * *", pipeline: "nightly" },
  ],
  pipelinesDir: "./pipelines",
});
