import { parse, type ChildNode, type Root } from "postcss";

export interface CssDeclaration {
  readonly property: string;
  readonly value: string;
  readonly important: boolean;
}

export interface ClassRule {
  readonly classes: readonly string[];
  readonly declarations: readonly CssDeclaration[];
}

const CLASS_NAME = "-?[A-Za-z_\\u0080-\\uffff][\\w\\u0080-\\uffff-]*";
const PLAIN_CLASS_LIST = new RegExp(`^\\.${CLASS_NAME}(?:[ \\t\\n\\r\\f]*,[ \\t\\n\\r\\f]*\\.${CLASS_NAME})*$`);

function parseOrNull(css: string): Root | null {
  try {
    return parse(css);
  } catch {
    return null;
  }
}

function declarationsOf(nodes: readonly ChildNode[]): CssDeclaration[] {
  const declarations: CssDeclaration[] = [];
  for (const node of nodes) {
    if (node.type === "decl") declarations.push({ property: node.prop.toLowerCase(), value: node.value.trim(), important: node.important === true });
  }
  return declarations;
}

/**
 * The declarations of a `style` attribute in source order, with lower-cased property names. A value that does not
 * parse as a declaration list yields none.
 */
export function parseStyleAttribute(style: string): CssDeclaration[] {
  const root = parseOrNull(style);
  return root === null ? [] : declarationsOf(root.nodes);
}

/**
 * The top-level rules of a stylesheet whose selector list holds plain class selectors only (`.a`, `.a, .b`), in source
 * order. Other rules, @-rules and nested rules are left out; a stylesheet that does not parse yields none.
 */
export function parseClassRules(css: string): ClassRule[] {
  const root = parseOrNull(css);
  if (root === null) return [];
  const rules: ClassRule[] = [];
  for (const node of root.nodes) {
    if (node.type !== "rule" || !PLAIN_CLASS_LIST.test(node.selector)) continue;
    const classes = node.selector.split(",").map((selector) => selector.trim().slice(1));
    rules.push({ classes, declarations: declarationsOf(node.nodes) });
  }
  return rules;
}
