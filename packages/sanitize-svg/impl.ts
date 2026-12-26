import sanitizeHtml from "sanitize-html";
import { failure } from "@michaelthielemann/kestrel/errors";
import { cutOffElement, nestingGuard, tallyMarkup, type MarkupPart, type MarkupTally } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import { parseClassRules, parseStyleAttribute, type CssDeclaration } from "./css.ts";
import { SvgRefused } from "./refusal.ts";

/** How many bytes a file may have, and how many its styles may take once they are copied to the elements, where no other limit is given. */
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

const FILTER_PRIMITIVES = [
  "feBlend",
  "feColorMatrix",
  "feComponentTransfer",
  "feComposite",
  "feConvolveMatrix",
  "feDiffuseLighting",
  "feDisplacementMap",
  "feDropShadow",
  "feFlood",
  "feFuncA",
  "feFuncB",
  "feFuncG",
  "feFuncR",
  "feGaussianBlur",
  "feMerge",
  "feMergeNode",
  "feMorphology",
  "feOffset",
  "feSpecularLighting",
  "feSpotLight",
  "fePointLight",
  "feDistantLight",
  "feTile",
  "feTurbulence",
];

const ALLOWED_TAGS = [
  "svg",
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "defs",
  "use",
  "symbol",
  "clipPath",
  "mask",
  "linearGradient",
  "radialGradient",
  "stop",
  "pattern",
  "marker",
  "title",
  "desc",
  "filter",
  ...FILTER_PRIMITIVES,
];

const PRESENTATION_ATTRIBUTES = [
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "stroke-opacity",
  "opacity",
  "clip-path",
  "clip-rule",
  "mask",
  "mask-type",
  "filter",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-variant",
  "font-stretch",
  "letter-spacing",
  "word-spacing",
  "text-decoration",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "baseline-shift",
  "writing-mode",
  "direction",
  "unicode-bidi",
  "stop-color",
  "stop-opacity",
  "flood-color",
  "flood-opacity",
  "lighting-color",
  "color",
  "color-interpolation",
  "color-interpolation-filters",
  "display",
  "visibility",
  "overflow",
  "marker-start",
  "marker-mid",
  "marker-end",
  "paint-order",
  "vector-effect",
  "shape-rendering",
  "text-rendering",
  "image-rendering",
  "transform",
];

const FILTER_ATTRIBUTES = [
  "filterUnits",
  "primitiveUnits",
  "in",
  "in2",
  "result",
  "stdDeviation",
  "dx",
  "dy",
  "mode",
  "operator",
  "k1",
  "k2",
  "k3",
  "k4",
  "type",
  "values",
  "tableValues",
  "slope",
  "intercept",
  "amplitude",
  "exponent",
  "baseFrequency",
  "numOctaves",
  "seed",
  "stitchTiles",
  "scale",
  "xChannelSelector",
  "yChannelSelector",
  "radius",
  "order",
  "kernelMatrix",
  "kernelUnitLength",
  "divisor",
  "bias",
  "targetX",
  "targetY",
  "edgeMode",
  "preserveAlpha",
  "surfaceScale",
  "diffuseConstant",
  "specularConstant",
  "specularExponent",
  "azimuth",
  "elevation",
  "z",
  "pointsAtX",
  "pointsAtY",
  "pointsAtZ",
  "limitingConeAngle",
];

const ALLOWED_ATTRIBUTES = [
  "id",
  "class",
  "viewBox",
  "width",
  "height",
  "x",
  "y",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "fx",
  "fy",
  "fr",
  "d",
  "points",
  "pathLength",
  "x1",
  "y1",
  "x2",
  "y2",
  "rotate",
  "textLength",
  "lengthAdjust",
  "offset",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "patternUnits",
  "patternContentUnits",
  "patternTransform",
  "clipPathUnits",
  "maskUnits",
  "maskContentUnits",
  "markerWidth",
  "markerHeight",
  "markerUnits",
  "refX",
  "refY",
  "orient",
  "version",
  "xmlns",
  "xmlns:xlink",
  "xml:space",
  "preserveAspectRatio",
  "href",
  "xlink:href",
  ...PRESENTATION_ATTRIBUTES,
  ...FILTER_ATTRIBUTES,
];

const KEPT_TAGS = new Set(ALLOWED_TAGS);
const KEPT_ATTRIBUTES = new Set(ALLOWED_ATTRIBUTES);

const HREF_ATTRIBUTES = new Set(["href", "xlink:href"]);

const URL_FUNCTION = /url\s*\([ \t\n\r\f]*["']?[ \t\n\r\f]*(.?)/gi;

const FRAGMENT_URL = /url\s*\([ \t\n\r\f]*(?:(["'])[ \t\n\r\f]*)?#[^()"' \t\n\r\f]*\1[ \t\n\r\f]*\)/gi;
const IMAGE_FUNCTION = /(?:image-set|cross-fade|element|image|src)\s*\(/i;

function referencesOtherDocument(name: string, value: string): boolean {
  for (const match of value.matchAll(URL_FUNCTION)) if (match[1] !== "#") return true;
  if (name === "font-family") return false;
  const rest = value.replace(FRAGMENT_URL, "");
  return /["']/.test(rest) || IMAGE_FUNCTION.test(rest) || value.includes("\\");
}

function isExternalReference(name: string, value: string): boolean {
  return HREF_ATTRIBUTES.has(name) ? !value.startsWith("#") : referencesOtherDocument(name, value);
}

function dropExternalReferences(tagName: string, attribs: sanitizeHtml.Attributes): sanitizeHtml.Tag {
  return { tagName, attribs: Object.fromEntries(Object.entries(attribs).filter(([name, value]) => !isExternalReference(name, value))) };
}

const STYLE_PROPERTIES = new Set([...PRESENTATION_ATTRIBUTES, "x", "y", "width", "height", "cx", "cy", "r", "rx", "ry"]);

const UNSAFE_DECLARATION = /[\\&!]|expression[ \t\n\r\f]*\(|javascript[ \t\n\r\f]*:/i;

const XML_WHITESPACE = /[ \t\n\r]+/;

const COMMENT_OR_SECTION = /<!(?:--|\[CDATA\[)/g;
const SECTION_START = "<![CDATA[";
const SECTION_END = "]]>";
const COMMENT_END = "-->";

function escaped(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function sectionsAsText(svg: string): string {
  if (!svg.includes(SECTION_START)) return svg;
  const starts = new RegExp(COMMENT_OR_SECTION);
  let read = "";
  let at = 0;
  for (let start = starts.exec(svg); start !== null; start = starts.exec(svg)) {
    const isSection = start[0] === SECTION_START;
    const inside = starts.lastIndex;
    const end = svg.indexOf(isSection ? SECTION_END : COMMENT_END, inside);
    if (end === -1 && !isSection) break;
    const after = end === -1 ? svg.length : end + SECTION_END.length;
    read += isSection ? svg.slice(at, start.index) + escaped(svg.slice(inside, end === -1 ? undefined : end)) : svg.slice(at, after);
    at = after;
    starts.lastIndex = after;
  }
  return read + svg.slice(at);
}

interface Declared {
  readonly value: string;
  readonly important: boolean;
  readonly order: number;
}

type Declarations = Map<string, Declared>;

interface StyleSheet {
  readonly rulesOf: ReadonlyMap<string, readonly Declarations[]>;
  readonly size: number;
  readonly incomplete: number;
}

function declare(declarations: Declarations, property: string, candidate: Declared): void {
  const current = declarations.get(property);
  if (current !== undefined && (current.important !== candidate.important ? current.important : current.order > candidate.order)) return;
  declarations.set(property, candidate);
}

function acceptable({ property, value }: CssDeclaration): boolean {
  return STYLE_PROPERTIES.has(property) && value !== "" && !UNSAFE_DECLARATION.test(value) && !referencesOtherDocument(property, value);
}

function isCss(type: string | undefined): boolean {
  return type === undefined || ["", "text/css"].includes(type.trim().toLowerCase());
}

function styleElements(svg: string): Array<{ text: string; type: string | undefined }> {
  const found: Array<{ text: string; type: string | undefined }> = [];
  sanitizeHtml(svg, {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    parseStyleAttributes: false,
    ...nestingGuard(),
    parser: { xmlMode: true },
    exclusiveFilter: (frame) => {
      if (frame.tag === "style") found.push({ text: frame.text, type: frame.attribs["type"] });
      return false;
    },
  });
  return found;
}

function collectStyleSheet(svg: string): StyleSheet {
  const rulesOf = new Map<string, Declarations[]>();
  let order = 0;
  let incomplete = 0;
  for (const { text, type } of styleElements(svg)) {
    if (!isCss(type)) {
      if (text.trim() !== "") incomplete += 1;
      continue;
    }
    const rules = parseClassRules(text);
    if (!rules.isComplete || !rules.read.every(({ declarations }) => declarations.every(acceptable))) incomplete += 1;
    for (const rule of rules.read) {
      const winners: Declarations = new Map();
      for (const declaration of rule.declarations) {
        if (acceptable(declaration)) declare(winners, declaration.property, { value: declaration.value, important: declaration.important, order: order++ });
      }
      if (winners.size === 0) continue;
      for (const name of new Set(rule.classes)) {
        const rules = rulesOf.get(name);
        if (rules === undefined) rulesOf.set(name, [winners]);
        else rules.push(winners);
      }
    }
  }
  return { rulesOf, size: order, incomplete };
}

function attributeBytes(declarations: Declarations): number {
  let bytes = 0;
  for (const [property, { value }] of declarations) bytes += Buffer.byteLength(` ${property}="${value}"`);
  return bytes;
}

interface ClassStyles {
  readonly declarations: Declarations;
  readonly bytes: number;
}

function styleCopies({ rulesOf }: StyleSheet, limit: number) {
  const merged = new Map<string, ClassStyles>();
  let copied = 0;
  const mergedOf = (name: string): ClassStyles | undefined => {
    const known = merged.get(name);
    const rules = rulesOf.get(name);
    if (known !== undefined || rules === undefined) return known;
    const declarations: Declarations = new Map();
    for (const rule of rules) for (const [property, declared] of rule) declare(declarations, property, declared);
    const bytes = attributeBytes(declarations);
    const styles = { declarations: copied + bytes > limit ? new Map<string, Declared>() : declarations, bytes };
    merged.set(name, styles);
    return styles;
  };
  return {
    of(classes: string): Declarations {
      const declarations: Declarations = new Map();
      if (rulesOf.size === 0) return declarations;
      for (const name of new Set(classes.split(XML_WHITESPACE))) {
        const styles = mergedOf(name);
        copied += styles?.bytes ?? 0;
        if (styles === undefined || copied > limit) continue;
        for (const [property, declared] of styles.declarations) declare(declarations, property, declared);
      }
      return declarations;
    },
    settle(): void {
      if (copied <= limit) return;
      throw new SvgRefused(
        failure("PAYLOAD_TOO_LARGE", `sanitize/svg: the file is refused, because its styles take ${copied} bytes once they are copied to the elements that use them, and at most ${limit} are allowed; the file itself is not too large`, {
          details: { reason: "copied-styles-too-large", bytes: copied, limit },
          hint: "set the style on a group instead of on each element in it, or raise maxBytes of sanitize/svg",
        }),
      );
    },
  };
}

type StyleCopies = ReturnType<typeof styleCopies>;

function withDeclaredStyles(attribs: sanitizeHtml.Attributes, sheet: StyleSheet, copies: StyleCopies): sanitizeHtml.Attributes {
  const { style, ...rest } = attribs;
  const declarations = copies.of(attribs["class"] ?? "");
  if (style !== undefined) {
    let order = sheet.size;
    for (const declaration of parseStyleAttribute(style).read) {
      if (acceptable(declaration)) declare(declarations, declaration.property, { value: declaration.value, important: declaration.important, order: order++ });
    }
  }
  for (const [property, declared] of declarations) rest[property] = declared.value;
  return rest;
}

function isCarriedOver(style: string): boolean {
  const { read, isComplete } = parseStyleAttribute(style);
  return isComplete && read.every(acceptable);
}

function namesOf(attribs: sanitizeHtml.Attributes): string[] {
  return Object.entries(attribs).flatMap(([name, value]) => ((name === "style" ? isCarriedOver(value) : value === "" && KEPT_ATTRIBUTES.has(name)) ? [] : [name]));
}

const PARSER = { lowerCaseTags: false, lowerCaseAttributeNames: false };

function options(sheet: StyleSheet, tally: MarkupTally, copies: StyleCopies): sanitizeHtml.IOptions {
  let hasRoot = false;
  return {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { "*": ALLOWED_ATTRIBUTES },
    allowedSchemes: [],
    nonTextTags: ["script", "style", "textarea", "option", "xmp", "foreignObject"],
    transformTags: {
      "*": (tagName, attribs) => {
        const stored = dropExternalReferences(tagName, withDeclaredStyles(attribs, sheet, copies));
        hasRoot ||= tagName === "svg";
        if (hasRoot && KEPT_TAGS.has(tagName)) tally.kept(tagName, namesOf(attribs), stored.attribs);
        return stored;
      },
    },
    parser: PARSER,
  };
}

function opensIn(svg: string): string[] {
  const opened: string[] = [];
  sanitizeHtml(svg, { allowedTags: [], onOpenTag: (tagName) => void opened.push(tagName), parser: PARSER });
  return opened;
}

/**
 * `file` cleaned, and the elements and attributes that were taken out, in the order the elements first stand in it. A
 * `style` counts only when a part of it was not carried over to the elements as attributes, a tag that is cut off at the
 * end of the file counts as an element, and comments, declarations and allowed attributes without a value count as nothing.
 * The text of a CDATA section is kept as escaped text. Throws `SvgRefused` for a file whose styles hold too many
 * rules, or take more than `maxBytes` once they are copied to the elements, and `MarkupTooDeep` for one whose elements
 * nest deeper than `MARKUP_DEPTH_LIMIT` of `kestrel-contracts/helpers/markup`.
 */
export function cleanSvg(file: string, maxBytes = DEFAULT_MAX_BYTES): { svg: string; removed: MarkupPart[] } {
  const svg = sectionsAsText(file);
  const sheet = collectStyleSheet(svg);
  const tally = tallyMarkup();
  const copies = styleCopies(sheet, maxBytes);
  const nesting = nestingGuard();
  let opened = 0;
  let unreadStyles = sheet.incomplete;
  const cleaned = sanitizeHtml(svg, {
    ...options(sheet, tally, copies),
    onOpenTag: (tagName) => {
      nesting.onOpenTag();
      opened += 1;
      if (tagName !== "style" || unreadStyles > 0) tally.opened(tagName);
      if (tagName === "style") unreadStyles -= 1;
    },
    onCloseTag: nesting.onCloseTag,
  }).trim();
  copies.settle();
  const start = cleaned.indexOf("<svg");
  if (start === -1) throw new Error("sanitize/svg: no svg root element");
  const cutOff = cutOffElement(svg, opened, opensIn);
  return { svg: cleaned.slice(start), removed: [...tally.parts(), ...(cutOff === undefined ? [] : [{ element: cutOff, count: 1 }])] };
}

export function sanitizeSvg(svg: string): string {
  return cleanSvg(svg).svg;
}

export function isSvg(contentType: string): boolean {
  return contentType.split(";", 1)[0]?.trim().toLowerCase() === "image/svg+xml";
}
