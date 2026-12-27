import type { ContentDocument, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { correctSentTexts, storableTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { refusedSentFields, withoutKeptCorrections } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { first, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok, type Result } from "@michaelthielemann/kestrel/result";
import { sortValues } from "./list-filter.ts";

/** The fields a request writes, in the form they are stored in: its payload without `locale` and without what only the query carries. */
export function payloadOf(ctx: Context): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx.payload)) {
    if (key === "locale") continue;
    const queryOnly = Object.hasOwn(ctx.query, key) && !Object.hasOwn(ctx.body, key) && ctx.query[key] === value;
    if (!queryOnly) data[key] = storableTexts(value);
  }
  return data;
}

/** {@link payloadOf}, or the refusal of a request that sends a field of `type` it must not change. */
export function writtenOf(
  ctx: Context,
  model: ContentModel,
  type: string,
): Result<Record<string, unknown>, KestrelError> {
  const refusal = refusedSentFields(ctx, type, Object.keys(model.types[type]?.fields ?? {}));
  return refusal === undefined ? ok(payloadOf(ctx)) : ctx.fail(refusal);
}

/** The answer of a write that stored `document` of `type`: the document, with the texts of the request that were stored in another form under `_corrected`. */
export function answered(ctx: Context, type: string, document: ContentDocument): Result<Context, KestrelError> {
  const noted = correctSentTexts(ctx, { document: ctx.params.id ?? type });
  return ok({ ...noted, result: withCorrections(withoutKeptCorrections(noted), document) });
}

/** The locale a request names, in its route or its payload. */
export function localeOf(ctx: Context, fixed: Record<string, unknown> = {}): { locale?: string; fallback?: boolean } {
  const locale = ctx.params.locale ?? first(ctx.payload.locale);
  const options: { locale?: string; fallback?: boolean } = {};
  if (locale !== undefined) options.locale = locale;
  if (fixed.fallback === true) options.fallback = true;
  return options;
}

/** The ids a request lists in `ids`, as an array or separated by commas. */
export function idsOf(ctx: Context): string[] {
  const raw: unknown = ctx.payload.ids;
  const parts = Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === "string")
    : typeof raw === "string"
      ? [raw]
      : [];
  return [
    ...new Set(
      parts
        .flatMap((id) => id.split(","))
        .map((id) => id.trim())
        .filter((id) => id !== ""),
    ),
  ];
}

interface ListOptions {
  limit?: number;
  offset?: number;
  sort?: Record<string, "asc" | "desc">;
}

/** The `expectedUpdatedAt` of a request, or a refusal when it is no version. */
export function expectedOf(ctx: Context): Result<{ expectedUpdatedAt?: number }, KestrelError> {
  const raw = ctx.query.expectedUpdatedAt;
  if (raw === undefined) return ok({});
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) return ok({ expectedUpdatedAt: raw });
  const text = first(raw);
  if (text === undefined || !/^\d+$/.test(text))
    return ctx.fail(
      "VALIDATION",
      "content/default: expectedUpdatedAt must be the updatedAt of the document as read, a non-negative integer",
    );
  return ok({ expectedUpdatedAt: Number(text) });
}

/** The page and the order a list request asks for, within the limits of the module. */
export function listOptions(
  ctx: Context,
  maxLimit: number,
  defaultLimit: number,
  sortable?: readonly string[],
): Result<ListOptions, KestrelError> {
  const options: ListOptions = { limit: defaultLimit };
  const integerParam = (key: string): Result<number | undefined, KestrelError> => {
    const raw = ctx.payload[key];
    if (raw === undefined || raw === "") return ok(undefined);
    const value = typeof raw === "number" ? raw : Number(first(raw) ?? NaN);
    if (!Number.isInteger(value)) return ctx.fail("VALIDATION", `content/default: ${key} must be an integer`);
    return ok(value);
  };
  const limit = integerParam("limit");
  if (isErr(limit)) return limit;
  if (limit.value !== undefined) {
    if (limit.value < 1) return ctx.fail("VALIDATION", "content/default: limit must be at least 1");
    if (limit.value > maxLimit) return ctx.fail("VALIDATION", `content/default: limit must not exceed ${maxLimit}`);
    options.limit = limit.value;
  }
  const offset = integerParam("offset");
  if (isErr(offset)) return offset;
  if (offset.value !== undefined) {
    if (offset.value < 0) return ctx.fail("VALIDATION", "content/default: offset must not be negative");
    options.offset = offset.value;
  }
  const sort = first(ctx.payload.sort);
  if (sort !== undefined && sort !== "") {
    if (sortable !== undefined && !sortValues(sortable).includes(sort))
      return ctx.fail("VALIDATION", `content/default: sort must be one of ${sortValues(sortable).join(", ")}`);
    const desc = sort.startsWith("-");
    options.sort = { [desc ? sort.slice(1) : sort]: desc ? "desc" : "asc" };
  }
  return ok(options);
}
