import { findAll, isAstNode, parseTs, span, type AstNode } from "./ast.ts";
import type { SourceRule, SourceRuleContext } from "./plugin.ts";
import type { Edit } from "./report.ts";
import { projectSourceFiles } from "./projectFiles.ts";
import { finding, upgradingDocs } from "./ruleHelpers.ts";
const DESCRIPTION_DROPPING = new Set([
  "strict",
  "passthrough",
  "strip",
  "catchall",
  "extend",
  "merge",
  "partial",
  "required",
  "pick",
  "omit",
  "safeExtend",
  "or",
  "and",
  "extract",
  "exclude",
  "rest",
]);
const WRAPPERS = new Set([
  "optional",
  "default",
  "prefault",
  "nullable",
  "nullish",
  "array",
  "catch",
  "readonly",
  "nonoptional",
  "exactOptional",
  "pipe",
  "transform",
]);
const ZOD_IMPORT = /["']zod["']/;

function importedName(specifier: AstNode): string | undefined {
  const imported = specifier.imported;
  if (!isAstNode(imported)) return undefined;
  if (imported.type === "Identifier" && typeof imported.name === "string") return imported.name;
  return imported.type === "StringLiteral" && typeof imported.value === "string" ? imported.value : undefined;
}

function zodNamespaces(root: AstNode): Set<string> {
  const names = new Set<string>();
  for (const decl of findAll(root, "ImportDeclaration")) {
    if (decl.importKind === "type" || !isAstNode(decl.source) || decl.source.value !== "zod") continue;
    const specifiers: unknown[] = Array.isArray(decl.specifiers) ? decl.specifiers : [];
    for (const specifier of specifiers) {
      if (
        !isAstNode(specifier) ||
        specifier.importKind === "type" ||
        !isAstNode(specifier.local) ||
        typeof specifier.local.name !== "string"
      )
        continue;
      const isNamespace = specifier.type === "ImportNamespaceSpecifier" || specifier.type === "ImportDefaultSpecifier";
      if (isNamespace || (specifier.type === "ImportSpecifier" && importedName(specifier) === "z"))
        names.add(specifier.local.name);
    }
  }
  return names;
}

interface MemberCall {
  call: AstNode;
  object: AstNode;
  property: AstNode;
  name: string;
  args: AstNode[];
}

function memberCall(node: AstNode): MemberCall | undefined {
  if (node.type !== "CallExpression") return undefined;
  const callee = node.callee;
  if (!isAstNode(callee) || callee.type !== "MemberExpression" || callee.computed === true) return undefined;
  const { object, property } = callee;
  if (!isAstNode(object) || !isAstNode(property) || property.type !== "Identifier" || typeof property.name !== "string")
    return undefined;
  const args = Array.isArray(node.arguments) ? node.arguments.filter((a): a is AstNode => isAstNode(a)) : [];
  return { call: node, object, property, name: property.name, args };
}

function describeOrderEdits(file: string, source: string, root: AstNode): Edit[] {
  const calls = findAll(root, "CallExpression")
    .map(memberCall)
    .filter((call): call is MemberCall => call !== undefined);
  const byReceiver = new Map<AstNode, MemberCall>();
  for (const call of calls) byReceiver.set(call.object, call);
  const edits: Edit[] = [];
  for (const call of calls) {
    if (call.name !== "describe" || call.args.length !== 1) continue;
    let last = call;
    for (
      let next = byReceiver.get(last.call);
      next !== undefined && DESCRIPTION_DROPPING.has(next.name);
      next = byReceiver.get(last.call)
    )
      last = next;
    if (last === call) continue;
    const describeEnd = span(call.call).end;
    edits.push({ file, start: span(call.object).end, end: describeEnd, text: "" });
    edits.push({
      file,
      start: span(last.call).end,
      end: span(last.call).end,
      text: `.${source.slice(span(call.property).start, describeEnd)}`,
    });
  }
  return edits;
}

function isSecretMark(call: MemberCall): boolean {
  const arg = call.args[0];
  return call.name === "describe" && call.args.length === 1 && arg?.type === "StringLiteral" && arg.value === "secret";
}

function overwrittenSecretCount(root: AstNode): number {
  const calls = findAll(root, "CallExpression")
    .map(memberCall)
    .filter((call): call is MemberCall => call !== undefined);
  const byReceiver = new Map<AstNode, MemberCall>();
  for (const call of calls) byReceiver.set(call.object, call);
  let count = 0;
  for (const call of calls) {
    if (!isSecretMark(call)) continue;
    for (
      let next = byReceiver.get(call.call);
      next !== undefined && !WRAPPERS.has(next.name);
      next = byReceiver.get(next.call)
    ) {
      if (next.name !== "describe") continue;
      if (next.args.length === 1 && !isSecretMark(next)) count++;
      break;
    }
  }
  return count;
}

interface ZodFile {
  file: string;
  source: string;
  root: AstNode;
  namespaces: ReadonlySet<string>;
}

function zodFiles(ctx: SourceRuleContext): ZodFile[] {
  const out: ZodFile[] = [];
  for (const file of projectSourceFiles(ctx.scratch)) {
    if (file.endsWith(".vue")) continue;
    const source = ctx.readFile(file);
    if (source === undefined || !ZOD_IMPORT.test(source)) continue;
    let root: AstNode;
    try {
      root = parseTs(source);
    } catch {
      continue;
    }
    const namespaces = zodNamespaces(root);
    if (namespaces.size > 0) out.push({ file, source, root, namespaces });
  }
  return out;
}

function scanZodFiles(
  ctx: SourceRuleContext,
  scan: (file: string, source: string, root: AstNode, namespaces: ReadonlySet<string>) => Edit[],
): Array<{ file: string; edits: Edit[] }> {
  return zodFiles(ctx)
    .map(({ file, source, root, namespaces }) => ({ file, edits: scan(file, source, root, namespaces) }))
    .filter(({ edits }) => edits.length > 0);
}

/** `zod/describe-order`: a `.describe("secret")` that a later `.describe()` on the same node, with no wrapper such as `.optional()` between them, overwrites is reported without an edit, since which of the two the author means is not known; a `.describe()` followed by an object method such as `.strict()` or `.partial()`, or by `.or()`, `.and()`, an enum's `.extract()`/`.exclude()` or a tuple's `.rest()`, each of which in zod 4 returns a schema without the description, so a `"secret"` mark is lost; the fix moves the `.describe()` after the last such method. */
export const zodDescribeOrderRule: SourceRule = {
  id: "zod/describe-order",
  needs: "source",
  check(ctx) {
    const overwritten = zodFiles(ctx).flatMap(({ file, root }) => {
      const count = overwrittenSecretCount(root);
      if (count === 0) return [];
      return [
        finding(
          `zod/describe-order:${file}:overwritten`,
          "zod/describe-order",
          `calls .describe("secret") and then .describe() again on the same node (${count}x); the second description replaces the first, so the "secret" mark no longer applies`,
          'set .describe("secret") at the end of the chain',
          { file },
          undefined,
          upgradingDocs("zod-describe-order"),
          "warning",
        ),
      ];
    });
    const moved = scanZodFiles(ctx, describeOrderEdits).map(({ file, edits }) =>
      finding(
        `zod/describe-order:${file}`,
        "zod/describe-order",
        `calls .describe() before a method such as .strict(), .partial() or .or() (${edits.length / 2}x); zod 4 returns a schema without the description, so a "secret" mark no longer applies`,
        "move .describe() after the last such method of the chain",
        { file },
        edits,
        upgradingDocs("zod-describe-order"),
      ),
    );
    return [...moved, ...overwritten];
  },
};
