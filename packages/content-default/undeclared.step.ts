import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Completeness } from "@michaelthielemann/kestrel-contracts/completeness";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import {
  declaredCut,
  DROP_UNDECLARED_STEP,
  unreadReport,
  unreadSentence,
  VALUE_TOO_LARGE,
  type EntryRef,
} from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import type { ContentReason } from "./reasons.ts";
import { localeOf } from "./request.ts";

interface Instance {
  model(): ContentModel;
  completeness?: Completeness;
  logger: Logger;
}

function entryOf(type: string, document: Readonly<Record<string, unknown>>, read: string | undefined): EntryRef {
  const locale = typeof document._locale === "string" ? document._locale : read;
  return {
    type,
    ...(typeof document.id === "string" ? { id: document.id } : {}),
    ...(locale === undefined ? {} : { locale }),
  };
}

/**
 * The step `content.dropUndeclared:<type>`: leaves out of the result, one document or a `{ items }` list, what the
 * site no longer declares. A document with a value too large to be read for that is not found, and a list goes without it;
 * both are logged with cause and fix.
 */
export function dropUndeclaredStep(content: Instance) {
  const report = unreadReport(content.logger, "content/default");
  return stepFactory((type: string) => {
    if (!Object.hasOwn(content.model().types, type))
      throw new KestrelBootError(
        "content/default",
        `${DROP_UNDECLARED_STEP}:${type}: the content model has no type "${type}"`,
        "step-argument",
      );
    const cut = declaredCut(content.completeness, type);
    return async (ctx: Context) => {
      const { result } = ctx;
      if (!isRecord(result)) return ok(ctx);
      const locale = localeOf(ctx).locale ?? content.model().defaultLocale;
      if (Array.isArray(result.items) && !Object.hasOwn(result, "id")) {
        const items = result.items.flatMap((item: unknown) => {
          if (!isRecord(item)) return [item];
          const {
            document,
            unread: [unread],
          } = cut(item);
          if (unread === undefined) return [document];
          report(entryOf(type, item, locale), unread, item.updatedAt);
          return [];
        });
        return ok({ ...ctx, result: { ...result, items } });
      }
      const {
        document,
        unread: [unread],
      } = cut(result);
      if (unread === undefined) return ok({ ...ctx, result: document });
      const entry = entryOf(type, result, locale);
      report(entry, unread, result.updatedAt);
      return ctx.fail(
        failure("NOT_FOUND", `content/default: ${unreadSentence(entry, unread)}`, {
          details: { reason: VALUE_TOO_LARGE satisfies ContentReason, ...entry, field: unread.field },
        }),
      );
    };
  });
}

/** What `content.dropUndeclared` does for `type` and why it answers 404, for its description. */
export function dropUndeclaredTexts(type: string): { summary: string; refusal: string } {
  return {
    summary: `Leave out of the ${type} result, one document or each item of a list, what the schemas of its json fields no longer declare: blocks of a type that is gone, and members taken out of a block, a row or a slot. For what visitors read, never for a read somebody edits from: a save would delete what it left out`,
    refusal: `a value of the document is too large to look for such parts (\`details.reason\` \`${VALUE_TOO_LARGE}\`, with \`type\`, \`id\` and \`field\`); a list goes without the document`,
  };
}
