import type { Manifest, PipelineStepManifest } from "@michaelthielemann/kestrel";
import { stepTargetOf } from "@michaelthielemann/kestrel-contracts/helpers/jobs.pipelines";
import { isSchemaNode, type SchemaNode } from "@michaelthielemann/kestrel-contracts/helpers/json-schema";
import { htmlFields, uncleanedWrites, type UncleanedWrite } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import { declaredFieldOf } from "./dataColumnType.ts";
import { isRecord } from "./guards.ts";
import type { Rule } from "./plugin.ts";
import { whereOf, type Finding } from "./report.ts";
import { fileForPipeline, moduleEntry, upgradingDocs } from "./ruleHelpers.ts";
import { schemaAt } from "./ruleSchemaPattern.ts";

const ID = "validate/raw-html";
const MODULE = "validate/jsonschema";
const CONTENT = "content/default";
const BEFORE_UPDATE =
  "from 7.0.0 on the start fails with it: add the steps before the update, 6.x runs them as well; rawHtml exists from 7.0 on and goes in with the update";

function suggestionOf({ certain, inGroup, takesOrigin, hint }: UncleanedWrite): string {
  if (!inGroup && !takesOrigin) return certain ? BEFORE_UPDATE : hint;
  const onlyFrom7 = `together with the update, since 6.x does not start with ${inGroup ? "these steps in an atomic group" : "an origin in these steps"}`;
  return certain
    ? `from 7.0.0 on the start fails with it: add the steps, or rawHtml, ${onlyFrom7}`
    : `${hint}, ${onlyFrom7}`;
}

const STORES = /^(content|persistence)@/;

function withHtmlTexts(step: PipelineStepManifest, types: unknown): PipelineStepManifest {
  const type = isRecord(types) ? types[stepTargetOf(step.spec) ?? ""] : undefined;
  const { input } = step.description;
  if (
    step.module !== CONTENT ||
    input === undefined ||
    !isRecord(input.properties) ||
    !isRecord(type) ||
    !isRecord(type.fields)
  )
    return step;
  const { fields } = type;
  const isHtml = (field: string): boolean =>
    declaredFieldOf(isRecord(fields[field]) ? fields[field].type : fields[field]).richtext === true;
  const properties = Object.fromEntries(
    Object.entries(input.properties).map(([field, schema]) => [
      field,
      isRecord(schema) && isHtml(field) ? { ...schema, format: "html" } : schema,
    ]),
  );
  return { ...step, description: { ...step.description, input: { ...input, properties } } };
}

function asDeclaredBy7(manifest: Manifest, types: unknown): Manifest {
  if (Number.parseInt(manifest.core.version, 10) >= 7) return manifest;
  const others = new Set(
    manifest.modules
      .filter(
        ({ use, provides }) =>
          use.startsWith("@michaelthielemann/kestrel-") && !provides.some((contract) => STORES.test(contract)),
      )
      .map(({ name }) => name),
  );
  return {
    ...manifest,
    pipelines: manifest.pipelines.map((pipeline) => ({
      ...pipeline,
      steps: pipeline.steps.map((step) =>
        others.has(step.module)
          ? { ...step, description: { ...step.description, storesDocument: false } }
          : withHtmlTexts(step, types),
      ),
    })),
  };
}

/**
 * `validate/raw-html`: a pipeline that stores a field whose schema marks HTML with `format: "html"` and does not run
 * `validate.sanitize` and `validate.check` for it, with which the start of 7.0 fails (error), and one whose steps leave
 * open whether they do (warning). A step of a Kestrel package of 6.x other than the content and persistence providers stores
 * no entry and does not declare that, so it is not judged as one that may. Which text holds HTML is not declared in 6.x
 * either and is read from the model of `content-default`. No fix: a field can also be stated raw with a reason.
 */
export const rawHtmlRule: Rule = {
  id: ID,
  since: "7.0.0",
  check(ctx) {
    const { manifest } = ctx.bootCheck;
    const config = moduleEntry(ctx, "validate-jsonschema")?.config;
    if (manifest === undefined || !isRecord(config) || !isRecord(config.schemas)) return [];
    const { schemas, rawHtml } = config;
    const content = moduleEntry(ctx, "content-default")?.config;
    const contentTypes = isRecord(content) ? content.types : undefined;
    const read = Object.entries(schemas).flatMap(([target, source]): Array<[string, SchemaNode]> => {
      const { schema } = schemaAt(ctx, source);
      return isSchemaNode(schema) && !(isRecord(rawHtml) && Object.hasOwn(rawHtml, target)) ? [[target, schema]] : [];
    });
    return uncleanedWrites(htmlFields(read), asDeclaredBy7(manifest, contentTypes)).map((write): Finding => {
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
