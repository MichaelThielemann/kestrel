import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "./modules/persistence.ts", config: {} },
    { use: "@michaelthielemann/kestrel-content-default", config: { types: { article: { kind: "multi", fields: { title: "text" } } } } },
  ],
  triggers: [],
});
