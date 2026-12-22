import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } },
    { use: "@michaelthielemann/kestrel-content-default", config: { types: { article: { kind: "multi", fields: { title: "text", summary: "text" } } } } },
  ],
  triggers: [],
});
