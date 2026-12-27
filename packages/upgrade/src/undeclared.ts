import { DatabaseSync } from "node:sqlite";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { printable, silentLogger } from "@michaelthielemann/kestrel/logger";
import { matches } from "@michaelthielemann/kestrel-authz-roles/impl";
import type { UndeclaredPart } from "@michaelthielemann/kestrel-contracts/completeness";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { valueAtPointer } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { DROP_UNDECLARED_STEP } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import { createValidator, SIZE_LIMITS, type Validator } from "@michaelthielemann/kestrel-validate-jsonschema/impl";
import { IDENTIFIER, existingColumns } from "./dataColumns.ts";
import { contentDefaultModel } from "./dataColumnType.ts";
import { errorText, isRecord } from "./guards.ts";
import { byToken, type ModuleEntry } from "./moduleEntries.ts";
import type { DataContentModel, HostProblem, UpgradePlugin } from "./plugin.ts";
import type { Finding, Severity } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { loadModuleConfigs } from "./storages.ts";

const RULE = "data/undeclared-content";
const TRASH = "content_trash";
const SHOWN = 10;
const LONGEST_NAME = 60;
const ALL = Number.MAX_SAFE_INTEGER;

interface StoredValue {
  entry: string;
  place: string;
  value: unknown;
}

interface FieldCount {
  parts: number;
  unhidden: number;
  names: Map<string, number>;
  entries: string[];
  unread: string[];
  fixes: Set<string>;
}

const quoted = (name: string): string =>
  JSON.stringify(printable(name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME)}…` : name));
const listed = (items: readonly string[], isComplete: boolean): string => {
  const shown = isComplete ? items : items.slice(0, SHOWN);
  return `${shown.join(", ")}${items.length > shown.length ? `, and ${items.length - shown.length} more, which kestrel upgrade data --all names` : ""}`;
};

function typeAround(value: unknown, path: string): string | undefined {
  const keys = path.split("/");
  for (let end = keys.length - 1; end > 0; end -= 1) {
    const node = valueAtPointer(value, keys.slice(0, end).join("/"));
    if (isRecord(node) && typeof node.type === "string") return node.type;
  }
  return undefined;
}

function nameOf(value: unknown, { path, kind, name }: UndeclaredPart): string {
  if (kind === "type") return `type ${quoted(name)}`;
  const type = typeAround(value, path);
  return type === undefined ? quoted(name) : `${quoted(name)} of ${quoted(type)}`;
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function* storedIn(db: DatabaseSync, table: string, columns: readonly string[]): Generator<StoredValue> {
  for (const column of columns) {
    for (const row of db
      .prepare(`SELECT id, "${column}" AS value FROM "${table}" WHERE typeof("${column}") = 'text' ORDER BY id`)
      .iterate()) {
      const { id, value } = boundaryCast<{ id: unknown; value: string }>(row, "host");
      yield { entry: String(id), place: column, value: parsed(value) };
    }
  }
}

function* trashedIn(db: DatabaseSync, type: string, field: string): Generator<StoredValue> {
  for (const row of db
    .prepare(`SELECT documentId, locale, fields FROM "${TRASH}" WHERE type = ? ORDER BY documentId, locale, id`)
    .iterate(type)) {
    const { documentId, locale, fields } = boundaryCast<{ documentId: unknown; locale: unknown; fields: string }>(
      row,
      "host",
    );
    const kept = parsed(fields);
    if (isRecord(kept) && kept[field] !== undefined)
      yield {
        entry: String(documentId),
        place: typeof locale === "string" ? `${field} in ${locale}` : field,
        value: kept[field],
      };
  }
}

function countOf(values: Iterable<StoredValue>, target: string, validator: Validator): FieldCount {
  const count: FieldCount = { parts: 0, unhidden: 0, names: new Map(), entries: [], unread: [], fixes: new Set() };
  for (const { entry, place, value } of values) {
    const found = validator.undeclared(target, value, ALL);
    if ("unread" in found) {
      count.unread.push(printable(`${entry} (${place}: ${found.unread.cause})`));
      count.fixes.add(found.unread.fix);
      continue;
    }
    if (found.total === 0) continue;
    count.parts += found.total;
    count.unhidden += found.unhidden;
    count.entries.push(printable(`${entry} (${place})`));
    for (const part of found.places) {
      const name = nameOf(value, part);
      count.names.set(name, (count.names.get(name) ?? 0) + 1);
    }
  }
  return count;
}

function finding(id: string, target: string, severity: Severity, message: string, suggestion: string): Finding {
  return {
    id: `${RULE}:${id}`,
    rule: RULE,
    severity,
    tier: "data",
    where: { path: target },
    message,
    suggestion,
    fix: { kind: "none" },
    docs: upgradingDocs("data-undeclared-content"),
  };
}

function findingsOf(
  target: string,
  isTrash: boolean,
  { parts, unhidden, names, entries, unread, fixes }: FieldCount,
  isComplete: boolean,
): Finding[] {
  const [id, whose] = isTrash ? [`${target}:trash`, `"${target}" in the trash`] : [target, `"${target}"`];
  const counted = [...names].sort(([, a], [, b]) => b - a).map(([name, count]) => `${name} (${count})`);
  const shown =
    unhidden === 0
      ? ""
      : `. ${unhidden} block(s) are hidden only by the member "hidden" among them: they become visible to visitors once their entry is saved without it`;
  const again =
    "declare a name again that was taken out or changed by mistake, then run kestrel upgrade data on a new copy, which names the HTML under it that was never cleaned (data/unclean-html)";
  const todo = isTrash
    ? `nothing has to be done: an entry that is brought back keeps them; ${again}`
    : unhidden === 0
      ? `nothing has to be done: the parts stay stored, and saving an entry asks before it deletes them; ${again}`
      : `delete each of these hidden blocks or declare "hidden" for its type before its entry is saved; ${again}. The other parts stay stored, and saving an entry asks before it deletes them`;
  return [
    ...(parts === 0
      ? []
      : [
          finding(
            id,
            target,
            "info",
            `${parts} part(s) of ${entries.length} stored value(s) of ${whose} are no longer declared: ${listed(counted, isComplete)}; in ${listed(entries, isComplete)}${shown}`,
            todo,
          ),
        ]),
    ...(unread.length === 0
      ? []
      : [
          finding(
            `${id}:unread`,
            target,
            isTrash ? "info" : "warning",
            `${unread.length} stored value(s) of ${whose} are too large to look for parts that are no longer declared, so a read with ${DROP_UNDECLARED_STEP}:${target.split(".")[0] ?? target} does not deliver their entry${isTrash ? " when it is brought back" : ""}: ${listed(unread, isComplete)}`,
            [...fixes].join("; "),
          ),
        ]),
  ];
}

/**
 * `data/undeclared-content`: the parts of stored `json` values that the schemas of the `validate-jsonschema` config do
 * not declare, such as blocks of a type the site no longer has, counted per field by the name of the type or member. They
 * stay stored, so each count is an `info` finding, naming the ten most frequent names and the first ten values, or every
 * one with `isComplete`; it says separately how many hidden blocks lose the mark that hides them with these parts. The
 * entries in the trash are counted on their own. Values too large to be looked into are a finding of their own, a
 * `warning` outside the trash, because their entry is not delivered.
 */
export async function undeclaredContentFindings(
  file: string,
  root: string,
  config: unknown,
  model: DataContentModel | undefined,
  isComplete = false,
): Promise<Finding[]> {
  const { schemas, maxDepth, maxNodes } = isRecord(config) ? config : {};
  const limits = {
    maxDepth: typeof maxDepth === "number" ? maxDepth : SIZE_LIMITS.maxDepth,
    maxNodes: typeof maxNodes === "number" ? maxNodes : SIZE_LIMITS.maxNodes,
  };
  const findings: Finding[] = [];
  const keepsTrash = existingColumns(file, TRASH)?.has("fields") === true;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const [target, source] of Object.entries(isRecord(schemas) ? schemas : {})) {
      const [type = "", field = ""] = target.split(".");
      const declared = model?.types[type]?.fields[field];
      if (declared === undefined || (declared.type !== undefined && declared.type !== "json")) continue;
      const existing = existingColumns(file, type);
      const columns = (
        declared.localized === true ? (model?.locales ?? []).map((locale) => localizedColumn(field, locale)) : [field]
      ).filter((column) => IDENTIFIER.test(column) && existing?.has("id") === true && existing.has(column));
      if (columns.length === 0 && !keepsTrash) continue;
      try {
        const validator = await createValidator(
          { ...limits, schemas: { [target]: boundaryCast<string | Record<string, unknown>>(source, "json") } },
          root,
          silentLogger,
        );
        findings.push(
          ...findingsOf(target, false, countOf(storedIn(db, type, columns), target, validator), isComplete),
        );
        if (keepsTrash)
          findings.push(
            ...findingsOf(target, true, countOf(trashedIn(db, type, field), target, validator), isComplete),
          );
      } catch (thrown) {
        findings.push(
          finding(
            `${target}:unchecked`,
            target,
            "warning",
            `the content of "${target}" was not searched for parts that are no longer declared, because its schema cannot be used: ${errorText(thrown)}`,
            "correct the schema, then run the command again",
          ),
        );
      }
    }
  } finally {
    db.close();
  }
  return findings;
}

const findingsWith = (configs: ReadonlyMap<string, unknown>, root: string, file: string): Promise<Finding[]> =>
  undeclaredContentFindings(
    file,
    root,
    configs.get("validate-jsonschema"),
    contentDefaultModel(configs.get("content-default")),
  );

/** The findings of {@link undeclaredContentFindings} for the database `file` and the `modules` of a loaded project config, with the paths of its schema files below `root`. */
export function undeclaredContentOf(modules: readonly ModuleEntry[], root: string, file: string): Promise<Finding[]> {
  return findingsWith(byToken(modules), root, file);
}

/** The findings of {@link undeclaredContentFindings} for the database `file` and the project at `root`, whose config `plugin` loads where there is no `kestrel.config.ts`. Throws when it does not load. */
export async function undeclaredContentIn(
  root: string,
  plugin: UpgradePlugin | undefined,
  file: string,
): Promise<Finding[]> {
  const { configs, problem } = await loadModuleConfigs(root, plugin);
  if (problem !== undefined) throw new Error(problem);
  return findingsWith(configs, root, file);
}

const READ = /^(?:content\.(?:get|list)|site\.resolve):/;
const REQUIRE = "authz.require:";
const SIGNED_IN: ReadonlySet<string> = new Set(["authn.requireUser", "authz.requireRole"]);

interface WiredPipelines {
  pipelines: ReadonlyArray<{ name: string; steps: ReadonlyArray<{ spec: string }> }>;
  triggers: { http: ReadonlyArray<{ pipeline: string }> };
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

function hasReader(authz: unknown, type: string, specs: readonly string[]): boolean {
  const required = specs.flatMap((spec) => (spec.startsWith(REQUIRE) ? [spec.slice(REQUIRE.length)] : []));
  if (required.some((permission) => permission.startsWith(`${type}.`) && permission !== `${type}.read`)) return false;
  if (!isRecord(authz) || !isRecord(authz.roles)) return true;
  const callers = [
    ...Object.values(authz.roles).map(strings),
    ...(specs.some((spec) => SIGNED_IN.has(spec)) ? [] : [strings(authz.anonymous)]),
  ];
  const edits = (granted: string): boolean =>
    granted === "*" || (granted.startsWith(`${type}.`) && granted !== `${type}.read`);
  return callers.some(
    (grants) =>
      required.every((permission) => grants.some((granted) => matches(granted, permission))) && !grants.some(edits),
  );
}

/**
 * One `undeclared-content-delivered` warning for each read of a type in a pipeline an HTTP trigger reaches, when a schema
 * of the `validate-jsonschema` config judges a field of the type, `content.dropUndeclared:<type>` does not run after the
 * read, and somebody who only reads gets through: the pipeline requires no permission of the type beyond `<type>.read`, and a
 * role of the `authz-roles` config, or `anonymous`, that passes it has no other one for the type. A sign-in or a permission
 * for something else makes nobody an editor.
 */
export function undeclaredReadProblems(modules: readonly ModuleEntry[], manifest: WiredPipelines): HostProblem[] {
  const configs = byToken(modules);
  const validation = configs.get("validate-jsonschema");
  const fields = new Map<string, string[]>();
  for (const target of Object.keys(isRecord(validation) && isRecord(validation.schemas) ? validation.schemas : {})) {
    const [type = "", field = ""] = target.split(".");
    fields.set(type, [...(fields.get(type) ?? []), field]);
  }
  const reached = new Set(manifest.triggers.http.map(({ pipeline }) => pipeline));
  return manifest.pipelines.flatMap(({ name, steps }) => {
    if (!reached.has(name)) return [];
    const specs = steps.map(({ spec }) => spec);
    return specs.flatMap((spec, index): HostProblem[] => {
      if (!READ.test(spec)) return [];
      const read = spec.slice(0, spec.indexOf(":"));
      const type = parseStepArgument(spec.slice(read.length + 1)).target;
      const judged = fields.get(type);
      const step = `${DROP_UNDECLARED_STEP}:${type}`;
      if (judged === undefined || specs.includes(step, index) || !hasReader(configs.get("authz-roles"), type, specs))
        return [];
      return [
        {
          code: "undeclared-content-delivered",
          severity: "warning",
          owner: "kestrel",
          pipeline: name,
          reason: `${read}:${type} hands out stored parts of ${judged.map((field) => `"${field}"`).join(", ")} that the site no longer declares, because ${step} does not run after it`,
          hint: `add ${step} after ${read}:${type}, before site.resolveLinks; for a pipeline somebody edits from, require a permission of the type beyond reading, such as ${type}.write, with authz.require instead`,
        },
      ];
    });
  });
}
