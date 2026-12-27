import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import { NOTES_CORRECTIONS, withCorrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { cleanSvg, sanitizeSvg } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const svg = (inside: string, attributes = "") => `<svg xmlns="http://www.w3.org/2000/svg"${attributes}>${inside}</svg>`;
const removedFrom = (text: string) => {
  const { svg: cleaned, removed } = cleanSvg(text);
  expect(cleaned).toBe(sanitizeSvg(text));
  return removed.map(
    ({ element, attribute, count }) => `${count} ${attribute === undefined ? "" : `${attribute} on `}<${element}>`,
  );
};

describe("what cleaning took out of an SVG", () => {
  it("counts elements by name, those inside of a removed one too, and attributes by name and element", () => {
    expect(
      removedFrom(
        svg(
          '<rect onload="a()"/><script>b()</script><rect onload="c()" data-name="d"/><foreignObject><div onclick="e()">f</div></foreignObject><image href="/g.png"/>',
        ),
      ),
    ).toEqual([
      "2 onload on <rect>",
      "1 data-name on <rect>",
      "1 <script>",
      "1 <foreignObject>",
      "1 <div>",
      "1 <image>",
    ]);
  });

  it("counts a reference to another document", () => {
    expect(
      removedFrom(
        svg(
          '<use href="https://a.example/b.svg#c"/><use href="#d"/><rect fill="url(//a.example/e)" stroke="url(#f)"/>',
        ),
      ),
    ).toEqual(["1 href on <use>", "1 fill on <rect>"]);
  });

  it("counts a style only when a part of it is not carried over to the elements", () => {
    expect(removedFrom(svg('<style>.a{fill:red}</style><rect class="a" style="stroke:blue;stroke-width:2"/>'))).toEqual(
      [],
    );
    expect(
      removedFrom(svg('<style type="text/css">.a{fill:red;}\n/* b */ .b,.c{opacity:.5}</style><rect class="a"/>')),
    ).toEqual([]);
    expect(removedFrom(svg("<style/><style> </style><rect style=''/>"))).toEqual([]);
    for (const css of [
      "rect{fill:red}",
      "@import url(a.css);",
      "@media print{.a{fill:red}}",
      ".a{cursor:pointer}",
      ".a{fill:url(//a.example/b)}",
      ".a{fill:red;.b{fill:blue}}",
      ".a{",
      ".a:hover{fill:red}",
    ])
      expect(removedFrom(svg(`<style>.z{fill:red}</style><style>${css}</style>`)), css).toEqual(["1 <style>"]);
    expect(removedFrom(svg('<style type="text/less">.a{fill:red}</style>'))).toEqual(["1 <style>"]);
    for (const style of ["cursor:pointer", "fill:red;enable-background:new", "fill:url(//a.example/b)", "}{"])
      expect(removedFrom(svg(`<rect style="fill:red"/><rect style="${style}"/>`)), style).toEqual([
        "1 style on <rect>",
      ]);
  });

  it("finds nothing in a file that is only spelled another way, and nothing in a cleaned one", () => {
    const same = [
      `<?xml version="1.0"?>\n<!DOCTYPE svg>\n<!-- a -->${svg("<!-- b --><title>c</title>\n", ' viewBox="0 0 1 1" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1"')}\n`,
      svg("<g id=''><path d='M0 0'></path></g><text>a &amp; b</text>"),
      svg('<rect WIDTH="1"/>'.replace("WIDTH", "width")),
    ];
    for (const text of same) expect(removedFrom(text), text).toEqual([]);
    expect(removedFrom(sanitizeSvg(svg('<a href="/b"><rect onload="c"/></a><script>d</script>')))).toEqual([]);
  });

  it("keeps the text of a CDATA section, and reads no markup in it", () => {
    const kept: [string, string][] = [
      ["<text><![CDATA[Label]]></text>", "<text>Label</text>"],
      [
        "<text>a<![CDATA[b > c & <b onclick='d()'>e</b> &amp;]]>f</text>",
        "<text>ab &gt; c &amp; &lt;b onclick='d()'&gt;e&lt;/b&gt; &amp;amp;f</text>",
      ],
      ["<text><![CDATA[a]]b]>c]]><![CDATA[]]><![CDATA[d]]></text>", "<text>a]]b]&gt;cd</text>"],
      ["<!-- <![CDATA[ --><text>a</text><!-- ]]> -->", "<text>a</text>"],
      ["<text>a &lt;![CDATA[b]]&gt;</text>", "<text>a &lt;![CDATA[b]]&gt;</text>"],
    ];
    for (const [inside, stored] of kept) {
      expect(cleanSvg(svg(inside)), inside).toEqual({ svg: svg(stored), removed: [] });
      expect(removedFrom(svg(stored)), stored).toEqual([]);
    }
    expect(cleanSvg("<svg><text><![CDATA[a</text><script>b()</script></svg>")).toEqual({
      svg: "<svg><text>a&lt;/text&gt;&lt;script&gt;b()&lt;/script&gt;&lt;/svg&gt;</text></svg>",
      removed: [],
    });
    expect(cleanSvg(svg('<script><![CDATA["</script><rect onload=c()/>"]]></script>'))).toEqual({
      svg: svg(""),
      removed: [{ element: "script", count: 1 }],
    });
    expect(removedFrom(svg("<style><![CDATA[.a{fill:red}/* > */]]></style><rect class='a'/>"))).toEqual([]);
  });

  it("counts what stands in front of the drawing, and a tag that is cut off at the end", () => {
    expect(removedFrom(`<rect/>${svg("<rect/>")}`)).toEqual(["1 <rect>"]);
    expect(removedFrom('<svg><rect width="1"/><path d="M0 0')).toEqual(["1 <path>"]);
    expect(removedFrom("<svg><rect width='1'/><path d='M0 0'")).toEqual(["1 <path>"]);
    expect(removedFrom("<svg><rect/><!-- <path")).toEqual([]);
  });

  it("takes a time that grows with the length of the file", () => {
    const measure = (count: number): number => {
      const text = svg(
        Array.from({ length: count }, (_, i) => `<x${i} y${i}="1"/><rect y${i}="1"/><!-- a --><![CDATA[b]]>`).join(""),
      );
      const start = performance.now();
      cleanSvg(text);
      return performance.now() - start;
    };
    measure(1000);
    expect(measure(20_000)).toBeLessThan(Math.max(measure(2000), 20) * 60);
  });
});

describe("sanitize.svg", () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const files = [
    { field: "file", filename: "a.svg", contentType: "image/svg+xml", data: encode(svg("<rect/>")) },
    { field: "file", filename: "b.png", contentType: "image/png", data: encode("<script>") },
    {
      field: "file",
      filename: "c.svg",
      contentType: "image/svg+xml",
      data: encode(svg("<rect/><script>steal()</script>")),
    },
  ];
  const clean = async (own: Partial<Context> = {}): Promise<Context> => {
    const steps = boundaryCast<Record<string, (ctx: Context) => Promise<{ value: Context }>>>(
      module.steps!(configSchema.parse({})),
      "host",
    );
    return (
      await steps.svg!({
        ...createContext({ trigger: { kind: "http", name: "test" }, body: {}, payload: {} }),
        files,
        ...own,
      })
    ).value;
  };
  const correction = {
    path: "/files/2",
    changes: ["disallowed-markup"],
    markup: { removed: [{ element: "script", count: 1 }], total: 1 },
  };

  it("notes each file something was taken out of, by its place", async () => {
    const ctx = await clean();
    expect(withCorrections(ctx, {})).toEqual({ _corrected: { corrections: [correction], total: 1 } });
    expect(ctx.files.map(({ filename }) => filename)).toEqual(["a.svg", "b.png", "c.svg"]);
    expect(withCorrections(await clean({ files: ctx.files }), {})).toEqual({});
  });

  it("reports it to an import about the item and the file, and never what was in it", async () => {
    const lines: TransferReportLine[] = [];
    await clean({ params: { id: "m1" }, transferJob: { mode: "import", report: (line) => void lines.push(line) } });
    expect(lines).toEqual([{ reason: "corrected", document: "m1", field: "file", ...correction }]);
  });

  it("declares that it notes corrections", () => {
    const described = boundaryCast<Record<string, { writes: string[] }>>(
      module.describe!(boundaryCast({}, "host")),
      "host",
    );
    expect(described.svg?.writes).toEqual(["files", NOTES_CORRECTIONS]);
  });
});
