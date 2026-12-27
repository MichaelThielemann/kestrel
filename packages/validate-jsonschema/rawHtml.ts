import type { AttachContext, ModuleWarningInput } from "@michaelthielemann/kestrel/defineModule";
import type { Validator } from "./impl.ts";
import { fieldText, uncleanedWrites, type HtmlField, type UncleanedWrite } from "./writes.ts";

function statedWarning(html: HtmlField, reason: string, writes: readonly UncleanedWrite[]): ModuleWarningInput {
  const names = [...new Set(writes.map(({ pipeline }) => `"${pipeline}"`))];
  const states = `rawHtml states that ${fieldText(html)} may store HTML as it was sent (reason: ${reason})`;
  const removal = `remove "${html.target}" from rawHtml`;
  if (names.length === 0)
    return { check: "raw-html", message: `${states}, but every pipeline that stores it cleans it`, hint: removal };
  return {
    check: "raw-html",
    message: `${states}; ${names.join(", ")} ${names.length === 1 ? "stores" : "store"} it without checking and cleaning it, so a script in it runs wherever the site outputs the field as HTML`,
    hint: `clean or escape the HTML where the site outputs it, or ${removal} and run validate.check:${html.target}, validate.sanitize:${html.target} and validate.check:${html.target} before the write in ${names.length === 1 ? "this pipeline" : "these pipelines"}`,
  };
}

/**
 * Stops the boot when a pipeline stores a field marked as HTML and certainly does not check and clean it, unless `rawHtml` states
 * the field; reports the pipelines that leave it open (`html-not-cleaned`) and every stated field (`raw-html`).
 */
export function checkHtmlWrites(validator: Pick<Validator, "htmlFields" | "rawHtml">, kestrel: AttachContext): void {
  const { htmlFields, rawHtml } = validator;
  const found = uncleanedWrites(htmlFields, kestrel.describe());
  for (const html of htmlFields) {
    const reason = Object.hasOwn(rawHtml, html.target) ? rawHtml[html.target] : undefined;
    if (reason !== undefined)
      kestrel.warn?.(
        statedWarning(
          html,
          reason,
          found.filter(({ target }) => target === html.target),
        ),
      );
  }
  const open = found.filter(({ target }) => !Object.hasOwn(rawHtml, target));
  for (const { certain, message, hint, pipeline } of open)
    if (!certain) kestrel.warn?.({ check: "html-not-cleaned", message, hint, pipeline });
  const refused = open.filter(({ certain }) => certain);
  if (refused.length > 0)
    throw new Error(refused.map(({ message, hint }) => `validate/jsonschema: ${message}; ${hint}`).join("\n"));
}
