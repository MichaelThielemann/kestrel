import "@michaelthielemann/kestrel-contracts/authn";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import { defineModule, type JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { configSchema } from "./config.ts";
import { createTransferDefault, type TransferDefault } from "./impl.ts";

export { configSchema } from "./config.ts";

const PART = /^(0|[1-9][0-9]{0,8})$/;

function userOf(ctx: Context, step: string): string {
  if (!ctx.identity) throw new Error(`transfer.${step}: no identity on the context (boot's dataflow check proves a preceding step sets it)`);
  return ctx.identity.id;
}

const REFUSAL: JsonSchema = {
  type: ["object", "null"],
  properties: { reason: { type: "string" }, message: { type: "string" }, member: { type: "string" }, line: { type: "integer" }, limit: { type: "string" } },
  required: ["reason", "message"],
};

const JOB: JsonSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    phase: { type: "string", enum: ["uploading", "uploaded", "staging", "staged", "failed"] },
    size: { type: "integer" },
    received: { type: "integer" },
    parts: { type: "integer" },
    createdAt: { type: "integer" },
    expiresAt: { type: "integer" },
    failure: REFUSAL,
    manifest: { type: ["object", "null"] },
    counts: {
      type: ["object", "null"],
      properties: { content: { type: "object", additionalProperties: { type: "integer" } }, media: { type: "integer" }, framing: { type: "integer" }, users: { type: "integer" } },
    },
  },
  required: ["id", "phase", "size", "received", "parts", "createdAt", "expiresAt", "failure", "manifest", "counts"],
};

export default defineModule({
  name: "transfer/default",
  provides: [],
  requires: [PERSISTENCE, BLOBSTORE],
  configSchema,

  async setup(config, deps): Promise<TransferDefault> {
    return createTransferDefault(config, { db: deps.get(PERSISTENCE), blobs: deps.get(BLOBSTORE) });
  },

  steps: (transfer) => ({
    createUpload: async (ctx: Context) => {
      const size = ctx.body.size;
      const sha256 = ctx.body.sha256;
      if (typeof size !== "number" || typeof sha256 !== "string") return ctx.fail("VALIDATION", "transfer.createUpload: size (bytes) and sha256 are required");
      const created = await transfer.createUpload(userOf(ctx, "createUpload"), size, sha256);
      if (isErr(created)) return ctx.fail(created.error);
      return ok({ ...ctx, result: created.value });
    },

    uploadPart: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const part = first(ctx.payload.part);
      if (part === undefined || !PART.test(part)) return ctx.fail("VALIDATION", "transfer.uploadPart: part must be the number of the part, starting at 0");
      const [file, ...more] = ctx.files;
      if (file === undefined || more.length > 0) return ctx.fail("VALIDATION", "transfer.uploadPart takes exactly one file per part");
      const appended = await transfer.appendPart(ctx.params.id, userOf(ctx, "uploadPart"), Number(part), file.data);
      if (isErr(appended)) return ctx.fail(appended.error);
      return ok({ ...ctx, result: appended.value });
    },

    stage: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const staged = await transfer.stage(ctx.params.id, userOf(ctx, "stage"));
      if (isErr(staged)) return ctx.fail(staged.error);
      return ok({ ...ctx, result: staged.value });
    },

    job: async (ctx: Context) => {
      if (!ctx.params.id) return ctx.fail("VALIDATION", "missing id");
      const found = await transfer.job(ctx.params.id);
      if (isErr(found)) return ctx.fail(found.error);
      if (found.value === null) return ctx.fail("NOT_FOUND", "transfer/default: no such job");
      return ok({ ...ctx, result: found.value });
    },

    sweep: async (ctx: Context) => {
      const swept = await transfer.sweep();
      if (isErr(swept)) return ctx.fail(swept.error);
      return ok({ ...ctx, result: swept.value });
    },
  }),

  describe: () => ({
    createUpload: {
      summary: "Open an upload of a transfer file for the caller: its total size in bytes and its SHA-256; the parts follow with transfer.uploadPart",
      reads: ["identity", "body"],
      writes: ["result"],
      input: { type: "object", properties: { size: { type: "integer", minimum: 1 }, sha256: { type: "string", pattern: "^[0-9a-f]{64}$" } }, required: ["size", "sha256"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing or malformed size or sha256", 409: "the caller has maxOpenUploads uploads open", 413: "the size exceeds maxArchiveBytes" },
    },
    uploadPart: {
      summary: "Append part number `part` (from 0, in order, one file per part) to the caller's upload params.id; the part that completes the declared size checks the whole file against its SHA-256",
      reads: ["params.id", "identity", "payload", "files"],
      writes: ["result"],
      multipart: true,
      input: { type: "object", properties: { part: { type: "string", pattern: "^(0|[1-9][0-9]{0,8})$" } }, required: ["part"], additionalProperties: false },
      output: JOB,
      errors: { 400: "missing id or part, not exactly one file, an empty part, or a file that fails its SHA-256 (the upload is then failed)", 404: "no upload params.id of the caller", 409: "a part out of order, or an upload that takes no more parts", 413: "the part goes past the declared size" },
    },
    stage: {
      summary: "Read the caller's complete upload params.id as a transfer file (ZIP archive or JSON) with every safety check of the format and stage one entry per document locale, media item, framing and user; a refused file fails the job and names the reason",
      reads: ["params.id", "identity"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "the file is refused: details.reason names why (archive, format, format-version, invalid-entry, duplicate-id, checksum, limit)", 404: "no upload params.id of the caller", 409: "the upload is not complete or is staged already", 415: "the file is neither a ZIP archive nor JSON" },
    },
    job: {
      summary: "A transfer job: its phase, sizes, the manifest of a staged file and its counts per area, or why it failed",
      reads: ["params.id"],
      writes: ["result"],
      output: JOB,
      errors: { 400: "missing id", 404: "no such job" },
    },
    sweep: {
      summary: "Remove uploads older than uploadTtlSeconds and staged jobs older than jobRetentionDays, with their parts and staged files; at most 100 per run",
      reads: [],
      writes: ["result"],
      output: { type: "object", properties: { removed: { type: "integer" } }, required: ["removed"] },
    },
  }),
});
