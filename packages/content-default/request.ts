import { first, type Context } from "@michaelthielemann/kestrel/context";

/** The fields a request writes: its payload without `locale` and without what only the query carries. */
export function payloadOf(ctx: Context): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx.payload)) {
    if (key === "locale") continue;
    const queryOnly = Object.hasOwn(ctx.query, key) && !Object.hasOwn(ctx.body, key) && ctx.query[key] === value;
    if (!queryOnly) data[key] = value;
  }
  return data;
}

/** The locale a request names, in its route or its payload. */
export function localeOf(ctx: Context, fixed: Record<string, unknown> = {}): { locale?: string; fallback?: boolean } {
  const locale = ctx.params.locale ?? first(ctx.payload.locale);
  const options: { locale?: string; fallback?: boolean } = {};
  if (locale !== undefined) options.locale = locale;
  if (fixed.fallback === true) options.fallback = true;
  return options;
}
