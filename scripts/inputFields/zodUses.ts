import { posix } from "node:path";
import ts from "typescript";

/** One place of a source file that builds a Zod schema or checks a value with one. */
export interface ZodUse {
  /** `<file>#<name>` for a schema, `<file>: <schema>.<method>` for a check. */
  id: string;
}

/** Where a schema or a check belongs: the inputs of the register that read it, or why no field comes from it. */
export type ZodPlace = { read: readonly string[] } | { apart: string };

const CHECKS = new Set(["parse", "safeParse", "parseAsync", "safeParseAsync", "spa", "decode", "safeDecode", "decodeAsync", "safeDecodeAsync", "encode", "safeEncode", "encodeAsync", "safeEncodeAsync", "~standard"]);
const CONFIGURATION = "configSchema";
const TEXT_CODERS = new Set(["TextDecoder", "TextEncoder"]);

interface Built {
  id: string;
  configuration: boolean;
  names: Set<string>;
}

interface FileUses {
  checks: string[];
  built: Built[];
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const textOf = (node: ts.Node): string => node.getText().replace(/\s+/g, " ");

function zodNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !/^zod(?:\/|$)/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (clause.name !== undefined) names.add(clause.name.text);
    if (clause.namedBindings === undefined) continue;
    if (ts.isNamespaceImport(clause.namedBindings)) names.add(clause.namedBindings.name.text);
    else for (const element of clause.namedBindings.elements) if (!element.isTypeOnly) names.add(element.name.text);
  }
  return names;
}

function importedFrom(file: string, source: ts.SourceFile): Map<string, string> {
  const imported = new Map<string, string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.startsWith(".")) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const from = posix.join(posix.dirname(file), statement.moduleSpecifier.text);
    for (const element of bindings.elements) imported.set(element.name.text, `${from}#${(element.propertyName ?? element.name).text}`);
  }
  return imported;
}

function leftmost(node: ts.Expression): ts.Expression {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isCallExpression(node) || ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) return leftmost(node.expression);
  return node;
}

function checkOf(node: ts.Node): { schema: ts.Expression; method: string } | undefined {
  if (ts.isPropertyAccessExpression(node) && CHECKS.has(node.name.text)) return { schema: node.expression, method: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && CHECKS.has(node.argumentExpression.text)) return { schema: node.expression, method: node.argumentExpression.text };
  if (!ts.isBindingElement(node) || !ts.isObjectBindingPattern(node.parent) || !ts.isVariableDeclaration(node.parent.parent)) return undefined;
  const taken = node.propertyName ?? node.name;
  const from = node.parent.parent.initializer;
  return from !== undefined && (ts.isIdentifier(taken) || ts.isStringLiteralLike(taken)) && CHECKS.has(taken.text) ? { schema: from, method: taken.text } : undefined;
}

function ownerName(node: ts.Node): string | undefined {
  if (ts.isExportAssignment(node)) return "default";
  if (ts.isPropertyAssignment(node)) return node.name.getText() === CONFIGURATION ? CONFIGURATION : undefined;
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) ? node.name.text : undefined;
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isClassDeclaration(node) || ts.isPropertyDeclaration(node)) return node.name?.getText() ?? "default";
  return undefined;
}

function isNameOnly(node: ts.Node): boolean {
  const { parent } = node;
  return ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) || (ts.isBindingElement(parent) && parent.propertyName === node);
}

function readFile(file: string, text: string): FileUses {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const zod = zodNames(source);
  const imported = importedFrom(file, source);
  const checks = new Set<string>();
  const built = new Map<string, Built>();
  const coders = new Set<string>();
  const isCoder = (node: ts.Expression): boolean => (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && TEXT_CODERS.has(node.expression.text)) || (ts.isIdentifier(node) && coders.has(node.text));
  const isZod = (node: ts.Expression): boolean => {
    const start = leftmost(node);
    return ts.isIdentifier(start) && zod.has(start.text);
  };

  const names = (declaration: ts.Node): Set<string> => {
    const found = new Set<string>();
    const visit = (node: ts.Node, own: ReadonlySet<string>): void => {
      if (ts.isTypeNode(node) || isNameOnly(node)) return;
      if (ts.isIdentifier(node) && !own.has(node.text)) found.add(imported.get(node.text) ?? `${file}#${node.text}`);
      const inner = ts.isFunctionLike(node) ? new Set([...own, ...node.parameters.flatMap(({ name }) => (ts.isIdentifier(name) ? [name.text] : []))]) : own;
      ts.forEachChild(node, (child) => visit(child, inner));
    };
    visit(declaration, new Set());
    return found;
  };

  const findCoders = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && isCoder(node.initializer)) coders.add(node.name.text);
    ts.forEachChild(node, findCoders);
  };
  findCoders(source);

  const visit = (node: ts.Node, owner: readonly string[], declaration: ts.Node, checked: boolean): void => {
    const name = ownerName(node);
    const path = name === undefined ? owner : [...owner, name];
    const holder = name === undefined ? declaration : node;
    const check = checkOf(node);
    let inside = checked;
    if (check !== undefined && !isCoder(check.schema) && !["JSON", "Date"].includes(textOf(check.schema))) {
      if (!new RegExp(`(?:^|\\.)${CONFIGURATION}$`).test(textOf(check.schema))) checks.add(`${file}: ${textOf(check.schema)}.${check.method}`);
      if (isZod(check.schema)) inside = true;
    } else if (ts.isCallExpression(node) && !checked && isZod(node.expression) && checkOf(node.expression) === undefined) {
      const id = `${file}#${path.join(".")}`;
      built.set(id, { id, configuration: path.includes(CONFIGURATION), names: names(holder) });
    }
    ts.forEachChild(node, (child) => visit(child, path, holder, inside));
  };
  visit(source, [], source, false);
  return { checks: [...checks], built: [...built.values()] };
}

function reach(from: readonly Built[], partsOf: (schema: Built) => Built[]): Set<Built> {
  const reached = new Set<Built>();
  const open = [...from];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    if (reached.has(next)) continue;
    reached.add(next);
    open.push(...partsOf(next));
  }
  return reached;
}

/**
 * Every place in `files` (their texts by path) that builds a Zod schema or checks a value with one, read from the syntax
 * alone. Left out are a schema that is part of another found one, and a `configSchema` with its parts and checks: the
 * configuration of a module is no input. A schema that only contains itself or a circle of others is found.
 */
export function zodUses(files: ReadonlyMap<string, string>): ZodUse[] {
  const read = [...files].filter(([, text]) => /zod|arse|spa\b|ncode|ecode|~standard/.test(text)).map(([file, text]) => readFile(file, text));
  const all = new Map(read.flatMap(({ built }) => built).map((schema) => [schema.id, schema]));
  const partsOf = (schema: Built): Built[] => [...schema.names].flatMap((name) => all.get(`${schema.id}.${name.slice(name.indexOf("#") + 1)}`) ?? all.get(name) ?? []).filter((part) => part !== schema);
  const configured = reach([...all.values()].filter(({ configuration }) => configuration), partsOf);
  const rest = [...all.values()].filter((schema) => !configured.has(schema));
  const parts = new Set(rest.flatMap(partsOf));
  const whole = rest.filter((schema) => !parts.has(schema));
  const reached = reach(whole, partsOf);
  const found = [...whole, ...rest.filter((schema) => !reached.has(schema))].map(({ id }) => id);
  return [...found, ...read.flatMap(({ checks }) => checks)].sort(byText).map((id) => ({ id }));
}

/** Compares what {@link zodUses} found with the listed places, given the inputs the register holds. */
export function placesOf(uses: readonly ZodUse[], places: Readonly<Record<string, ZodPlace>>, inputs: ReadonlySet<string>) {
  const found = new Set(uses.map(({ id }) => id));
  const apart = new Map<string, string[]>();
  const notRead: string[] = [];
  for (const [id, place] of Object.entries(places)) {
    if ("apart" in place) apart.set(place.apart, [...(apart.get(place.apart) ?? []), id]);
    else notRead.push(...place.read.filter((input) => !inputs.has(input)).map((input) => `${id}: ${input}`));
  }
  return {
    /** Found, and no place says where it belongs. */
    unlisted: [...found].filter((id) => !Object.hasOwn(places, id)).sort(byText),
    /** Listed, and nothing like it is found any more. */
    unused: Object.keys(places).filter((id) => !found.has(id)).sort(byText),
    /** Said to be read by an input the register does not hold. */
    notRead: notRead.sort(byText),
    gaps: [...apart].map(([reason, items]) => ({ reason: `Zod schemas no field here comes from: ${reason}`, items })),
  };
}
