import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [
    { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } },
    { use: "@michaelthielemann/kestrel-blobstore-s3", config: { bucket: "prod-bucket", region: "eu-west-1", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret" } },
    { use: "@michaelthielemann/kestrel-backup-blobstore", config: { file: "./data/kestrel.db", key: "kestrel-backup" } },
  ],
  triggers: [],
});
