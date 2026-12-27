import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import {
  NOTES_CORRECTIONS,
  withCorrections,
  type Corrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { markupLoss } from "@michaelthielemann/kestrel-contracts/helpers/markup";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import { cleanHtml, correctedHtml, sanitize } from "./sanitize.ts";
import { createValidator } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const html = { type: "string", format: "html" };
const removedFrom = (text: string) => {
  const [correction] = correctedHtml("/text", cleanHtml(text));
  return markupLoss(correction?.markup ?? []).removed.map(
    ({ element, attribute, count }) => `${count} ${attribute === undefined ? "" : `${attribute} on `}<${element}>`,
  );
};

describe("what cleaning took out of a text", () => {
  it("counts elements by name, and attributes by name and element", () => {
    expect(
      removedFrom(
        '<p onclick="a()">a</p><script>b()</script><p onclick="c()" style="color:red">d</p><script src="/e.js"></script>',
      ),
    ).toEqual(["2 onclick on <p>", "1 style on <p>", "2 <script>"]);
    expect(
      removedFrom('<a href="javascript:a()">a</a><a href="/b">b</a><img src="//c.example/c.png"><h2 id="1">d</h2>'),
    ).toEqual(["1 href on <a>", "1 src on <img>", "1 id on <h2>"]);
  });

  it("counts the start of a numbered list that is no whole number, and what else would number it", () => {
    expect(cleanHtml('<ol start="3"><li>a</li></ol><OL START=-1><li>b</li></OL>').html).toBe(
      '<ol start="3"><li>a</li></ol><ol start="-1"><li>b</li></ol>',
    );
    expect(removedFrom('<ol start="3"><li>a</li></ol><OL START=-1><li>b</li></OL><ol start="">c</ol>')).toEqual([]);
    expect(removedFrom('<ol start="NaN" reversed><li value="4">a</li></ol><ul start="2"></ul>')).toEqual([
      "1 start on <ol>",
      "1 reversed on <ol>",
      "1 value on <li>",
      "1 start on <ul>",
    ]);
    expect(removedFrom(`<ol start="${"9".repeat(9)}">a</ol><ol start="${"9".repeat(10)}">b</ol>`)).toEqual([
      "1 start on <ol>",
    ]);
  });

  it("counts the type of a numbered list that is none of the five, and tells small letters from capital ones", () => {
    const lettered = '<ol type="a"><li>a</li></ol><ol type="A" start="4"><li>b</li></ol>';
    expect(cleanHtml(lettered)).toEqual({ html: lettered, removed: [] });
    expect(
      removedFrom('<ol type="disc" start="2"><li type="a">a</li></ol><ul type="a"></ul><ol type="">b</ol>'),
    ).toEqual(["1 type on <ol>", "1 type on <li>", "1 type on <ul>"]);
  });

  it("names no attribute of an element that is taken out itself", () => {
    expect(removedFrom('<iframe src="https://a.example" allow="b"></iframe><font color="red">c</font>')).toEqual([
      "1 <iframe>",
      "1 <font>",
    ]);
    expect(removedFrom('<p lang="en">a</p><option><p lang="de">b</p></option>')).toEqual(["1 <p>", "1 <option>"]);
  });

  it("names a tag that is cut off at the end, since everything from there on is gone", () => {
    expect(removedFrom("a <b c")).toEqual(["1 <b>"]);
    expect(removedFrom('<p>a</p> <b title="x')).toEqual(["1 <b>"]);
    expect(removedFrom("<b>a</b><b>c</b> <b onclick='x")).toEqual(["1 <b>"]);
    expect(removedFrom('<p><a href="/x>link</a> and more</p>')).toEqual(["1 <a>"]);
    expect(removedFrom("<p>a</p><img src=")).toEqual(["1 <img>"]);
  });

  it("finds nothing in a text that is only spelled another way", () => {
    const same = [
      "",
      "a & b",
      "1 < 2",
      "a <3",
      "&nbsp;",
      "<P>a</P>",
      "a<br/>b",
      "<p class=x>a",
      "<p class='' lang=\"\">a</p>",
      "<img src='/a.png' alt=''>",
      '<a target="_blank" href="/a">a</a>',
      '<a target="_blank" rel="opener" href="/a">a</a>',
      "</b>a",
      "a</p>b",
      "<!-- a -->b",
      "a <!-- b",
      "&lt;script&gt;",
      "<p>a</p\n>",
      '<h2 ID="a">b</h2>',
      '<a href="">a</a>',
    ];
    for (const text of same) expect(removedFrom(text), text).toEqual([]);
  });

  it("finds nothing in a cleaned text", () => {
    for (const text of ['<p onclick="a()">a</p>', "a <b c", "<custom-tag>b</custom-tag>"])
      expect(removedFrom(sanitize(text)), text).toEqual([]);
  });

  it("takes a name that is one of an object's own members", () => {
    expect(removedFrom('<constructor>a</constructor><p constructor="b" tostring="c" hasownproperty>e</p>')).toEqual([
      "1 <constructor>",
      "1 constructor on <p>",
      "1 tostring on <p>",
      "1 hasownproperty on <p>",
    ]);
  });

  it("takes a time that grows with the length of the text", () => {
    const measure = (count: number): number => {
      const text = Array.from({ length: count }, (_, i) => `<x${i} y${i}="1"></x${i}><p a${i}="1" b="1"></p>`).join("");
      const start = performance.now();
      cleanHtml(text);
      return performance.now() - start;
    };
    measure(1000);
    expect(measure(20_000)).toBeLessThan(Math.max(measure(2000), 20) * 60);
  });
});

const schema = {
  type: "object",
  properties: {
    teaser: html,
    rows: { type: "array", items: { type: "object", properties: { text: html, note: { type: "string" } } } },
  },
};

async function clean(step: string, payload: Record<string, unknown>, own: Partial<Context> = {}): Promise<Context> {
  const validator = await createValidator(
    configSchema.parse({ schemas: { "notes.body": schema } }),
    process.cwd(),
    silentLogger,
  );
  const [name = "", arg = ""] = step.split(":");
  const factory = boundaryCast<
    Record<string, (arg: string) => (ctx: Context) => Promise<{ ok: boolean; value: Context }>>
  >(module.steps!(validator), "host")[name]!;
  const ctx: Context = {
    ...createContext({ trigger: { kind: "http", name: "test" }, body: payload, payload }),
    ...own,
  };
  return (await factory(arg)(ctx)).value;
}

const corrected = (ctx: Context): Corrections | undefined => withCorrections(ctx, {})._corrected;

describe("the cleaning steps", () => {
  const body = {
    teaser: "<p>fine<br/></p>",
    rows: [
      { text: "<p>a</p>", note: "<script>plain</script>" },
      { text: '<p onclick="steal()">b</p><script>steal()</script>' },
    ],
  };
  const expected = {
    corrections: [
      {
        path: "/body/rows/1/text",
        changes: ["disallowed-markup"],
        markup: {
          removed: [
            { element: "p", attribute: "onclick", count: 1 },
            { element: "script", count: 1 },
          ],
          total: 2,
        },
      },
    ],
    total: 1,
  };

  it("note each text something was taken out of, and leave the others out", async () => {
    const ctx = await clean("sanitize:notes.body", { body });
    expect(corrected(ctx)).toEqual(expected);
    expect(ctx.payload.body).toMatchObject({ teaser: "<p>fine<br /></p>", rows: [body.rows[0], { text: "<p>b</p>" }] });
    expect(corrected(await clean("sanitize:notes.body", { body: ctx.payload.body }))).toBeUndefined();
    expect(corrected(await clean("sanitize:notes.body", { body: null }))).toBeUndefined();
  });

  it("note a text that is a field of its own", async () => {
    expect(corrected(await clean("sanitizeHtml:intro", { intro: "<iframe></iframe>a" }))).toEqual({
      corrections: [
        {
          path: "/intro",
          changes: ["disallowed-markup"],
          markup: { removed: [{ element: "iframe", count: 1 }], total: 1 },
        },
      ],
      total: 1,
    });
    expect(corrected(await clean("sanitizeHtml:intro", { intro: "a<br/>" }))).toBeUndefined();
  });

  it("report it to an import about the entry, or its type when that has one document, and never the text", async () => {
    const lines: TransferReportLine[] = [];
    const transferJob: NonNullable<Context["transferJob"]> = {
      mode: "import",
      report: (line) => void lines.push(line),
    };
    await clean("sanitize:notes.body", { body }, { transferJob, params: { id: "n1" } });
    await clean("sanitize:notes.body", { body }, { transferJob });
    expect(lines).toEqual(
      ["n1", "notes"].map((document) => ({ reason: "corrected", document, field: "body", ...expected.corrections[0] })),
    );
    expect(JSON.stringify(lines)).not.toContain("steal");
  });

  it("declare that they note corrections", () => {
    const { sanitize: step, sanitizeHtml } = boundaryCast<Record<string, (arg: string) => { writes: string[] }>>(
      module.describe!(boundaryCast({}, "host")),
      "host",
    );
    expect(step!("notes.body").writes).toEqual(["payload.body?", NOTES_CORRECTIONS]);
    expect(sanitizeHtml!("body").writes).toEqual(["payload.body?", NOTES_CORRECTIONS]);
  });
});
