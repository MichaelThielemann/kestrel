import { describe, it, expect } from "vitest";
import { sanitizeSvg } from "./impl.ts";

const svg = (body: string, rootAttributes = "") => `<svg xmlns="http://www.w3.org/2000/svg"${rootAttributes}>${body}</svg>`;

function attributesOf(out: string, id: string): Record<string, string> {
  const tag = new RegExp(`<[A-Za-z]+\\b[^>]*\\sid="${id}"[^>]*>`).exec(out)?.[0];
  if (tag === undefined) throw new Error(`no element with id ${id} in ${out}`);
  const attributes: Record<string, string> = {};
  for (const match of tag.matchAll(/\s([A-Za-z_:][\w:.-]*)="([^"]*)"/g)) attributes[match[1]!] = match[2]!;
  return attributes;
}

describe("sanitizeSvg presentation attributes", () => {
  it("keeps filter, marker, text and display attributes", () => {
    const out = sanitizeSvg(
      svg(
        '<defs><filter id="f" x="-10%" y="-10%" width="120%" height="120%" filterUnits="objectBoundingBox" color-interpolation-filters="sRGB">' +
          '<feGaussianBlur id="blur" in="SourceAlpha" stdDeviation="2" result="blurred"/>' +
          '<feOffset id="offset" in="blurred" dx="1" dy="1" result="shifted"/>' +
          '<feComposite id="composite" in="SourceGraphic" in2="shifted" operator="over"/>' +
          '<feFlood id="flood" flood-color="#334455" flood-opacity="0.5"/>' +
          "</filter>" +
          '<marker id="m" markerWidth="4" markerHeight="5" refX="2" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0 0L4 2L0 4z"/></marker></defs>' +
          '<path id="p" d="M0 0L10 10" stroke-miterlimit="10" stroke-dashoffset="2" display="inline" visibility="hidden" marker-end="url(#m)"/>' +
          '<text id="t" font-style="italic" letter-spacing="1" text-decoration="underline">Sample</text>',
      ),
    );
    expect(attributesOf(out, "f")).toMatchObject({ filterUnits: "objectBoundingBox", "color-interpolation-filters": "sRGB" });
    expect(attributesOf(out, "blur")).toMatchObject({ in: "SourceAlpha", stdDeviation: "2", result: "blurred" });
    expect(attributesOf(out, "offset")).toMatchObject({ in: "blurred", dx: "1", dy: "1", result: "shifted" });
    expect(attributesOf(out, "composite")).toMatchObject({ in: "SourceGraphic", in2: "shifted", operator: "over" });
    expect(attributesOf(out, "flood")).toMatchObject({ "flood-color": "#334455", "flood-opacity": "0.5" });
    expect(attributesOf(out, "m")).toMatchObject({ markerWidth: "4", markerHeight: "5", refX: "2", refY: "3", orient: "auto", markerUnits: "strokeWidth" });
    expect(attributesOf(out, "p")).toMatchObject({ "stroke-miterlimit": "10", "stroke-dashoffset": "2", display: "inline", visibility: "hidden" });
    expect(attributesOf(out, "t")).toMatchObject({ "font-style": "italic", "letter-spacing": "1", "text-decoration": "underline" });
  });

  it("drops a foreignObject together with its text", () => {
    const out = sanitizeSvg(svg('<foreignObject width="10" height="10"><div>hidden words</div>loose words</foreignObject><rect id="r" width="1" height="1"/>'));
    expect(out).not.toContain("foreignObject");
    expect(out).not.toContain("hidden words");
    expect(out).not.toContain("loose words");
    expect(out).toContain('id="r"');
  });
});
