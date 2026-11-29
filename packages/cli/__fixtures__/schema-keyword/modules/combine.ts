import { z } from "zod";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { ok } from "@michaelthielemann/kestrel/result";

export default defineModule({
  name: "combine/local",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ merge: async (ctx: Context) => ok({ ...ctx, result: { merged: true } }) }),
  describe: () => ({
    merge: {
      summary: "merges two documents",
      reads: [],
      writes: ["result"],
      input: { type: "object", properties: { left: { type: "object" } }, required: ["left"], allOf: [{ required: ["left"] }], additionalProperties: false },
      output: { type: "object", properties: { merged: { type: "boolean" } }, required: ["merged"] },
    },
  }),
});
