import { z } from "zod";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { createBlobstoreFilesystem } from "./impl.ts";

export const configSchema = z
  .object({
    root: z.string().min(1),
    privatePrefixes: z.array(z.string().min(1)).default([]).describe("Key prefixes whose files and new directories are created for their owner only, such as those of a replica, a backup or a transfer, which hold the database or accounts; a web server that serves the root must not need them"),
  })
  .strict();

export default defineModule({
  name: "blobstore/filesystem",
  provides: [BLOBSTORE],
  requires: [],
  configSchema,

  async setup(config): Promise<Blobstore> {
    return createBlobstoreFilesystem(config);
  },
});
