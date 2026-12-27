import { objectProperty } from "./ast.ts";
import { arrayItems, configFiles, literalText, moduleConfigObjects, positionOf, startOf } from "./configLiterals.ts";
import type { SourceRule } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";

/** The characters a `content-default` locale code may contain; the module's own `LOCALE_CODE` is the same pattern. */
export const LOCALE_CODE = /^[A-Za-z0-9_-]+$/;

/**
 * `config/locale-code`: a code in `locales` or `defaultLocale` of the `content-default` config in `kestrel.config.*`
 * outside letters, digits, `_` and `-`. 6.x refuses it only when a field is localized and otherwise boots with a
 * warning; 7.0 refuses it always. No fix: the code also names URL prefixes, `?locale=` values and, for a localized
 * field, the stored columns `<field>__<locale>`, so renaming it is a decision and a data migration.
 */
export const localeCodeRule: SourceRule = {
  id: "config/locale-code",
  needs: "source",
  since: "7.0.0",
  check(ctx) {
    const findings: Finding[] = [];
    for (const config of configFiles(ctx)) {
      for (const module of moduleConfigObjects(config.source, "content-default")) {
        const defaultLocale = objectProperty(module, "defaultLocale");
        const candidates = [
          ...arrayItems(objectProperty(module, "locales")).map((node) => ({ node, key: "locales" })),
          ...(defaultLocale === undefined ? [] : [{ node: defaultLocale, key: "defaultLocale" }]),
        ];
        for (const { node, key } of candidates) {
          const code = literalText(node);
          if (code === undefined || LOCALE_CODE.test(code)) continue;
          const { line, column } = positionOf(config.source, startOf(node));
          findings.push(
            finding(
              `config/locale-code:${config.relativePath}:${key}:${code}`,
              "config/locale-code",
              `${key} of content-default holds the locale code "${code}", which has characters outside letters, digits, "_" and "-"; 7.0 fails the boot with it also when no field is localized`,
              `rename the code, for example "de.CH" to "de-CH", and with it the URL prefixes and ?locale= values that carry it; for a localized field the stored columns <field>__<locale> carry the code too, so move their values to the new column`,
              { file: config.file, line, column, path: key },
              undefined,
              upgradingDocs("config-locale-code"),
            ),
          );
        }
      }
    }
    return findings;
  },
};
