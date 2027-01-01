import { contentFieldDefinition } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import type { ContentDocument, ContentError } from "@michaelthielemann/kestrel-contracts/content";
import { ok, type Result } from "@michaelthielemann/kestrel-contracts/errors";
import { NO_LOCALE, type Instance } from "./module.ts";

export async function stored(
  revisions: Instance,
  collection: string,
  id: string,
  locale: string,
): Promise<Result<ContentDocument | null, ContentError>> {
  if (revisions.content === undefined) return ok(null);
  return revisions.content.get(
    collection,
    id,
    revisions.defaultLocale === NO_LOCALE ? {} : { locale, fallback: false },
  );
}

export function datesAsStored(
  revisions: Instance,
  collection: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const stored = { ...fields };
  for (const [name, raw] of Object.entries(revisions.content?.model().types[collection]?.fields ?? {})) {
    if (contentFieldDefinition(raw).type !== "date" || typeof stored[name] !== "string") continue;
    const checked = revisions.content?.validate(collection, { [name]: stored[name] }, "update");
    if (checked?.ok) stored[name] = checked.data[name];
  }
  return stored;
}
