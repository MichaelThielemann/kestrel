import { defineConfig } from "@michaelthielemann/kestrel/defineConfig";
import { origin } from "./lib/origin.ts";

const { KESTREL_FIXTURE_DESTRUCTURED } = process.env;
const bracket = process.env["KESTREL_FIXTURE_BRACKET"];
const spread = process.env.KESTREL_FIXTURE_SPREAD;
const present = process.env.KESTREL_FIXTURE_SET;
const port = KESTREL_FIXTURE_DESTRUCTURED === undefined ? 4000 : Number(KESTREL_FIXTURE_DESTRUCTURED);

export default defineConfig({
  modules: [{ use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: "./data/kestrel.db" } }],
  triggers: [],
  http: { port, corsOrigin: origin, ...(spread ? { host: spread } : {}), ...(bracket || present ? { trustProxy: true } : {}) },
});
