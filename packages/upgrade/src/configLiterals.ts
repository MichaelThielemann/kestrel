import { basename, relative } from "node:path";
import {
  arrayElements,
  findAll,
  isAstNode,
  objectProperty,
  objectPropertyNodes,
  parseTs,
  propertyKeyName,
  span,
  stringValue,
  type AstNode,
} from "./ast.ts";
import { moduleListArray } from "./edits.ts";
import type { SourceRuleContext } from "./plugin.ts";
import { projectSourceFiles } from "./projectFiles.ts";
import { useToken } from "./useToken.ts";

const CONFIG_FILE = /^kestrel\.config\.(?:ts|mts|js|mjs)$/;

/** One parsed `kestrel.config.*` of the project. */
export interface ConfigFile {
  file: string;
  /** The file's path relative to the project root, for ids and messages. */
  relativePath: string;
  source: string;
  root: AstNode;
}

/** Every `kestrel.config.*` below the project that parses; a file that does not parse is left to the load tier. */
export function configFiles(ctx: Pick<SourceRuleContext, "root" | "scratch" | "readFile">): ConfigFile[] {
  const out: ConfigFile[] = [];
  for (const file of projectSourceFiles(ctx.scratch)) {
    if (!CONFIG_FILE.test(basename(file))) continue;
    const source = ctx.readFile(file);
    if (source === undefined) continue;
    try {
      out.push({ file, relativePath: relative(ctx.root, file), source, root: parseTs(source) });
    } catch {
      continue;
    }
  }
  return out;
}

/** The 1-based line and column of the character offset `pos` in `source`. */
export function positionOf(source: string, pos: number): { line: number; column: number } {
  const before = source.slice(0, pos);
  const lineStart = before.lastIndexOf("\n") + 1;
  return { line: before.split("\n").length, column: pos - lineStart + 1 };
}

/** The text of a string literal or a template literal without substitutions; `undefined` for any other node. */
export function literalText(node: AstNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  const plain = stringValue(node);
  if (plain !== undefined) return plain;
  if (node.type !== "TemplateLiteral") return undefined;
  const expressions: unknown[] = Array.isArray(node.expressions) ? node.expressions : [];
  const quasis: unknown[] = Array.isArray(node.quasis) ? node.quasis : [];
  const quasi = quasis[0];
  if (expressions.length > 0 || quasis.length !== 1 || !isAstNode(quasi)) return undefined;
  const value: unknown = quasi.value;
  const cooked = typeof value === "object" && value !== null && "cooked" in value ? value.cooked : undefined;
  return typeof cooked === "string" ? cooked : undefined;
}

/** The `config` object literals of the module-list entries of `source` whose `use` names the module `token` (`"content-default"`), with the entry's own node. */
export function moduleConfigObjects(source: string, token: string): AstNode[] {
  const array = moduleListArray(source);
  if (array === undefined) return [];
  const out: AstNode[] = [];
  for (const entry of arrayElements(array)) {
    if (entry.type !== "ObjectExpression") continue;
    const use = stringValue(objectProperty(entry, "use"));
    if (use === undefined || useToken(use) !== token) continue;
    const config = objectProperty(entry, "config");
    if (config?.type === "ObjectExpression") out.push(config);
  }
  return out;
}

/** One plain `key: value` property of an object literal: its name, its value and the property node itself. */
export interface NamedProperty {
  name: string;
  value: AstNode;
  property: AstNode;
}

/** The plain `key: value` properties of an object literal whose key reads as a name. */
export function namedProperties(obj: AstNode): NamedProperty[] {
  const out: NamedProperty[] = [];
  for (const property of objectPropertyNodes(obj)) {
    const name = propertyKeyName(property);
    const value = property.value;
    if (name !== undefined && isAstNode(value)) out.push({ name, value, property });
  }
  return out;
}

/** The elements of an array literal; none for `undefined` or any other node. */
export function arrayItems(node: AstNode | undefined): AstNode[] {
  return node === undefined ? [] : arrayElements(node);
}

/** Every object literal in `root` that has a plain property `key`. */
export function objectsWithProperty(root: AstNode, key: string): AstNode[] {
  return findAll(root, "ObjectExpression").filter((node) => objectProperty(node, key) !== undefined);
}

/** The start offset of `node` in its source. */
export function startOf(node: AstNode): number {
  return span(node).start;
}
