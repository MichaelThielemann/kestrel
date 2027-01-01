import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import { KEPT_FIELD_STEPS } from "../../../test-fixtures/keptFieldSteps.ts";
import { CONTEXT_KEYS, writeRoot } from "./writes.ts";

const PACKAGES = resolve(import.meta.dirname, "../..");

interface StepFacts {
  readsPayload: boolean;
  contextReads: Set<string>;
  contextPassedTo: Set<string>;
  declaredReads: Set<string>;
  declared: boolean;
  literalInputWithoutAdditionalProperties: boolean;
}

interface Scan {
  scanned: boolean;
  hasSteps: boolean;
  facts: Map<string, StepFacts>;
}

let current: ts.SourceFile | undefined;

function topLevel(name: string): ts.Node | undefined {
  for (const statement of current?.statements ?? []) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration.initializer;
      }
    }
  }
  return undefined;
}

function objectProperties(node: ts.Node | undefined): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const literal = objectLiteralOf(node);
  if (!literal) return out;
  for (const member of literal.properties) {
    if (ts.isPropertyAssignment(member) || ts.isMethodDeclaration(member) || ts.isShorthandPropertyAssignment(member)) {
      const name = member.name;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name))
        out.set(name.text, ts.isPropertyAssignment(member) ? member.initializer : member);
    }
  }
  return out;
}

function objectLiteralOf(node: ts.Node | undefined): ts.ObjectLiteralExpression | undefined {
  if (!node) return undefined;
  if (ts.isObjectLiteralExpression(node)) return node;
  if (ts.isParenthesizedExpression(node)) return objectLiteralOf(node.expression);
  if (ts.isIdentifier(node)) return objectLiteralOf(topLevel(node.text));
  if (
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node)
  ) {
    const body = node.body;
    if (!body) return undefined;
    if (ts.isBlock(body)) {
      const ret = body.statements.find(ts.isReturnStatement);
      return objectLiteralOf(ret?.expression);
    }
    return objectLiteralOf(body);
  }
  if (ts.isCallExpression(node)) return objectLiteralOf(node.arguments[0]);
  return undefined;
}

function hasKey(node: ts.Node | undefined, key: string): boolean {
  return objectProperties(node).has(key);
}

function literalInputLacksAdditionalProperties(entry: ts.Node | undefined): boolean {
  const input = objectProperties(entry).get("input");
  if (!input || !ts.isObjectLiteralExpression(input)) return false;
  const props = objectProperties(input);
  const type = props.get("type");
  const isObject = type !== undefined && ts.isStringLiteral(type) && type.text === "object";
  return isObject && !props.has("additionalProperties");
}

function topLevelBodies(source: ts.SourceFile): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name)
      bodies.set(statement.name.text, statement.getText(source));
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer)
          bodies.set(declaration.name.text, declaration.getText(source));
      }
    }
  }
  return bodies;
}

function calls(text: string, names: Iterable<string>): boolean {
  return [...names].some((name) => new RegExp(`\\b${name}\\(`).test(text));
}

function payloadHelpers(source: ts.SourceFile): Set<string> {
  const bodies = topLevelBodies(source);
  const names = new Set<string>();
  for (let added = true; added;) {
    added = false;
    for (const [name, text] of bodies) {
      if (names.has(name)) continue;
      if (!text.includes("ctx.payload") && !calls(text, names)) continue;
      names.add(name);
      added = true;
    }
  }
  return names;
}

const CONTEXT_METHODS: ReadonlySet<string> = new Set(["fail", "done"]);

function topLevelNodes(source: ts.SourceFile): Map<string, ts.Node> {
  const nodes = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) nodes.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer)
          nodes.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return nodes;
}

const CONTRACT_HELPERS = "@michaelthielemann/kestrel-contracts/helpers/";

function importedNodes(source: ts.SourceFile, file: string): Map<string, ts.Node> {
  const nodes = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const path = specifier.startsWith(CONTRACT_HELPERS)
      ? join(PACKAGES, "contracts/src/helpers", `${specifier.slice(CONTRACT_HELPERS.length)}.ts`)
      : specifier.startsWith(".")
        ? resolve(dirname(file), specifier)
        : undefined;
    const bindings = statement.importClause?.namedBindings;
    if (path === undefined || !existsSync(path) || bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const target = topLevelNodes(ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true));
    for (const element of bindings.elements) {
      const node = target.get((element.propertyName ?? element.name).text);
      if (node !== undefined) nodes.set(element.name.text, node);
    }
  }
  return nodes;
}

const helperNodes = new WeakMap<ts.SourceFile, Map<string, ts.Node>>();

function helpersOf(source: ts.SourceFile): Map<string, ts.Node> {
  const known =
    helperNodes.get(source) ?? new Map([...importedNodes(source, source.fileName), ...topLevelNodes(source)]);
  helperNodes.set(source, known);
  return known;
}

function isContext(node: ts.Node): boolean {
  return ts.isIdentifier(node) && node.text === "ctx";
}

const CONTEXT_PASSTHROUGH: ReadonlySet<string> = new Set(["ok"]);

function contextReads(handler: ts.Node): { keys: Set<string>; passedTo: Set<string> } {
  const keys = new Set<string>();
  const passedTo = new Set<string>();
  const visited = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && isContext(node.expression)) keys.add(node.name.text);
    if (
      ts.isElementAccessExpression(node) &&
      isContext(node.expression) &&
      ts.isStringLiteralLike(node.argumentExpression)
    )
      keys.add(node.argumentExpression.text);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer !== undefined &&
      isContext(node.initializer)
    ) {
      for (const element of node.name.elements) {
        const name = element.propertyName ?? element.name;
        if (!element.dotDotDotToken && (ts.isIdentifier(name) || ts.isStringLiteral(name))) keys.add(name.text);
      }
    }
    if (ts.isCallExpression(node)) visitCall(node);
    ts.forEachChild(node, visit);
  };
  const visitCall = (call: ts.CallExpression): void => {
    const callee = call.expression;
    const helper = ts.isIdentifier(callee) ? helpersOf(callee.getSourceFile()).get(callee.text) : undefined;
    if (helper !== undefined) {
      if (!visited.has(helper)) {
        visited.add(helper);
        visit(helper);
      }
      return;
    }
    if (!call.arguments.some(isContext)) return;
    const key = call.arguments[1];
    if (
      callee.getText() === "Reflect.get" &&
      isContext(call.arguments[0]!) &&
      key !== undefined &&
      ts.isStringLiteralLike(key)
    ) {
      keys.add(key.text);
      return;
    }
    if (!(ts.isIdentifier(callee) && CONTEXT_PASSTHROUGH.has(callee.text))) passedTo.add(callee.getText());
  };
  visit(handler);
  return { keys, passedTo };
}

function entryBranches(node: ts.Node | undefined): Array<ts.Node | undefined> {
  if (node && ts.isArrowFunction(node) && !ts.isBlock(node.body)) return entryBranches(node.body);
  if (node && ts.isParenthesizedExpression(node)) return entryBranches(node.expression);
  return node && ts.isConditionalExpression(node)
    ? [...entryBranches(node.whenTrue), ...entryBranches(node.whenFalse)]
    : [node];
}

function declaredReads(entry: ts.Node | undefined): Set<string> {
  const roots = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) roots.add(writeRoot(node.text));
    if (ts.isTemplateExpression(node) && node.head.text !== "") roots.add(writeRoot(node.head.text));
    ts.forEachChild(node, visit);
  };
  for (const branch of entryBranches(entry)) {
    const reads = objectProperties(branch).get("reads");
    if (reads !== undefined) visit(reads);
  }
  return roots;
}

function undeclaredReads(facts: StepFacts): string[] {
  const exempt = new Set<string>([...CONTEXT_KEYS, ...CONTEXT_METHODS]);
  return [...facts.contextReads].filter((key) => !exempt.has(key) && !facts.declaredReads.has(key)).sort();
}

function readsPayload(handler: ts.Node, source: ts.SourceFile, helpers: Set<string>): boolean {
  const text = handler.getText(source);
  return text.includes("ctx.payload") || calls(text, helpers);
}

function scanSource(file: string, text: string): Scan {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  current = source;
  let definition: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "defineModule")
      definition = objectLiteralOf(node.arguments[0]);
    if (!definition) ts.forEachChild(node, visit);
  };
  visit(source);
  const facts = new Map<string, StepFacts>();
  if (!definition) return { scanned: false, hasSteps: false, facts };
  const props = objectProperties(definition);
  const steps = objectProperties(props.get("steps"));
  const descriptions = objectProperties(props.get("describe"));
  const helpers = payloadHelpers(source);
  for (const [name, handler] of steps) {
    const entry = descriptions.get(name);
    const reads = contextReads(handler);
    facts.set(name, {
      readsPayload: readsPayload(handler, source, helpers),
      contextReads: reads.keys,
      contextPassedTo: reads.passedTo,
      declaredReads: declaredReads(entry),
      declared: entryBranches(entry).every((branch) => hasKey(branch, "input") || hasKey(branch, "query")),
      literalInputWithoutAdditionalProperties: entryBranches(entry).some(literalInputLacksAdditionalProperties),
    });
  }
  return { scanned: true, hasSteps: props.has("steps"), facts };
}

function scan(file: string): Scan {
  return scanSource(file, readFileSync(file, "utf8"));
}

const modules = readdirSync(PACKAGES).filter((dir) => existsSync(join(PACKAGES, dir, "module.ts")));
const scans = modules.map((dir) => ({ dir, scan: scan(join(PACKAGES, dir, "module.ts")) }));

describe("every step that reads the payload declares its schema", () => {
  for (const { dir, scan: result } of scans) {
    if (result.scanned && !result.hasSteps) continue;
    it(`${dir}`, () => {
      if (!result.scanned || result.facts.size === 0) expect.fail(`${dir}/module.ts could not be scanned`);
      const undeclared = [...result.facts].filter(([, f]) => f.readsPayload && !f.declared).map(([name]) => name);
      const open = [...result.facts].filter(([, f]) => f.literalInputWithoutAdditionalProperties).map(([name]) => name);
      expect(undeclared, `${dir}/module.ts: steps reading ctx.payload without describe().input or .query`).toEqual([]);
      expect(open, `${dir}/module.ts: literal input schemas must state additionalProperties explicitly`).toEqual([]);
    });
  }

  it("skips exactly the modules whose definition declares no steps", () => {
    expect(scans.filter(({ scan: result }) => result.scanned && !result.hasSteps).map(({ dir }) => dir)).toEqual([
      "blobstore-filesystem",
      "blobstore-s3",
      "events-inmemory",
      "renderer-plain",
    ]);
  });
});

const FOLDS_INTO_RESULT =
  "merges its output into the result object an earlier step may have left and starts from an empty object when there is none, and reads no field of it; declaring result? would make a pipeline whose first result writer comes after this step fail the boot check optional-read-order";
const ENVELOPE_RESULT =
  "takes the document id, the ids and, when the spec asks for it, the whole answer from the result an earlier step left for the event envelope, and leaves them out when there is none; declaring result? would make a pipeline whose first result writer comes after this step fail the boot check optional-read-order";
const APPENDS_COOKIES =
  "appends to the cookies an earlier step may have set; declaring responseCookies? would make a pipeline whose first cookie writer comes after this step fail the boot check optional-read-order";
const FOLDS_CORRECTIONS =
  "adds what the steps before it noted about corrected values to its answer or to the list, and starts from an empty list when there is none; declaring corrections? would make a pipeline that writes a second corrected value after this step fail the boot check optional-read-order, and warn on a server without a step that corrects anything";
const NAMES_NO_KEPT_FIELD =
  "leaves as they are, and out of its answers, the fields a step in front of it says the run must not change, and does nothing else without one; declaring keptFields? would make a pipeline that loads a whole record after this step fail the boot check optional-read-order, and warn on a server whose modules have no step that writes the key";
const REPORTS_TO_IMPORT =
  "names a corrected value in the report of an import when an import runs the step; declaring transferJob? would warn on every server without the module that imports";

function exceptions(reason: string, key: string, steps: readonly string[]): [string, string][] {
  return steps.map((step) => [`${step}:${key}`, reason]);
}

const CORRECTING_STEPS = [
  "authn-multi/createUser",
  "authn-multi/createUserWithRoles",
  "authn-multi/importUser",
  "authn-multi/updateImportedUser",
  "authn-multi/updateUser",
  "bulk-default/start",
  "content-default/create",
  "content-default/createWithId",
  "content-default/set",
  "content-default/update",
  "media-default/createFolder",
  "media-default/renameFolder",
  "media-default/replace",
  "media-default/update",
  "media-default/upload",
  "media-default/uploadWithId",
  "persistence-sqlite/createOne",
  "persistence-sqlite/updateOne",
  "redirects-default/validate",
  "revisions-default/label",
  "revisions-default/saveCopy",
  "sanitize-svg/svg",
  "validate-jsonschema/check",
  "validate-jsonschema/sanitize",
  "validate-jsonschema/sanitizeHtml",
  "workflow-default/apply",
];

const UNDECLARED_READ_EXCEPTIONS = new Map<string, string>([
  ...exceptions(ENVELOPE_RESULT, "result", ["events-direct/emit", "events-queue/emit"]),
  ...exceptions(APPENDS_COOKIES, "responseCookies", ["ratelimit-memory/rememberDevice"]),
  ...exceptions(FOLDS_INTO_RESULT, "result", [
    "authz-roles/describePipelineAccess",
    "authz-roles/listRoles",
    "backup-blobstore/checkRestored",
    "delivery-static/exportIndexes",
    "delivery-static/exportLlmsFull",
    "delivery-static/exportSearchIndex",
    "delivery-static/exportData",
    "delivery-static/markAll",
    "delivery-static/markDependents",
    "delivery-static/markMoved",
    "delivery-static/republishOutput",
    "delivery-static/retryStale",
    "events-direct/relay",
    "events-queue/relay",
    "images-default/export",
    "images-default/syncPublic",
    "media-default/syncPublic",
    "mfa-totp/check",
    "redirects-default/export",
    "redirects-default/recordMoves",
    "replication-sqlite/checkRestored",
    "revisions-default/reportCopy",
    "revisions-default/reportRestore",
    "site-default/planRebuild",
    "workflow-default/emitMissed",
  ]),
  ...exceptions(FOLDS_CORRECTIONS, "corrections", [...CORRECTING_STEPS, "media-default/importTexts"]),
  ...exceptions(REPORTS_TO_IMPORT, "transferJob", CORRECTING_STEPS),
  ...exceptions(
    NAMES_NO_KEPT_FIELD,
    "keptFields",
    Object.entries(KEPT_FIELD_STEPS).flatMap(([dir, steps]) => steps.map((step) => `${dir}/${step}`)),
  ),
]);

function unresolvedContextCalls(dir: string, result: Scan): string[] {
  return [...result.facts].flatMap(([step, facts]) =>
    [...facts.contextPassedTo].map((callee) => `${dir}/${step}:${callee}`),
  );
}

function undeclaredReadKeys(dir: string, result: Scan): string[] {
  return [...result.facts].flatMap(([step, facts]) => undeclaredReads(facts).map((key) => `${dir}/${step}:${key}`));
}

describe("every context key a step reads is declared in describe().reads or excepted with a reason", () => {
  for (const { dir, scan: result } of scans) {
    if (result.scanned && !result.hasSteps) continue;
    it(`${dir}`, () => {
      const unexplained = undeclaredReadKeys(dir, result).filter((key) => !UNDECLARED_READ_EXCEPTIONS.has(key));
      expect(
        unexplained,
        `${dir}/module.ts: steps reading ctx keys outside the always-present ones without declaring them in reads; declare the key or add an exception with its reason`,
      ).toEqual([]);
    });
  }

  for (const { dir, scan: result } of scans) {
    if (result.scanned && !result.hasSteps) continue;
    it(`${dir} passes ctx only to a helper the scan can follow`, () => {
      expect(
        unresolvedContextCalls(dir, result),
        `${dir}/module.ts: ctx goes to a callee the scan cannot read, so its reads stay unchecked`,
      ).toEqual([]);
    });
  }

  it("keeps an exception only for a read that is still undeclared", () => {
    const found = new Set(scans.flatMap(({ dir, scan: result }) => undeclaredReadKeys(dir, result)));
    expect([...UNDECLARED_READ_EXCEPTIONS.keys()].filter((key) => !found.has(key))).toEqual([]);
  });

  it("gives every exception a reason", () => {
    expect([...UNDECLARED_READ_EXCEPTIONS].filter(([, reason]) => reason.trim() === "").map(([key]) => key)).toEqual(
      [],
    );
  });
});

describe("scan", () => {
  const module = (body: string) => `${body}
export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => ok({ ...ctx, result: title(ctx) }) }),
  describe: () => ({ create: { summary: "create", reads: [], writes: ["result"] } }),
});
`;

  it("follows a helper chain to ctx.payload", () => {
    const direct = scanSource("direct.ts", module("function title(ctx: Context) {\n  return ctx.payload.title;\n}"));
    expect(direct.facts.get("create")?.readsPayload).toBe(true);
    const twoHops = scanSource(
      "two-hops.ts",
      module(
        "function field(ctx: Context) {\n  return ctx.payload.title;\n}\nfunction title(ctx: Context) {\n  return field(ctx);\n}",
      ),
    );
    expect(twoHops.facts.get("create")?.readsPayload).toBe(true);
    const none = scanSource("none.ts", module("function title(ctx: Context) {\n  return ctx.params.title;\n}"));
    expect(none.facts.get("create")?.readsPayload).toBe(false);
  });

  it("reports a context key a step reads without declaring it", () => {
    const text = (reads: string, handler: string) => `export default defineModule({
  name: "a/b",
  steps: () => ({ create: ${handler} }),
  describe: () => ({ create: { summary: "create", reads: ${reads}, writes: [] } }),
});
`;
    const undeclared = scanSource(
      "undeclared.ts",
      text("[]", "async (ctx: Context) => ok({ ...ctx, result: ctx.identity })"),
    );
    expect(undeclaredReads(undeclared.facts.get("create")!)).toEqual(["identity"]);
    const optional = scanSource(
      "optional.ts",
      text('["identity?"]', "async (ctx: Context) => ok({ ...ctx, result: ctx.identity })"),
    );
    expect(undeclaredReads(optional.facts.get("create")!)).toEqual([]);
    const dotted = scanSource(
      "dotted.ts",
      text('["result.id"]', "async (ctx: Context) => ok({ ...ctx, result: ctx.result })"),
    );
    expect(undeclaredReads(dotted.facts.get("create")!)).toEqual([]);
    const templated = scanSource(
      "templated.ts",
      text("[`result.${path}`]", "async (ctx: Context) => ok({ ...ctx, result: ctx.result })"),
    );
    expect(undeclaredReads(templated.facts.get("create")!)).toEqual([]);
  });

  it("ignores the always-present keys and the context methods", () => {
    const text = `export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => (ctx.payload.id ? ctx.fail("VALIDATION", ctx.runId) : ctx.done(ctx.params.id)) }),
  describe: () => ({ create: { summary: "create", reads: [], writes: [] } }),
});
`;
    expect(undeclaredReads(scanSource("always.ts", text).facts.get("create")!)).toEqual([]);
  });

  it("follows a helper chain, a destructuring and an element access to an undeclared key", () => {
    const text = (handler: string, helpers: string) => `${helpers}
export default defineModule({
  name: "a/b",
  steps: () => ({ create: ${handler} }),
  describe: () => ({ create: { summary: "create", reads: [], writes: [] } }),
});
`;
    const chain = scanSource(
      "chain.ts",
      text(
        "async (ctx: Context) => ok({ ...ctx, result: outer(ctx) })",
        "function inner(ctx: Context) {\n  return ctx.token;\n}\nfunction outer(ctx: Context) {\n  return inner(ctx);\n}",
      ),
    );
    expect(undeclaredReads(chain.facts.get("create")!)).toEqual(["token"]);
    const destructured = scanSource(
      "destructured.ts",
      text(
        "async (ctx: Context) => {\n  const { identity, token: raw } = ctx;\n  return ok({ ...ctx, result: [identity, raw] });\n}",
        "",
      ),
    );
    expect(undeclaredReads(destructured.facts.get("create")!)).toEqual(["identity", "token"]);
    const element = scanSource(
      "element.ts",
      text('async (ctx: Context) => ok({ ...ctx, result: ctx["identity"] })', ""),
    );
    expect(undeclaredReads(element.facts.get("create")!)).toEqual(["identity"]);
  });

  it("follows an imported helper to the helpers of its own file", () => {
    const module = scanSource(
      join(PACKAGES, "media-default", "module.ts"),
      `import { expectTexts } from "./texts.steps.ts";
export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => expectTexts(ctx) }),
  describe: () => ({ create: { summary: "create", reads: [], writes: [] } }),
});
`,
    );
    const facts = module.facts.get("create")!;
    expect([...facts.contextPassedTo]).toEqual([]);
    expect([...facts.contextReads]).toContain("payload");
  });

  it("reports a context that goes to a callee it cannot follow, except ok", () => {
    const text = (handler: string) => `export default defineModule({
  name: "a/b",
  steps: () => ({ create: ${handler} }),
  describe: () => ({ create: { summary: "create", reads: [], writes: [] } }),
});
`;
    const opaque = scanSource("opaque.ts", text("async (ctx: Context) => ok({ ...ctx, result: external(ctx) })"));
    expect([...opaque.facts.get("create")!.contextPassedTo]).toEqual(["external"]);
    const method = scanSource("method.ts", text("async (ctx: Context) => ok({ ...ctx, result: helpers.read(ctx) })"));
    expect([...method.facts.get("create")!.contextPassedTo]).toEqual(["helpers.read"]);
    const passthrough = scanSource("passthrough.ts", text("async (ctx: Context) => ok(ctx)"));
    expect([...passthrough.facts.get("create")!.contextPassedTo]).toEqual([]);
  });

  it("counts Reflect.get with a literal key as a read of that key", () => {
    const text = (argument: string) => `export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => ok({ ...ctx, result: Reflect.get(ctx, ${argument}) }) }),
  describe: () => ({ create: { summary: "create", reads: [], writes: [] } }),
});
`;
    const literal = scanSource("literal.ts", text('"identity"'));
    expect(undeclaredReads(literal.facts.get("create")!)).toEqual(["identity"]);
    expect([...literal.facts.get("create")!.contextPassedTo]).toEqual([]);
    const computed = scanSource("computed.ts", text("key"));
    expect([...computed.facts.get("create")!.contextPassedTo]).toEqual(["Reflect.get"]);
  });

  it("counts a key declared in any branch of a conditional reads list as declared", () => {
    const text = `export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => ok({ ...ctx, result: ctx.identity }) }),
  describe: (limit) => ({ create: { summary: "create", reads: limit.on ? ["identity?"] : [], writes: [] } }),
});
`;
    expect(undeclaredReads(scanSource("conditional.ts", text).facts.get("create")!)).toEqual([]);
  });

  it("counts a key declared by either entry of a conditional description as declared", () => {
    const text = `export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => ok({ ...ctx, result: [ctx.identity, ctx.token] }) }),
  describe: () => ({ create: (arg) => (arg ? { summary: "one", reads: ["identity?"], writes: [] } : { summary: "other", reads: [], writes: [] }) }),
});
`;
    expect(undeclaredReads(scanSource("entries.ts", text).facts.get("create")!)).toEqual(["token"]);
  });

  it("requires a schema from every entry of a conditional description, and a stated additionalProperties from each", () => {
    const text = (one: string, other: string) => `export default defineModule({
  name: "a/b",
  steps: () => ({ create: async (ctx: Context) => ok({ ...ctx, result: ctx.payload.title }) }),
  describe: () => ({ create: (arg) => (arg ? { reads: ["payload"], writes: [], ${one} } : { reads: ["payload"], writes: [], ${other} }) }),
});
`;
    const facts = (one: string, other: string) => scanSource("entries.ts", text(one, other)).facts.get("create");
    expect(facts("query: {}", 'input: { type: "object", additionalProperties: false }')).toMatchObject({
      declared: true,
      literalInputWithoutAdditionalProperties: false,
    });
    expect(facts("query: {}", "summary: 1")?.declared).toBe(false);
    expect(facts("query: {}", 'input: { type: "object" }')?.literalInputWithoutAdditionalProperties).toBe(true);
  });

  it("reports a module.ts it cannot resolve as unscanned", () => {
    expect(scanSource("empty.ts", "export const nothing = 1;\n")).toMatchObject({ scanned: false, hasSteps: false });
  });
});
