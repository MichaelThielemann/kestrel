import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";

export default defineConfig({
  modules: [{ use: "./modules/combine.ts", config: {} }],
  triggers: [],
});
