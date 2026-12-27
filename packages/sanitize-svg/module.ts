import { z } from "zod";
import type { Context, UploadedFile } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { ok } from "@michaelthielemann/kestrel/result";
import {
  NOTES_CORRECTIONS,
  noteCorrections,
  pointerTo,
  unmergedCorrections,
  type CorrectedAt,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { markupFailure, MarkupRefused } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { verifiedMediaType } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";
import { cleanSvg, DEFAULT_MAX_BYTES, isSvg } from "./impl.ts";
import { SvgRefused } from "./refusal.ts";

export { SVG_REASONS, type SvgReason } from "./reasons.ts";

export const configSchema = z
  .object({
    maxBytes: z.number().int().positive().default(DEFAULT_MAX_BYTES),
  })
  .strict();

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export default defineModule({
  name: "sanitize/svg",
  provides: [],
  requires: [],
  configSchema,

  async setup(config) {
    return config;
  },

  attach: (_config, kestrel) => {
    for (const warning of unmergedCorrections(kestrel.describe(), "sanitize/svg")) kestrel.warn?.(warning);
  },

  steps: (config) => ({
    svg: async (ctx: Context) => {
      const files: UploadedFile[] = [];
      const corrected: CorrectedAt[] = [];
      for (const [n, file] of ctx.files.entries()) {
        if (!isSvg(file.contentType) && !isSvg(verifiedMediaType(file.contentType, file.data))) {
          files.push(file);
          continue;
        }
        if (file.data.byteLength > config.maxBytes)
          return ctx.fail("PAYLOAD_TOO_LARGE", `svg exceeds ${config.maxBytes} bytes`);
        if (n > 0) await nextTurn();
        let cleaned: ReturnType<typeof cleanSvg>;
        try {
          cleaned = cleanSvg(new TextDecoder("utf-8").decode(file.data), config.maxBytes);
        } catch (err) {
          const place = { field: file.field, path: pointerTo("files", n) };
          if (err instanceof SvgRefused)
            return ctx.fail({ ...err.failure, details: { ...err.failure.details, ...place } });
          if (err instanceof MarkupRefused)
            return ctx.fail(
              markupFailure(
                `sanitize/svg: the SVG file at ${place.path} was not stored`,
                err.reason,
                place,
                "ungroup the drawing, or export it again",
              ),
            );
          return ctx.fail("VALIDATION", `invalid svg: ${err instanceof Error ? err.message : String(err)}`);
        }
        files.push({ ...file, data: new TextEncoder().encode(cleaned.svg), contentType: "image/svg+xml" });
        if (cleaned.removed.length > 0)
          corrected.push({
            path: pointerTo("files", n),
            changes: ["disallowed-markup"],
            markup: cleaned.removed,
            sent: { field: "file" },
          });
      }
      return ok({ ...noteCorrections(ctx, corrected), files });
    },
  }),

  describe: () => ({
    svg: {
      effect: "none",
      summary:
        "Sanitize uploaded SVG files, also SVG content declared as another image type (scripts, handlers, external references removed)",
      reads: ["files"],
      writes: ["files", NOTES_CORRECTIONS],
      errors: {
        413: "svg too large, or its styles once they are copied to the elements (`details.reason` `copied-styles-too-large`)",
        400: "invalid svg, or one whose style holds too many rules or whose elements nest too deep (`details.reason` `style-too-complex`, `markup-too-deep`)",
      },
    },
  }),
});
