import { describe, it, expect } from "vitest";
import { sanitizeSvg } from "./impl.ts";

const svg = (body: string, rootAttributes = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg"${rootAttributes}>${body}</svg>`;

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
    expect(attributesOf(out, "f")).toMatchObject({
      filterUnits: "objectBoundingBox",
      "color-interpolation-filters": "sRGB",
    });
    expect(attributesOf(out, "blur")).toMatchObject({ in: "SourceAlpha", stdDeviation: "2", result: "blurred" });
    expect(attributesOf(out, "offset")).toMatchObject({ in: "blurred", dx: "1", dy: "1", result: "shifted" });
    expect(attributesOf(out, "composite")).toMatchObject({ in: "SourceGraphic", in2: "shifted", operator: "over" });
    expect(attributesOf(out, "flood")).toMatchObject({ "flood-color": "#334455", "flood-opacity": "0.5" });
    expect(attributesOf(out, "m")).toMatchObject({
      markerWidth: "4",
      markerHeight: "5",
      refX: "2",
      refY: "3",
      orient: "auto",
      markerUnits: "strokeWidth",
    });
    expect(attributesOf(out, "p")).toMatchObject({
      "stroke-miterlimit": "10",
      "stroke-dashoffset": "2",
      display: "inline",
      visibility: "hidden",
    });
    expect(attributesOf(out, "t")).toMatchObject({
      "font-style": "italic",
      "letter-spacing": "1",
      "text-decoration": "underline",
    });
  });

  it("drops a foreignObject together with its text", () => {
    const out = sanitizeSvg(
      svg(
        '<foreignObject width="10" height="10"><div>hidden words</div>loose words</foreignObject><rect id="r" width="1" height="1"/>',
      ),
    );
    expect(out).not.toContain("foreignObject");
    expect(out).not.toContain("hidden words");
    expect(out).not.toContain("loose words");
    expect(out).toContain('id="r"');
  });
});

describe("sanitizeSvg CSS from drawing programs", () => {
  it("turns the class rules of an Illustrator export into presentation attributes", () => {
    const out = sanitizeSvg(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<svg id="Layer_1" data-name="Layer 1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">' +
        "<defs><style>.cls-1{fill:#1d6fa5;}.cls-2{fill:none;stroke:#2b2b2b;stroke-miterlimit:10;stroke-width:2px;}" +
        ".cls-3{font-size:12px;font-family:'Open Sans', sans-serif;font-style:italic;}.cls-4{opacity:0.5;}</style></defs>" +
        "<title>Sample mark</title>" +
        '<rect id="box" class="cls-1" width="40" height="40"/>' +
        '<path id="line" class="cls-2" d="M50 5h60"/>' +
        '<text id="label" class="cls-3 cls-1" transform="translate(50 30)">Sample</text>' +
        '<g id="group" class="cls-4"><circle id="dot" class="cls-1" cx="5" cy="5" r="2"/></g>' +
        "</svg>",
    );
    expect(attributesOf(out, "box")).toMatchObject({ fill: "#1d6fa5", class: "cls-1" });
    expect(attributesOf(out, "line")).toMatchObject({
      fill: "none",
      stroke: "#2b2b2b",
      "stroke-miterlimit": "10",
      "stroke-width": "2px",
    });
    expect(attributesOf(out, "label")).toMatchObject({
      "font-size": "12px",
      "font-family": "'Open Sans', sans-serif",
      "font-style": "italic",
      fill: "#1d6fa5",
    });
    expect(attributesOf(out, "group")).toMatchObject({ opacity: "0.5" });
    expect(attributesOf(out, "dot")).toMatchObject({ fill: "#1d6fa5" });
    expect(out).not.toContain("<style");
    expect(out).not.toContain(" style=");
    expect(out).not.toContain("{");
  });

  it("reads a style element of type text/css whose rules sit in a CDATA section", () => {
    const out = sanitizeSvg(
      '<svg version="1.1" xmlns="http://www.w3.org/2000/svg" x="0px" y="0px" viewBox="0 0 50 50" style="enable-background:new 0 0 50 50;" xml:space="preserve">' +
        '<style type="text/css">\n<![CDATA[\n\t.st0{fill:#E30613;}\n\t.st1{fill:#FFFFFF;stroke:#000000;stroke-width:0.5;}\n]]>\n</style>' +
        '<circle id="c" class="st0" cx="25" cy="25" r="20"/><path id="p" class="st1" d="M10 10h5"/></svg>',
    );
    expect(attributesOf(out, "c")).toMatchObject({ fill: "#E30613" });
    expect(attributesOf(out, "p")).toMatchObject({ fill: "#FFFFFF", stroke: "#000000", "stroke-width": "0.5" });
    expect(out).not.toContain("enable-background");
    expect(out).not.toContain("CDATA");
  });

  it("turns the style attributes of an Inkscape export into presentation attributes and drops the rest", () => {
    const out = sanitizeSvg(
      '<svg width="210mm" height="297mm" viewBox="0 0 210 297" version="1.1" id="svg1" xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg">' +
        '<g id="layer1">' +
        '<rect style="fill:#e5a50a;fill-opacity:1;stroke:#1c71d8;stroke-width:0.264583;stroke-linecap:round;stroke-linejoin:round;stroke-miterlimit:4;stroke-dasharray:none;stroke-opacity:1;paint-order:stroke fill markers" id="rect1" width="50" height="30" x="10" y="10" />' +
        '<text xml:space="preserve" style="font-style:normal;font-weight:bold;font-size:10.5833px;line-height:1.25;font-family:\'DejaVu Sans\';-inkscape-font-specification:\'DejaVu Sans Bold\';letter-spacing:0px;fill:#000000;stroke:none;white-space:pre;shape-inside:url(#rect2)" x="12" y="50" id="text1">' +
        '<tspan id="tspan1" x="12" y="50" style="stroke-width:0.264583">Sample</tspan></text>' +
        "</g></svg>",
    );
    expect(attributesOf(out, "rect1")).toMatchObject({
      fill: "#e5a50a",
      "fill-opacity": "1",
      stroke: "#1c71d8",
      "stroke-width": "0.264583",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      "stroke-miterlimit": "4",
      "stroke-dasharray": "none",
      "stroke-opacity": "1",
      "paint-order": "stroke fill markers",
    });
    expect(attributesOf(out, "text1")).toMatchObject({
      "font-style": "normal",
      "font-weight": "bold",
      "font-size": "10.5833px",
      "font-family": "'DejaVu Sans'",
      "letter-spacing": "0px",
      fill: "#000000",
      stroke: "none",
    });
    expect(attributesOf(out, "tspan1")).toMatchObject({ "stroke-width": "0.264583" });
    for (const dropped of [" style=", "line-height", "inkscape", "white-space", "shape-inside"])
      expect(out).not.toContain(dropped);
  });

  it("lets a class rule override an attribute and the style attribute override both, later rules winning", () => {
    const out = sanitizeSvg(
      svg(
        "<style>.b{fill:#000001;stroke:#000011}.a{fill:#000002}.c{stroke:#000003}.c, .d{stroke-width:3}</style>" +
          '<rect id="attr" fill="#000009" width="1" height="1"/>' +
          '<rect id="cls" fill="#000009" class="a" width="1" height="1"/>' +
          '<rect id="order" class="a b" width="1" height="1"/>' +
          '<rect id="inline" fill="#000009" class="a" style="fill:#000004" width="1" height="1"/>' +
          '<rect id="list" class="d" width="1" height="1"/>' +
          '<rect id="lastwins" style="fill:#000005;fill:#000006" width="1" height="1"/>',
      ),
    );
    expect(attributesOf(out, "attr").fill).toBe("#000009");
    expect(attributesOf(out, "cls").fill).toBe("#000002");
    expect(attributesOf(out, "order")).toMatchObject({ fill: "#000002", stroke: "#000011" });
    expect(attributesOf(out, "inline").fill).toBe("#000004");
    expect(attributesOf(out, "list")["stroke-width"]).toBe("3");
    expect(attributesOf(out, "lastwins").fill).toBe("#000006");
  });

  it("lets an !important declaration win over a later normal one and drops the flag", () => {
    const out = sanitizeSvg(
      svg(
        '<style>.a{fill:#000001 !important}.b{stroke:#000002}</style><rect id="r" class="a b" style="fill:#000003;stroke:#000004 ! important" width="1" height="1"/>',
      ),
    );
    expect(attributesOf(out, "r")).toMatchObject({ fill: "#000001", stroke: "#000004" });
    expect(out).not.toContain("important");
    expect(out).not.toContain("!");
  });

  it("ignores comments in the stylesheet and in the style attribute", () => {
    const out = sanitizeSvg(
      svg(
        '<style>/* .a{fill:#000009} */.a{fill:/* x */#000001;/* stroke:#000008; */}</style><rect id="r" class="a" style="stroke-width:/**/2;/* opacity:0 */" width="1" height="1"/>',
      ),
    );
    expect(attributesOf(out, "r")).toMatchObject({ fill: "#000001", "stroke-width": "2" });
    expect(out).not.toContain("#000009");
    expect(out).not.toContain("#000008");
    expect(out).not.toContain("opacity");
    expect(out).not.toContain("/*");
  });

  it("applies a style element inside defs, after the elements it styles, and several style elements in order", () => {
    const out = sanitizeSvg(
      svg(
        '<rect id="r" class="a" width="1" height="1"/><defs><style>.a{fill:#000001}</style></defs><style>.a{stroke:#000002}</style>',
      ),
    );
    expect(attributesOf(out, "r")).toMatchObject({ fill: "#000001", stroke: "#000002" });
    expect(out).not.toContain("<style");
  });

  it("matches property names case-insensitively and class names case-sensitively", () => {
    const out = sanitizeSvg(
      svg(
        '<style>.a{FILL:#000001}.A{stroke:#000002}</style><rect id="r" class="a" style="Stroke-Width:2" width="1" height="1"/>',
      ),
    );
    expect(attributesOf(out, "r")).toMatchObject({ fill: "#000001", "stroke-width": "2" });
    expect(out).not.toContain("#000002");
  });

  it("keeps a url() that points to a fragment of the same file", () => {
    const out = sanitizeSvg(
      svg(
        '<defs><linearGradient id="g"><stop offset="0" style="stop-color:#000001;stop-opacity:0.5"/></linearGradient></defs>' +
          "<style>.a{fill:url(#g)}.b{stroke:url( '#g' )}</style>" +
          '<rect id="r" class="a b" style="mask:url(&quot;#g&quot;)" width="1" height="1"/>',
      ),
    );
    expect(attributesOf(out, "r")).toMatchObject({
      fill: "url(#g)",
      stroke: "url( '#g' )",
      mask: "url(&quot;#g&quot;)",
    });
    expect(out).toContain('stop-color="#000001"');
    expect(out).toContain('stop-opacity="0.5"');
  });
});

describe("sanitizeSvg CSS that must not survive", () => {
  const external = [
    "url(http://evil.example/x.svg#g)",
    "url('https://evil.example/x.svg#g')",
    'url( "http://evil.example/x.svg" )',
    "URL(http://evil.example/x.svg)",
    "url(//evil.example/x.svg)",
    "url(data:image/svg+xml;base64,AAAA)",
    "url(#g) url(http://evil.example/x.svg)",
    "\\75rl(http://evil.example/x.svg)",
    "u\\72l(http://evil.example/x.svg)",
    "url(\\'http://evil.example/x.svg\\')",
    "image-set('http://evil.example/a.png' 1x)",
    "cross-fade('http://evil.example/a.png', url(#g), 50%)",
    "expression(alert(1))",
    "EXPRESSION (alert(1))",
    "javascript:alert(1)",
    "url(javascript:alert(1))",
  ];

  it("drops a declaration that leaves the file or runs code and keeps the attribute it would override", () => {
    for (const value of external) {
      for (const property of ["fill", "stroke", "mask", "filter", "clip-path", "marker-end"]) {
        for (const body of [
          `<style>.a{${property}:${value}}</style><rect id="r" class="a" ${property}="#000001" width="1" height="1"/>`,
          `<rect id="r" style="${property}:${value.replace(/"/g, "&quot;")}" ${property}="#000001" width="1" height="1"/>`,
        ]) {
          const out = sanitizeSvg(svg(body));
          const label = `${property}: ${value} in ${body.startsWith("<style") ? "style element" : "style attribute"}`;
          expect(out, label).not.toContain("evil.example");
          expect(out, label).not.toContain("data:");
          expect(out, label).not.toMatch(/expression|javascript/i);
          expect(attributesOf(out, "r")[property], label).toBe("#000001");
        }
      }
    }
  });

  it("drops a font-family declaration with a CSS escape but keeps one that quotes a family name", () => {
    const out = sanitizeSvg(
      svg(
        '<style>.a{font-family:\\75rl(http://evil.example/x.svg)}.b{font-family:"Open Sans", serif}</style><text id="a" class="a">x</text><text id="b" class="b">y</text>',
      ),
    );
    expect(out).not.toContain("evil.example");
    expect(attributesOf(out, "a")["font-family"]).toBeUndefined();
    expect(attributesOf(out, "b")["font-family"]).toBe("&quot;Open Sans&quot;, serif");
  });

  it("escapes a quoted font-family name so that it cannot end the attribute", () => {
    const out = sanitizeSvg(svg(`<style>.a{font-family:'x" onload="alert(1)'}</style><text id="a" class="a">x</text>`));
    expect(attributesOf(out, "a")).not.toHaveProperty("onload");
    expect(attributesOf(out, "a")["font-family"]).toBe("'x&quot; onload=&quot;alert(1)'");
  });

  it("decodes character references before checking a declaration", () => {
    for (const body of [
      '<style>.a{fill:&#117;rl(http://evil.example/x.svg)}</style><rect id="r" class="a" width="1" height="1"/>',
      '<style>.a{fill:&#x75;rl(http://evil.example/x.svg)}</style><rect id="r" class="a" width="1" height="1"/>',
      '<rect id="r" style="fill:&#117;rl(http://evil.example/x.svg)" width="1" height="1"/>',
      '<rect id="r" style="fill:&amp;#117;rl(http://evil.example/x.svg)" width="1" height="1"/>',
      '<rect id="r" style="fill&#58;url(http://evil.example/x.svg)" width="1" height="1"/>',
    ]) {
      const out = sanitizeSvg(svg(body));
      expect(out, body).not.toContain("evil.example");
      expect(attributesOf(out, "r").fill, body).toBeUndefined();
    }
  });

  it("drops @-rules, @import included, but keeps the plain rules beside them", () => {
    const out = sanitizeSvg(
      svg(
        '<style>@import url(http://evil.example/a.css);@import "http://evil.example/b.css";@font-face{font-family:x;src:url(http://evil.example/f.woff)}' +
          "@media all{.a{stroke:#000009}}@supports (fill:red){.a{opacity:0}}.a{fill:#000001}</style>" +
          '<rect id="r" class="a" width="1" height="1"/>',
      ),
    );
    expect(attributesOf(out, "r").fill).toBe("#000001");
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("#000009");
    expect(out).not.toContain("opacity");
    expect(out).not.toContain("@");
  });

  it("applies a rule only when every selector in its list is a plain class selector", () => {
    const out = sanitizeSvg(
      svg(
        "<style>rect{fill:#a00001}#r{fill:#a00002}.a .b{fill:#a00003}.a.b{fill:#a00004}.a>.b{fill:#a00005}.b:hover{fill:#a00006}" +
          "[class=b]{fill:#a00007}*{fill:#a00008}.a\\:b{fill:#a00009}.a/**/.b{fill:#a0000a}.a{.b{fill:#a0000b}}svg .b{fill:#a0000c}" +
          ".b::before{fill:#a0000d}:is(.b){fill:#a0000e}.b, rect{fill:#a0000f}.b,{fill:#a00010}.b , .c{stroke:#000001}</style>" +
          '<g class="a"><rect id="r" class="b a:b constructor __proto__" width="1" height="1"/></g>',
      ),
    );
    expect(out).not.toMatch(/#a000[0-9a-f]{2}/);
    expect(attributesOf(out, "r").stroke).toBe("#000001");
  });

  it("drops properties that have no presentation attribute", () => {
    const out = sanitizeSvg(
      svg(
        "<style>.a{behavior:url(#x);-moz-binding:url(http://evil.example/x.xml#b);position:absolute;content:'x';mix-blend-mode:multiply;--brand:#a00001;cursor:url(http://evil.example/c.cur),auto;background:url(http://evil.example/b.png);href:#x;class:b;id:z}</style>" +
          '<rect id="r" class="a" style="background-image:url(http://evil.example/b.png);list-style:url(http://evil.example/l.png);xlink:href:#x;onload:alert(1);f\\69ll:#a00002" width="1" height="1"/>',
      ),
    );
    expect(out).not.toContain("evil.example");
    for (const dropped of [
      "behavior",
      "binding",
      "position",
      "content",
      "mix-blend-mode",
      "--brand",
      "#a00001",
      "cursor",
      "background",
      "list-style",
      "onload",
      "#a00002",
      'href="#x"',
      'id="z"',
      'class="b"',
    ]) {
      expect(out, dropped).not.toContain(dropped);
    }
  });

  it("ignores a style element of another type and an unparsable stylesheet or style attribute", () => {
    const out = sanitizeSvg(
      svg(
        '<style type="text/less">.a{fill:#a00001}</style><style>.b{fill:#a00002</style>' +
          '<rect id="r" class="a b" style="fill:#a00003} .c{fill:#a00004" width="1" height="1"/>',
      ),
    );
    expect(out).not.toMatch(/#a000[0-9a-f]{2}/);
    expect(attributesOf(out, "r").fill).toBeUndefined();
  });

  it("keeps neither a style element nor a style attribute nor the CSS text", () => {
    const out = sanitizeSvg(
      svg(
        '<style>.a{fill:#000001}</style><defs><style>.b{stroke:#000002}</style></defs><rect id="r" class="a b" style="opacity:0.5" width="1" height="1"/>',
      ),
    );
    expect(out).not.toContain("<style");
    expect(out).not.toContain(" style=");
    expect(out).not.toContain(".a{");
    expect(out).not.toContain(".b{");
  });

  it("handles very long stylesheets and style attributes in linear time", () => {
    const cases = (n: number): string[] => [
      svg(`<style>${".a,".repeat(n * 2)}.a{fill:#000001}</style><rect id="r" class="a" width="1" height="1"/>`),
      svg(
        `<style>${".a{fill:#000001}".repeat(n)}</style><rect id="r" class="${"a ".repeat(n)}" width="1" height="1"/>`,
      ),
      svg(`<rect id="r" style="${"fill:url(#a;".repeat(n)}" width="1" height="1"/>`),
      svg(`<rect id="r" style="fill:${"url( ".repeat(n)}" width="1" height="1"/>`),
      svg(`<style>${"{".repeat((n * 2) / 5)}</style><rect id="r" width="1" height="1"/>`),
      svg(`<style>.a{fill:${"/*".repeat(n * 2)}}</style><rect id="r" class="a" width="1" height="1"/>`),
      svg(`<rect id="r" style="${";".repeat(n * 4)}fill:#000001" width="1" height="1"/>`),
    ];
    const cpuMs = (input: string): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const started = process.cpuUsage();
        const out = sanitizeSvg(input);
        const spent = process.cpuUsage(started);
        expect(out).toContain('id="r"');
        best = Math.min(best, (spent.user + spent.system) / 1000);
      }
      return best;
    };
    const small = cases(12_500);
    const large = cases(50_000);
    small.forEach((input, index) => {
      const largeInput = large[index]!;
      const smallCost = cpuMs(input);
      const largeCost = cpuMs(largeInput);
      expect(largeCost, largeInput.slice(40, 80)).toBeLessThan(1500);
      expect(largeCost, input.slice(40, 80)).toBeLessThan(smallCost * 10 + 100);
    });
  });
});
