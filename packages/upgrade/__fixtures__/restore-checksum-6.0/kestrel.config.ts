import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } },
    { use: "@michaelthielemann/kestrel-replication-sqlite", config: {} },
    { use: "@michaelthielemann/kestrel-backup-blobstore", config: {} },
  ],
  triggers: [],
});
