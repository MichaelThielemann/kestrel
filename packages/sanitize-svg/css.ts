import { failure } from "@michaelthielemann/kestrel/errors";
import { parse, type ChildNode, type Root } from "postcss";
import type { SvgReason } from "./reasons.ts";
import { SvgRefused } from "./refusal.ts";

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

/** The most rules, declarations and comments one style of a file may hold. A parser keeps an object for each, so 2 MiB of them take more than a gigabyte. */
export const STYLE_PARTS_LIMIT = 100_000;

const SYNTAX = /[{}@:;]|\/\*|\*\//g;

function partsOf(css: string): number {
  const found = new Map<string, number>();
  for (let match = SYNTAX.exec(css); match !== null; match = SYNTAX.exec(css))
    found.set(match[0], (found.get(match[0]) ?? 0) + 1);
  const count = (syntax: string): number => found.get(syntax) ?? 0;
  return (
    count("{") + count("@") + Math.min(count(":"), count(";") + count("}") + 1) + Math.min(count("/*"), count("*/"))
  );
}

function parseOrNull(css: string): Root | null {
  const parts = partsOf(css);
  if (parts > STYLE_PARTS_LIMIT) {
    throw new SvgRefused(
      failure(
        "VALIDATION",
        `sanitize/svg: the file is refused, because one of its styles holds ${parts} rules, declarations and comments, and at most ${STYLE_PARTS_LIMIT} are read`,
        {
          details: { reason: "style-too-complex" satisfies SvgReason, parts, limit: STYLE_PARTS_LIMIT },
          hint: "simplify the drawing, or export it with presentation attributes instead of styles",
        },
      ),
    );
  }
  try {
    return parse(css);
  } catch {
    return null;
  }
}

/** What was read of a piece of CSS, and whether that is all of it but its comments. */
export interface ReadCss<T> {
  readonly read: readonly T[];
  readonly isComplete: boolean;
}

const UNREAD = { read: [], isComplete: false } as const;

const isComment = (node: ChildNode): boolean => node.type === "comment";

function declarationsOf(nodes: readonly ChildNode[]): ReadCss<CssDeclaration> {
  const read: CssDeclaration[] = [];
  for (const node of nodes) {
    if (node.type === "decl")
      read.push({ property: node.prop.toLowerCase(), value: node.value.trim(), important: node.important === true });
  }
  return { read, isComplete: nodes.every((node) => node.type === "decl" || isComment(node)) };
}

/**
 * The declarations of a `style` attribute in source order, with lower-cased property names. A value that does not
 * parse as a declaration list yields none. Throws {@link SvgRefused} above {@link STYLE_PARTS_LIMIT}.
 */
export function parseStyleAttribute(style: string): ReadCss<CssDeclaration> {
  const root = parseOrNull(style);
  return root === null ? UNREAD : declarationsOf(root.nodes);
}

/**
 * The top-level rules of a stylesheet whose selector list holds plain class selectors only (`.a`, `.a, .b`), in source
 * order. Other rules, @-rules and nested rules are left out; a stylesheet that does not parse yields none. Throws
 * {@link SvgRefused} above {@link STYLE_PARTS_LIMIT}.
 */
export function parseClassRules(css: string): ReadCss<ClassRule> {
  const root = parseOrNull(css);
  if (root === null) return UNREAD;
  const read: ClassRule[] = [];
  let isComplete = true;
  for (const node of root.nodes) {
    if (node.type !== "rule" || !PLAIN_CLASS_LIST.test(node.selector)) {
      if (!isComment(node)) isComplete = false;
      continue;
    }
    const classes = node.selector.split(",").map((selector) => selector.trim().slice(1));
    const declarations = declarationsOf(node.nodes);
    if (!declarations.isComplete) isComplete = false;
    read.push({ classes, declarations: declarations.read });
  }
  return { read, isComplete };
}
