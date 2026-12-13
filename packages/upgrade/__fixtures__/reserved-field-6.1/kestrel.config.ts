import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } },
    {
      use: "@michaelthielemann/kestrel-content-default",
      config: {
        types: {
          articles: {
            kind: "multi",
            fields: {
              title: { type: "text", required: true },
              sortable: { type: "boolean" },
              filter: { type: "text" },
            },
          },
        },
      },
    },
  ],
  triggers: [],
});
