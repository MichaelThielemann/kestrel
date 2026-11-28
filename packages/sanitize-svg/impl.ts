import sanitizeHtml from "sanitize-html";
import { parseClassRules, parseStyleAttribute, type CssDeclaration } from "./css.ts";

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

function dropExternalReferences(tagName: string, attribs: sanitizeHtml.Attributes): sanitizeHtml.Tag {
  const attribs2: sanitizeHtml.Attributes = {};
  for (const [name, value] of Object.entries(attribs)) {
    if (HREF_ATTRIBUTES.has(name) && !value.startsWith("#")) continue;
    if (!HREF_ATTRIBUTES.has(name) && referencesOtherDocument(name, value)) continue;
    attribs2[name] = value;
  }
  return { tagName, attribs: attribs2 };
}

const STYLE_PROPERTIES = new Set([...PRESENTATION_ATTRIBUTES, "x", "y", "width", "height", "cx", "cy", "r", "rx", "ry"]);

const UNSAFE_DECLARATION = /[\\&!]|expression[ \t\n\r\f]*\(|javascript[ \t\n\r\f]*:/i;

const XML_WHITESPACE = /[ \t\n\r]+/;

interface Declared {
  readonly value: string;
  readonly important: boolean;
  readonly order: number;
}

type Declarations = Map<string, Declared>;

interface StyleSheet {
  readonly byClass: ReadonlyMap<string, Declarations>;
  readonly size: number;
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

function styleElementTexts(svg: string): string[] {
  const texts: string[] = [];
  sanitizeHtml(svg, {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    parser: { xmlMode: true },
    exclusiveFilter: (frame) => {
      if (frame.tag === "style" && isCss(frame.attribs["type"])) texts.push(frame.text);
      return false;
    },
  });
  return texts;
}

function collectStyleSheet(svg: string): StyleSheet {
  const byClass = new Map<string, Declarations>();
  let order = 0;
  for (const text of styleElementTexts(svg)) {
    for (const rule of parseClassRules(text)) {
      const winners: Declarations = new Map();
      for (const declaration of rule.declarations) {
        if (acceptable(declaration)) declare(winners, declaration.property, { value: declaration.value, important: declaration.important, order: order++ });
      }
      if (winners.size === 0) continue;
      for (const name of new Set(rule.classes)) {
        let declarations = byClass.get(name);
        if (declarations === undefined) {
          declarations = new Map();
          byClass.set(name, declarations);
        }
        for (const [property, declared] of winners) declare(declarations, property, declared);
      }
    }
  }
  return { byClass, size: order };
}

function withDeclaredStyles(attribs: sanitizeHtml.Attributes, sheet: StyleSheet): sanitizeHtml.Attributes {
  const { style, ...rest } = attribs;
  const declarations: Declarations = new Map();
  const classes = attribs["class"];
  if (classes !== undefined && sheet.byClass.size > 0) {
    for (const name of new Set(classes.split(XML_WHITESPACE))) {
      for (const [property, declared] of sheet.byClass.get(name) ?? []) declare(declarations, property, declared);
    }
  }
  if (style !== undefined) {
    let order = sheet.size;
    for (const declaration of parseStyleAttribute(style)) {
      if (acceptable(declaration)) declare(declarations, declaration.property, { value: declaration.value, important: declaration.important, order: order++ });
    }
  }
  for (const [property, declared] of declarations) rest[property] = declared.value;
  return rest;
}

function options(sheet: StyleSheet): sanitizeHtml.IOptions {
  return {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { "*": ALLOWED_ATTRIBUTES },
    allowedSchemes: [],
    nonTextTags: ["script", "style", "textarea", "option", "xmp", "foreignObject"],
    transformTags: { "*": (tagName, attribs) => dropExternalReferences(tagName, withDeclaredStyles(attribs, sheet)) },
    parser: { lowerCaseTags: false, lowerCaseAttributeNames: false },
  };
}

export function sanitizeSvg(svg: string): string {
  const cleaned = sanitizeHtml(svg, options(collectStyleSheet(svg))).trim();
  const start = cleaned.indexOf("<svg");
  if (start === -1) throw new Error("sanitize/svg: no svg root element");
  return cleaned.slice(start);
}

export function isSvg(contentType: string): boolean {
  return contentType.split(";", 1)[0]?.trim().toLowerCase() === "image/svg+xml";
}
