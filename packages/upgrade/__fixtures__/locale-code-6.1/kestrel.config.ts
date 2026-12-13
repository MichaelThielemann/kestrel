import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } },
    {
      use: "@michaelthielemann/kestrel-content-default",
      config: {
        locales: ["de.CH", "en"],
        defaultLocale: "en",
        types: {
          pages: {
            kind: "multi",
            fields: {
              title: { type: "text", required: true },
            },
          },
        },
      },
    },
  ],
  triggers: [],
});
