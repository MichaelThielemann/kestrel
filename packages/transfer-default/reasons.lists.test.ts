import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { TRANSFER_ENTRY_REASONS, TRANSFER_JOB_REASONS, TRANSFER_REQUEST_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const SOURCES = readdirSync(dir)
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
  .map((file) => ({ file, source: readFileSync(join(dir, file), "utf8") }));
const EXPORT_FILES: readonly string[] = ["exports.ts", "failedExport.ts", "invalidEntries.ts", "pack.ts", "rounds.ts"];

const SETS = { TRANSFER_REQUEST_REASONS, TRANSFER_JOB_REASONS, TRANSFER_ENTRY_REASONS };
type SetName = keyof typeof SETS;
const NOT_REASONS: readonly string[] = ["lost", "string"];

const nodesOf = (sources: typeof SOURCES): ts.Node[] =>
  sources.flatMap(({ file, source }) => {
    const found: ts.Node[] = [];
    const visit = (node: ts.Node): void => void (found.push(node), ts.forEachChild(node, visit));
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true));
    return found;
  });
const property = (object: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined =>
  object.properties.find(
    (member) => member.name !== undefined && ts.isIdentifier(member.name) && member.name.text === name,
  );
const calleeOf = (node: ts.Node): string =>
  !ts.isCallExpression(node)
    ? ""
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : ts.isIdentifier(node.expression)
        ? node.expression.text
        : "";

const NODES = nodesOf(SOURCES);
const constantNamed = (name: string, from: ts.Node): ts.Expression | undefined => {
  const named = NODES.filter(
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined,
  );
  const near = named.filter((node) => node.getSourceFile() === from.getSourceFile() && node.pos < from.pos).at(-1);
  return (near ?? named.find((node) => ts.isSourceFile(node.parent.parent.parent)))?.initializer;
};

const textsOf = (node: ts.Node | undefined): string[] => {
  if (node === undefined) return [];
  if (ts.isStringLiteral(node)) return [node.text];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
    return textsOf(node.expression);
  if (ts.isConditionalExpression(node)) return [...textsOf(node.whenTrue), ...textsOf(node.whenFalse)];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    return [...textsOf(node.left), ...textsOf(node.right)];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(textsOf);
  if (ts.isObjectLiteralExpression(node)) return textsOf(property(node, "in"));
  if (ts.isPropertyAssignment(node)) return textsOf(node.initializer);
  if (ts.isShorthandPropertyAssignment(node)) return textsOf(constantNamed(node.name.text, node));
  return ts.isIdentifier(node) ? textsOf(constantNamed(node.text, node)) : [];
};

const setsOf = (object: ts.ObjectLiteralExpression): SetName[] => {
  if (ts.isPropertyAssignment(object.parent) && object.parent.name.getText() === "details")
    return ["TRANSFER_REQUEST_REASONS"];
  if (property(object, "message") === undefined || property(object, "code") !== undefined)
    return ["TRANSFER_ENTRY_REASONS"];
  if (calleeOf(object.parent) === "refused") return ["TRANSFER_REQUEST_REASONS"];
  return EXPORT_FILES.includes(object.getSourceFile().fileName)
    ? ["TRANSFER_JOB_REASONS"]
    : ["TRANSFER_REQUEST_REASONS", "TRANSFER_JOB_REASONS"];
};
const CALLS = new Map<string, { argument: number; sets: SetName[] }>([
  ["skip", { argument: 0, sets: ["TRANSFER_ENTRY_REASONS"] }],
  ["invalid", { argument: 1, sets: ["TRANSFER_ENTRY_REASONS"] }],
  ["refuse", { argument: 0, sets: ["TRANSFER_REQUEST_REASONS", "TRANSFER_JOB_REASONS"] }],
  ["refusal", { argument: 0, sets: ["TRANSFER_REQUEST_REASONS", "TRANSFER_JOB_REASONS"] }],
]);
const written = NODES.flatMap((node): Array<{ set: SetName; reason: string }> => {
  const call = CALLS.get(calleeOf(node));
  const [sets, reasons] = ts.isObjectLiteralExpression(node)
    ? [setsOf(node), textsOf(property(node, "reason"))]
    : call !== undefined && ts.isCallExpression(node)
      ? [call.sets, textsOf(node.arguments[call.argument])]
      : [[], []];
  return sets.flatMap((set) => reasons.map((reason) => ({ set, reason })));
});

const unlisted = (reasons: readonly string[], set: SetName): string[] =>
  [...new Set(reasons)].filter((reason) => !Object.hasOwn(SETS[set], reason) && !NOT_REASONS.includes(reason));

describe("transfer/default: the reasons of one list", () => {
  it.each(["TRANSFER_REQUEST_REASONS", "TRANSFER_JOB_REASONS", "TRANSFER_ENTRY_REASONS"] as const)(
    "lists every reason the source writes in %s, also one another list holds",
    (set) => {
      const reasons = written.filter((entry) => entry.set === set).map((entry) => entry.reason);
      expect(reasons.length).toBeGreaterThan(5);
      expect(unlisted(reasons, set)).toEqual([]);
    },
  );
});
