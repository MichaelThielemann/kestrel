import { z } from "zod";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";

export default defineModule({
  name: "persistence/in-memory",
  provides: [PERSISTENCE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakePersistence();
  },
});
