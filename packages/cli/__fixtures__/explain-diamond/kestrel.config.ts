import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/app.db" } },
    { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
    { use: "@michaelthielemann/kestrel-events-queue", config: {} },
    { use: "./modules/things.ts", config: {} },
  ],
  triggers: [
    { http: "POST /things", pipeline: "origin" },
    { event: "fan.out", pipeline: "left" },
    { event: "fan.out", pipeline: "right" },
    { event: "merge", pipeline: "right" },
    { event: "finish", pipeline: "tail" },
  ],
  http: null,
});
