import { z } from "zod";
import { BLOBSTORE, type Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { createBlobstoreFilesystem } from "./impl.ts";

function canStartAKey(prefix: string): boolean {
  const folders = prefix.split("/").slice(0, -1);
  return !/[\\\0]/.test(prefix) && folders.every((folder) => folder !== "" && folder !== "." && folder !== "..");
}

const privatePrefix = z
  .string()
  .min(1)
  .refine(canStartAKey, {
    error: (issue) =>
      `no key starts with ${JSON.stringify(issue.input)}, since a key separates folders with "/", does not begin with it and holds no empty, "." or ".." folder, so no file would be private; write it like "replica/"`,
  });

export const configSchema = z
  .object({
    root: z.string().min(1),
    privatePrefixes: z
      .array(privatePrefix)
      .default([])
      .describe(
        "Key prefixes whose files and new directories are created for their owner only, such as those of a replica, a backup or a transfer, which hold the database or accounts; a web server that serves the root must not need them",
      ),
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
