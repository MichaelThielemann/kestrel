import type { Manifest } from "@michaelthielemann/kestrel";
import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { htmlFields, uncleanedWrites, type UncleanedWrite } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import { isRecord } from "./guards.ts";
import type { Rule } from "./plugin.ts";
import { whereOf, type Finding } from "./report.ts";
import { fileForPipeline, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";
import { schemaAt } from "./ruleSchemaPattern.ts";

const ID = "validate/raw-html";
const MODULE = "validate/jsonschema";
const BEFORE_UPDATE = "from 7.0.0 on the start fails with it: add the steps before the update, 6.x runs them as well; rawHtml exists from 7.0 on and goes in with the update";
const WITH_UPDATE = "from 7.0.0 on the start fails with it: add the steps, or rawHtml, together with the update, since 6.x does not start with these steps in an atomic group";
const ONLY_FROM_7 = "together with the update, since 6.x does not start with these steps in an atomic group";

function suggestionOf({ certain, inGroup, hint }: UncleanedWrite): string {
  if (certain) return inGroup ? WITH_UPDATE : BEFORE_UPDATE;
  return inGroup ? `${hint}, ${ONLY_FROM_7}` : hint;
}

const STORES = /^(content|persistence)@/;

function withDeclaredStores(manifest: Manifest): Manifest {
  if (Number.parseInt(manifest.core.version, 10) >= 7) return manifest;
  const others = new Set(manifest.modules.filter(({ use, provides }) => use.startsWith("@michaelthielemann/kestrel-") && !provides.some((contract) => STORES.test(contract))).map(({ name }) => name));
  return {
    ...manifest,
    pipelines: manifest.pipelines.map((pipeline) => ({ ...pipeline, steps: pipeline.steps.map((step) => (others.has(step.module) ? { ...step, description: { ...step.description, storesDocument: false } } : step)) })),
  };
}

/**
 * `validate/raw-html`: a pipeline that stores a field whose schema marks HTML with `format: "html"` and does not run
 * `validate.sanitize` and `validate.check` for it, with which the start of 7.0 fails (error), and one whose steps leave
 * open whether they do (warning). A step of a Kestrel package of 6.x other than the content and persistence providers stores no entry
 * and does not declare that, so it is not judged as one that may. No fix: a field can also be stated raw with a reason.
 */
export const rawHtmlRule: Rule = {
  id: ID,
  since: "7.0.0",
  check(ctx) {
    const { manifest } = ctx.bootCheck;
    const config = moduleEntry(ctx, "validate-jsonschema")?.config;
    if (manifest === undefined || !isRecord(config) || !isRecord(config.schemas)) return [];
    const { schemas, rawHtml } = config;
    const read = Object.entries(schemas).flatMap(([target, source]): Array<[string, SchemaNode]> => {
      const { schema } = schemaAt(ctx, source);
      return isSchemaNode(schema) && !(isRecord(rawHtml) && Object.hasOwn(rawHtml, target)) ? [[target, schema]] : [];
    });
    return uncleanedWrites(htmlFields(read), withDeclaredStores(manifest)).map((write): Finding => {
      const { target, pipeline, step, certain, message, hint } = write;
      return {
        id: `${ID}:${pipeline}:${step}:${target}`,
        rule: ID,
        severity: certain ? "error" : "warning",
        tier: "boot",
        where: whereOf({ module: MODULE, pipeline, file: fileForPipeline(ctx, pipeline) }),
        message: certain ? `${MODULE}: ${message}; ${hint}` : message,
        suggestion: suggestionOf(write),
        fix: { kind: "manual" },
        docs: upgradingDocs("validate-raw-html"),
      };
    });
  },
};
