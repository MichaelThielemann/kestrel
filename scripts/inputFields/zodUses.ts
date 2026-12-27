import { posix } from "node:path";
import ts from "typescript";

/** One place of a source file that builds a Zod schema or checks a value with one. */
export interface ZodUse {
  /** `<file>#<name>` for a schema, `<file>: <schema>.<method>` for a check. */
  id: string;
}

/** Where a schema or a check belongs: the inputs of the register that read it, or why no field comes from it. */
export type ZodPlace = { read: readonly string[] } | { apart: string };

const CHECKS = new Set([
  "parse",
  "safeParse",
  "parseAsync",
  "safeParseAsync",
  "spa",
  "decode",
  "safeDecode",
  "decodeAsync",
  "safeDecodeAsync",
  "encode",
  "safeEncode",
  "encodeAsync",
  "safeEncodeAsync",
  "~standard",
]);
const BUILDERS = new Set([
  "refine",
  "superRefine",
  "overwrite",
  "transform",
  "extend",
  "safeExtend",
  "catchall",
  "passthrough",
  "loose",
  "strict",
  "strip",
  "partial",
  "nullish",
  "nullable",
  "nonoptional",
  "optional",
  "exactOptional",
  "prefault",
  "brand",
  "readonly",
  "omit",
  "pick",
  "merge",
]);
const MAY_HOLD = new RegExp(`zod|arse|spa\\b|ncode|ecode|~standard|\\b(?:${[...BUILDERS].join("|")})["'\`]?\\]?\\(`);
const CONFIGURATION = "configSchema";
const TEXT_CODERS = new Set(["TextDecoder", "TextEncoder"]);

interface Built {
  id: string;
  configuration: boolean;
  names: Set<string>;
  bases: Set<string>;
}

interface FileUses {
  checks: string[];
  built: Built[];
  aliases: string[];
}

interface Imports {
  names: Map<string, string>;
  namespaces: Map<string, string>;
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const textOf = (node: ts.Node): string => node.getText().replace(/\s+/g, " ");

function zodNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/^zod(?:\/|$)/.test(statement.moduleSpecifier.text)
    )
      continue;
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (clause.name !== undefined) names.add(clause.name.text);
    if (clause.namedBindings === undefined) continue;
    if (ts.isNamespaceImport(clause.namedBindings)) names.add(clause.namedBindings.name.text);
    else for (const element of clause.namedBindings.elements) if (!element.isTypeOnly) names.add(element.name.text);
  }
  return names;
}

function importedFrom(file: string, source: ts.SourceFile): Imports {
  const names = new Map<string, string>();
  const namespaces = new Map<string, string>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(".")
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) continue;
    const from = posix.join(posix.dirname(file), statement.moduleSpecifier.text);
    if (ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, from);
    else
      for (const element of bindings.elements)
        names.set(element.name.text, `${from}#${(element.propertyName ?? element.name).text}`);
  }
  return { names, namespaces };
}

function startOf(node: ts.Expression): ts.Expression | undefined {
  if (checkOf(node) !== undefined) return undefined;
  if (
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isCallExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return startOf(node.expression);
  return node;
}

function methodOf(node: ts.CallExpression): { on: ts.Expression; name: string } | undefined {
  const { expression } = node;
  if (ts.isPropertyAccessExpression(expression)) return { on: expression.expression, name: expression.name.text };
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression))
    return { on: expression.expression, name: expression.argumentExpression.text };
  return undefined;
}

function checkOf(node: ts.Node): { schema: ts.Expression; method: string } | undefined {
  if (ts.isPropertyAccessExpression(node) && CHECKS.has(node.name.text))
    return { schema: node.expression, method: node.name.text };
  if (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    CHECKS.has(node.argumentExpression.text)
  )
    return { schema: node.expression, method: node.argumentExpression.text };
  if (
    !ts.isBindingElement(node) ||
    !ts.isObjectBindingPattern(node.parent) ||
    !ts.isVariableDeclaration(node.parent.parent)
  )
    return undefined;
  const taken = node.propertyName ?? node.name;
  const from = node.parent.parent.initializer;
  return from !== undefined && (ts.isIdentifier(taken) || ts.isStringLiteralLike(taken)) && CHECKS.has(taken.text)
    ? { schema: from, method: taken.text }
    : undefined;
}

function ownerName(node: ts.Node): string | undefined {
  if (ts.isExportAssignment(node)) return "default";
  if (ts.isPropertyAssignment(node)) return node.name.getText() === CONFIGURATION ? CONFIGURATION : undefined;
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) ? node.name.text : undefined;
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isPropertyDeclaration(node)
  )
    return node.name?.getText() ?? "default";
  return undefined;
}

function isNameOnly(node: ts.Node): boolean {
  const { parent } = node;
  return (
    ((ts.isVariableDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyAccessExpression(parent) ||
      ts.isMethodDeclaration(parent)) &&
      parent.name === node) ||
    (ts.isBindingElement(parent) && parent.propertyName === node)
  );
}

function declaredNames(source: ts.SourceFile): Set<string> {
  const declared = new Set<string>();
  const visit = (node: ts.Node, owner: readonly string[]): void => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isBindingElement(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name)
    )
      declared.add([...owner, node.name.text].join("."));
    const name = ownerName(node);
    ts.forEachChild(node, (child) => visit(child, name === undefined ? owner : [...owner, name]));
  };
  visit(source, []);
  return declared;
}

function readFile(source: ts.SourceFile, declared: ReadonlySet<string>, known: ReadonlySet<string>): FileUses {
  const file = source.fileName;
  const zod = zodNames(source);
  const imported = importedFrom(file, source);
  const checks = new Set<string>();
  const built = new Map<string, Built>();
  const derived = new Map<string, Built>();
  const aliases = new Set<string>();
  const coders = new Set<string>();
  const isCoder = (node: ts.Expression): boolean =>
    (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && TEXT_CODERS.has(node.expression.text)) ||
    (ts.isIdentifier(node) && coders.has(node.text));
  const isZod = (node: ts.Expression): boolean => {
    const start = startOf(node);
    return start !== undefined && ts.isIdentifier(start) && zod.has(start.text);
  };

  const resolved = (name: string, path: readonly string[]): string | undefined => {
    for (let depth = path.length; depth >= 0; depth--) {
      const id = [...path.slice(0, depth), name].join(".");
      if (declared.has(id)) return `${file}#${id}`;
    }
    return imported.names.get(name);
  };

  const schemasIn = (node: ts.Expression, path: readonly string[]): string[] => {
    if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse].flatMap((one) => schemasIn(one, path));
    if (ts.isBinaryExpression(node)) return [node.left, node.right].flatMap((one) => schemasIn(one, path));
    if (ts.isObjectLiteralExpression(node))
      return node.properties.flatMap((member) =>
        ts.isPropertyAssignment(member)
          ? schemasIn(member.initializer, path)
          : ts.isShorthandPropertyAssignment(member)
            ? schemasIn(member.name, path)
            : [],
      );
    const start = startOf(node);
    if (start === undefined) return [];
    if (!ts.isIdentifier(start)) return start === node ? [] : schemasIn(start, path);
    const from = imported.namespaces.get(start.text);
    const id =
      from === undefined
        ? resolved(start.text, path)
        : ts.isPropertyAccessExpression(start.parent)
          ? `${from}#${start.parent.name.text}`
          : undefined;
    return id !== undefined && known.has(id) ? [id] : [];
  };

  const names = (declaration: ts.Node): Set<string> => {
    const found = new Set<string>();
    const visit = (node: ts.Node, own: ReadonlySet<string>): void => {
      if (ts.isTypeNode(node) || isNameOnly(node)) return;
      if (ts.isIdentifier(node) && !own.has(node.text))
        found.add(imported.names.get(node.text) ?? `${file}#${node.text}`);
      const inner = ts.isFunctionLike(node)
        ? new Set([...own, ...node.parameters.flatMap(({ name }) => (ts.isIdentifier(name) ? [name.text] : []))])
        : own;
      ts.forEachChild(node, (child) => visit(child, inner));
    };
    visit(declaration, new Set());
    return found;
  };

  const findCoders = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      isCoder(node.initializer)
    )
      coders.add(node.name.text);
    ts.forEachChild(node, findCoders);
  };
  findCoders(source);

  const alias = (target: ts.Node, value: ts.Expression | undefined, path: readonly string[]): void => {
    if (!ts.isIdentifier(target) || value === undefined || schemasIn(value, path).length === 0) return;
    const id = resolved(target.text, path);
    if (id !== undefined) aliases.add(id);
  };

  const derive = (node: ts.CallExpression, path: readonly string[], id: string): void => {
    const method = methodOf(node);
    if (method === undefined || startOf(node) === undefined) return;
    const bases = schemasIn(method.on, path);
    if (bases.length === 0 && !BUILDERS.has(method.name)) return;
    const before = derived.get(id);
    derived.set(id, {
      id,
      configuration: path.includes(CONFIGURATION),
      names: new Set([...(before?.names ?? []), ...names(node)]),
      bases: new Set([...(before?.bases ?? []), ...bases.filter((base) => !base.startsWith(`${id}.`))]),
    });
  };

  const visit = (
    node: ts.Node,
    owner: readonly string[],
    declaration: ts.Node,
    checked: boolean,
    enclosing: string | undefined,
  ): void => {
    const name = ownerName(node);
    const path = name === undefined ? owner : [...owner, name];
    const holder = name === undefined ? declaration : node;
    const check = checkOf(node);
    let inside = checked;
    let around = enclosing;
    if (ts.isVariableDeclaration(node)) alias(node.name, node.initializer, path);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      alias(node.left, node.right, path);
    if (check !== undefined && !isCoder(check.schema) && !["JSON", "Date"].includes(textOf(check.schema))) {
      if (!new RegExp(`(?:^|\\.)${CONFIGURATION}$`).test(textOf(check.schema)))
        checks.add(`${file}: ${textOf(check.schema)}.${check.method}`);
      if (isZod(check.schema)) inside = true;
    } else if (ts.isCallExpression(node) && !checked) {
      const id = `${file}#${path.join(".")}`;
      if (isZod(node.expression)) {
        built.set(id, { id, configuration: path.includes(CONFIGURATION), names: names(holder), bases: new Set() });
        around = id;
      } else if (id !== enclosing) derive(node, path, id);
    }
    ts.forEachChild(node, (child) => visit(child, path, holder, inside, around));
  };
  visit(source, [], source, false, undefined);
  return {
    checks: [...checks],
    built: [...built.values(), ...[...derived.values()].filter((one) => !built.has(one.id))],
    aliases: [...aliases],
  };
}

function canName(file: string, text: string, id: string): boolean {
  const [from = "", name = ""] = id.split("#");
  return from === file || (!name.includes(".") && text.includes(posix.basename(from)) && text.includes(name));
}

function readFiles(files: ReadonlyMap<string, string>): FileUses[] {
  const parsed = new Map<string, { source: ts.SourceFile; declared: Set<string> }>();
  const uses = new Map<string, FileUses>();
  const read = (file: string, text: string, known: ReadonlySet<string>): void => {
    const source = parsed.get(file)?.source ?? ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const declared = parsed.get(file)?.declared ?? declaredNames(source);
    parsed.set(file, { source, declared });
    uses.set(file, readFile(source, declared, known));
  };
  for (const [file, text] of files) if (MAY_HOLD.test(text)) read(file, text, new Set());
  for (let known: ReadonlySet<string> = new Set(); ;) {
    const next = new Set(
      [...uses.values()].flatMap(({ built, aliases }) => [...built.map(({ id }) => id), ...aliases]),
    );
    const fresh = [...next].filter((id) => !known.has(id));
    if (fresh.length === 0) return [...uses.values()];
    for (const [file, text] of files) if (fresh.some((id) => canName(file, text, id))) read(file, text, next);
    known = next;
  }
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
 * configuration of a module is no input. A schema that only contains itself or a circle of others is found. A call on a
 * schema makes a new one beside it, whatever name or import the schema is known by. One that arrives as a parameter or
 * out of a collection is known by the methods only a schema has, such as `transform` or `strict`.
 */
export function zodUses(files: ReadonlyMap<string, string>): ZodUse[] {
  const read = readFiles(files);
  const all = new Map(read.flatMap(({ built }) => built).map((schema) => [schema.id, schema]));
  const partsOf = (schema: Built): Built[] =>
    [...schema.names]
      .flatMap((name) => all.get(`${schema.id}.${name.slice(name.indexOf("#") + 1)}`) ?? all.get(name) ?? [])
      .filter((part) => part !== schema);
  const separate = (schema: Built): Built[] => partsOf(schema).filter((part) => !schema.bases.has(part.id));
  const configured = reach(
    [...all.values()].filter(({ configuration }) => configuration),
    partsOf,
  );
  const rest = [...all.values()].filter((schema) => !configured.has(schema));
  const parts = new Set(rest.flatMap(separate));
  const whole = rest.filter((schema) => !parts.has(schema));
  const reached = reach(whole, separate);
  const found = [...whole, ...rest.filter((schema) => !reached.has(schema))].map(({ id }) => id);
  return [...found, ...read.flatMap(({ checks }) => checks)].sort(byText).map((id) => ({ id }));
}

/** Compares what {@link zodUses} found with the listed places, given the inputs the register holds. */
export function placesOf(
  uses: readonly ZodUse[],
  places: Readonly<Record<string, ZodPlace>>,
  inputs: ReadonlySet<string>,
) {
  const found = new Set(uses.map(({ id }) => id));
  const apart = new Map<string, string[]>();
  const notRead: string[] = [];
  const empty: string[] = [];
  for (const [id, place] of Object.entries(places)) {
    if ("apart" in place ? place.apart.trim() === "" : place.read.length === 0) empty.push(id);
    if ("apart" in place) apart.set(place.apart, [...(apart.get(place.apart) ?? []), id]);
    else notRead.push(...place.read.filter((input) => !inputs.has(input)).map((input) => `${id}: ${input}`));
  }
  return {
    /** Found, and no place says where it belongs. */
    unlisted: [...found].filter((id) => !Object.hasOwn(places, id)).sort(byText),
    /** Listed, and nothing like it is found any more. */
    unused: Object.keys(places)
      .filter((id) => !found.has(id))
      .sort(byText),
    /** Said to be read by an input the register does not hold. */
    notRead: notRead.sort(byText),
    /** Listed with neither an input nor a reason. */
    empty: empty.sort(byText),
    gaps: [...apart].map(([reason, items]) => ({ reason: `Zod schemas no field here comes from: ${reason}`, items })),
  };
}
