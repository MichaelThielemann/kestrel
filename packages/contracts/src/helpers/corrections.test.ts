import { describe, expect, it } from "vitest";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import type { TransferReportLine } from "../transferContext.ts";
import {
  CORRECTED_OUTPUT,
  CORRECTION_CHANGES,
  CORRECTIONS_LIMIT,
  correctedOutput,
  noteCorrections,
  NOTES_CORRECTIONS,
  pointerTo,
  unmergedCorrections,
  withCorrections,
  withoutCorrections,
  WRITTEN_LIMIT,
  type CorrectedAt,
  type Correction,
  type CorrectionChange,
} from "./corrections.ts";
import { controlCharactersIn, removedCharacters } from "./text-characters.ts";

const NAME = { path: "/username", value: "max", changes: ["edge-white-space" as const] };
const ROLE = { path: "/roles/1", value: "editor", changes: ["control-characters" as const], removed: ["U+0007"] };
const ANSWERED: Correction[] = [
  { path: "/username", written: "max", changes: ["edge-white-space"] },
  { path: "/roles/1", written: "editor", changes: ["control-characters"], removed: ["U+0007"] },
];

const context = (payload: Record<string, unknown> = {}): Context =>
  createContext({ trigger: { kind: "http", name: "test" }, payload });

describe("noting and answering corrections", () => {
  it("puts what several steps noted under one member of the answer and leaves the answer itself alone", () => {
    const answer = { username: "max" };
    const noted = noteCorrections(noteCorrections(context(), [NAME]), [ROLE]);
    expect(withCorrections(noted, answer)).toEqual({
      username: "max",
      _corrected: { corrections: ANSWERED, total: 2 },
    });
    expect(answer).toEqual({ username: "max" });
  });

  it("adds nothing when nothing was corrected", () => {
    const ctx = context();
    const answer = {};
    expect(noteCorrections(ctx, [])).toBe(ctx);
    expect(noteCorrections(ctx, [{ path: "/username", value: "max", changes: [] }])).toBe(ctx);
    expect(withCorrections(ctx, answer)).toBe(answer);
  });

  it("reports each correction of an import with the value of the file, from the body as it was sent", () => {
    const lines: TransferReportLine[] = [];
    const ctx: Context = {
      ...context({ username: " max", roles: ["admin", "edi\u0007tor"] }),
      params: { id: "u1" },
      transferJob: { mode: "import", report: (line) => void lines.push(line) },
    };
    noteCorrections(ctx, [NAME, ROLE]);
    noteCorrections(ctx, [NAME], "users");
    expect(lines).toEqual([
      { reason: "corrected", document: "u1", field: "username", value: " max", ...ANSWERED[0] },
      { reason: "corrected", document: "u1", field: "roles", value: "edi\u0007tor", ...ANSWERED[1] },
      { reason: "corrected", document: "users", field: "username", value: " max", ...ANSWERED[0] },
    ]);
  });

  it("reports a value that stands beside the body by the field and the value it was sent with", () => {
    const lines: TransferReportLine[] = [];
    const ctx: Context = {
      ...context({ folder: "plans" }),
      params: { id: "m1" },
      transferJob: { mode: "import", report: (line) => void lines.push(line) },
    };
    const name: CorrectedAt = {
      path: "/files/0/filename",
      value: "a-b.txt",
      changes: ["address-form", "shortened"],
      sent: { field: "filename", value: "a b.txt" },
    };
    expect(withCorrections(noteCorrections(ctx, [name]), {})).toEqual({
      _corrected: {
        corrections: [{ path: "/files/0/filename", written: "a-b.txt", changes: ["address-form", "shortened"] }],
        total: 1,
      },
    });
    expect(lines).toEqual([
      {
        reason: "corrected",
        document: "m1",
        field: "filename",
        value: "a b.txt",
        written: "a-b.txt",
        path: "/files/0/filename",
        changes: ["address-form", "shortened"],
      },
    ]);
  });

  it("points into a JSON field and says which characters were removed there", () => {
    const text = "a\u0000b\ud800c\u0000";
    const removed = removedCharacters(controlCharactersIn(text));
    const ctx = context({ blocks: [{ type: "text", rows: [{ text }] }] });
    expect(
      withCorrections(
        noteCorrections(ctx, [
          { path: pointerTo("blocks", 0, "rows", 0, "text"), value: "abc", changes: ["control-characters"], removed },
        ]),
        {},
      ),
    ).toEqual({
      _corrected: {
        corrections: [
          {
            path: "/blocks/0/rows/0/text",
            written: "abc",
            changes: ["control-characters"],
            removed: ["U+0000", "U+D800"],
          },
        ],
        total: 1,
      },
    });
  });

  it("holds a value up to the limit and leaves a longer one out, in the answer and in the report", () => {
    const lines: TransferReportLine[] = [];
    const fits = "x".repeat(WRITTEN_LIMIT);
    const long = `${fits}x`;
    const ctx: Context = {
      ...context({ short: `${fits} `, long: `${long} ` }),
      params: { id: "p1" },
      transferJob: { mode: "import", report: (line) => void lines.push(line) },
    };
    const noted = noteCorrections(ctx, [
      { path: "/short", value: fits, changes: ["edge-white-space"] },
      { path: "/long", value: long, changes: ["edge-white-space"] },
    ]);
    expect(withCorrections(noted, {})).toEqual({
      _corrected: {
        corrections: [
          { path: "/short", written: fits, changes: ["edge-white-space"] },
          { path: "/long", changes: ["edge-white-space"] },
        ],
        total: 2,
      },
    });
    expect(lines).toEqual([
      {
        reason: "corrected",
        document: "p1",
        field: "short",
        written: fits,
        path: "/short",
        changes: ["edge-white-space"],
      },
      { reason: "corrected", document: "p1", field: "long", path: "/long", changes: ["edge-white-space"] },
    ]);
  });

  const many = (from: number, count: number, changes: CorrectionChange[] = ["edge-white-space"]) =>
    Array.from({ length: count }, (_, i) => ({ path: `/rules/${from + i}/from`, value: "/a", changes }));
  const importing = (payload: Record<string, unknown> = {}) => {
    const lines: TransferReportLine[] = [];
    const ctx: Context = {
      ...context(payload),
      params: { id: "p1" },
      transferJob: { mode: "import", report: (line) => void lines.push(line) },
    };
    return { ctx, lines };
  };

  it("names as many as the limit and counts them all, also over several steps", () => {
    const noted = noteCorrections(
      noteCorrections(noteCorrections(context(), many(0, CORRECTIONS_LIMIT - 1)), many(CORRECTIONS_LIMIT - 1, 3)),
      many(CORRECTIONS_LIMIT + 2, 5),
    );
    const { _corrected: answered } = withCorrections(noted, {});
    expect(Object.keys(answered ?? {})).toEqual(["corrections", "total"]);
    expect(answered?.total).toBe(CORRECTIONS_LIMIT + 7);
    expect(answered?.corrections.map(({ path }) => path)).toEqual(many(0, CORRECTIONS_LIMIT).map(({ path }) => path));
    expect(validateSchema(CORRECTED_OUTPUT, { _corrected: answered })).toEqual([]);
    expect(
      validateSchema(CORRECTED_OUTPUT, {
        _corrected: { corrections: many(0, CORRECTIONS_LIMIT + 1), total: CORRECTIONS_LIMIT + 1 },
      }),
    ).not.toEqual([]);
  });

  it("names the first ones in the order of the body, whichever step notes them first", () => {
    const body = { username: " max", rules: [], roles: ["editor "] };
    const role = { ...ROLE, path: "/roles/0" };
    const paths = (...steps: CorrectedAt[][]) =>
      withCorrections(
        steps.reduce<Context>((ctx, list) => noteCorrections(ctx, list), context(body)),
        {},
      )._corrected?.corrections.map(({ path }) => path);
    const expected = ["/username", ...many(0, CORRECTIONS_LIMIT - 1).map(({ path }) => path)];
    expect(paths([role], many(0, CORRECTIONS_LIMIT), [NAME])).toEqual(expected);
    expect(paths([role, ...many(0, CORRECTIONS_LIMIT), NAME])).toEqual(expected);
    expect(paths([{ ...NAME, path: "/elsewhere" }], [role], [NAME])).toEqual(["/username", "/roles/0", "/elsewhere"]);
  });

  it("reports to an import as many as the limit and then their number, that of each change and where the values are", () => {
    const { ctx, lines } = importing();
    noteCorrections(
      noteCorrections(ctx, many(0, CORRECTIONS_LIMIT)),
      many(CORRECTIONS_LIMIT, 20_000, ["edge-white-space", "address-form"]),
    );
    expect(lines.slice(0, CORRECTIONS_LIMIT).map(({ reason }) => reason)).toEqual(
      Array.from({ length: CORRECTIONS_LIMIT }, () => "corrected"),
    );
    expect(lines.length).toBeLessThanOrEqual(2 * CORRECTIONS_LIMIT + 1);
    expect(lines.at(-1)).toEqual({
      reason: "corrected-more",
      document: "p1",
      value: "20050 corrected values, each as sent in the file",
      written: "each as stored in the entry; changes: 20050 edge-white-space, 20000 address-form",
      total: 20_050,
      counts: { "edge-white-space": 20_050, "address-form": 20_000 },
    });
  });

  it("reports to an import with each value its place, what was changed and which characters went, also of a long one", () => {
    const long = "x".repeat(WRITTEN_LIMIT + 1);
    const { ctx, lines } = importing({ username: " max", blocks: [{ text: `${long}\u0000` }] });
    noteCorrections(ctx, [
      NAME,
      { path: "/blocks/0/text", value: long, changes: ["control-characters"], removed: ["U+0000"] },
    ]);
    expect(lines).toEqual([
      {
        reason: "corrected",
        document: "p1",
        field: "username",
        value: " max",
        written: "max",
        path: "/username",
        changes: ["edge-white-space"],
      },
      {
        reason: "corrected",
        document: "p1",
        field: "blocks",
        path: "/blocks/0/text",
        changes: ["control-characters"],
        removed: ["U+0000"],
      },
    ]);
  });

  it("reports no number to an import while each one is named", () => {
    const { ctx, lines } = importing();
    noteCorrections(ctx, many(0, CORRECTIONS_LIMIT));
    expect(lines.map(({ reason }) => reason)).toEqual(Array.from({ length: CORRECTIONS_LIMIT }, () => "corrected"));
  });

  const cleaned = (path: string, ...parts: Array<[element: string, attribute?: string]>): CorrectedAt => ({
    path,
    value: "<p>kept</p>",
    changes: ["disallowed-markup"],
    markup: parts.map(([element, attribute]) => ({
      element,
      ...(attribute === undefined ? {} : { attribute }),
      count: 1,
    })),
  });

  it("names what cleaning took out of a text and repeats neither the text sent nor the one stored", () => {
    const { ctx, lines } = importing({ body: "<p onclick='steal()'>kept</p><script>steal()</script>" });
    const markup = {
      removed: [
        { element: "p", attribute: "onclick", count: 1 },
        { element: "script", count: 1 },
      ],
      total: 2,
    };
    const noted = noteCorrections(ctx, [cleaned("/body", ["p", "onclick"], ["script"])]);
    const { _corrected: answered } = withCorrections(noted, {});
    expect(answered).toEqual({ corrections: [{ path: "/body", changes: ["disallowed-markup"], markup }], total: 1 });
    expect(validateSchema(CORRECTED_OUTPUT, { _corrected: answered })).toEqual([]);
    expect(lines).toEqual([
      { reason: "corrected", document: "p1", field: "body", path: "/body", changes: ["disallowed-markup"], markup },
    ]);
  });

  const NUL = { changes: ["control-characters" as const], removed: ["U+0000"] };
  const markup = { removed: [{ element: "script", count: 1 }], total: 1 };

  it("makes one entry of what several steps corrected in the same place, and counts the place once", () => {
    const steps: CorrectedAt[][] = [
      [cleaned("/body", ["script"]), { path: "/title", value: "t", changes: ["edge-white-space"] }],
      [{ path: "/body", value: "<p>kept</p>", ...NUL }],
    ];
    const expected = {
      corrections: [
        { path: "/body", changes: ["control-characters", "disallowed-markup"], removed: ["U+0000"], markup },
        { path: "/title", written: "t", changes: ["edge-white-space"] },
      ],
      total: 2,
    };
    for (const order of [steps, [...steps].reverse()]) {
      const { ctx, lines } = importing({ body: "sent", title: " t" });
      const noted = order.reduce<Context>((all, list) => noteCorrections(all, list), ctx);
      expect(withCorrections(noted, {})).toEqual({ _corrected: expected });
      expect(lines.filter((line) => "path" in line && line.path === "/body").at(-1)).toEqual({
        reason: "corrected",
        document: "p1",
        field: "body",
        ...expected.corrections[0],
      });
    }
    expect(withCorrections(noteCorrections(context({ body: "sent" }), steps.flat()), {})).toEqual({
      _corrected: expected,
    });
  });

  it("takes the stored value from the last step that corrected a place", () => {
    const steps: CorrectedAt[][] = [
      [{ path: "/name", value: "a b", changes: ["edge-white-space"] }],
      [{ path: "/name", value: "a-b", changes: ["address-form", "edge-white-space"] }],
    ];
    const { ctx, lines } = importing({ name: " a b" });
    const noted = steps.reduce<Context>((all, list) => noteCorrections(all, list), ctx);
    const one = { path: "/name", written: "a-b", changes: ["edge-white-space", "address-form"] };
    expect(withCorrections(noted, {})).toEqual({ _corrected: { corrections: [one], total: 1 } });
    expect(lines).toEqual([
      {
        reason: "corrected",
        document: "p1",
        field: "name",
        value: " a b",
        path: "/name",
        written: "a b",
        changes: ["edge-white-space"],
      },
      { reason: "corrected", document: "p1", field: "name", ...one },
    ]);
  });

  it("counts a place once and each change of it once, also beyond the limit", () => {
    const { ctx, lines } = importing();
    const places = CORRECTIONS_LIMIT + 30;
    const noted = noteCorrections(
      noteCorrections(ctx, many(0, places)),
      many(20, places, ["edge-white-space", "address-form"]),
    );
    expect(withCorrections(noted, {})._corrected?.total).toBe(places + 20);
    expect(lines.at(-1)).toMatchObject({
      reason: "corrected-more",
      total: places + 20,
      counts: { "edge-white-space": places + 20, "address-form": places },
    });
  });

  it("takes back what was noted about a place where nothing is stored", () => {
    const noted = noteCorrections(context({ folder: " a" }), [
      cleaned("/files/0", ["script"]),
      cleaned("/files/1", ["script"]),
      { path: "/folder", value: "a", changes: ["edge-white-space"] },
    ]);
    expect(withCorrections(withoutCorrections(noted, ["/files/1", "/files/7"]), {})._corrected).toEqual({
      corrections: [
        { path: "/folder", written: "a", changes: ["edge-white-space"] },
        { path: "/files/0", changes: ["disallowed-markup"], markup },
      ],
      total: 2,
    });
    expect(withCorrections(withoutCorrections(noted, ["/files/1", "/files/0", "/folder"]), {})).toEqual({});
    expect(withoutCorrections(noted, ["/other"])).toBe(noted);
    expect(withoutCorrections(context(), ["/files/0"])).not.toHaveProperty("corrections");
  });

  it("escapes a field name in a pointer", () => {
    expect(pointerTo("a/b~c", 2, "from")).toBe("/a~1b~0c/2/from");
  });

  it("offers the changes of the list and adds the member to an object schema and to each branch of a union", () => {
    const item = {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    };
    const written = { ...item, properties: { ...item.properties, ...CORRECTED_OUTPUT.properties } };
    expect(CORRECTED_OUTPUT.properties._corrected.properties.corrections.items.properties.changes.items.enum).toEqual(
      CORRECTION_CHANGES,
    );
    expect(correctedOutput(item)).toEqual(written);
    expect(correctedOutput({ type: "object" })).toEqual(CORRECTED_OUTPUT);
    expect(correctedOutput({ oneOf: [item, item] })).toEqual({ oneOf: [written, written] });
  });
});

type Declared = Partial<StepDescription>;
const step = (spec: string, declared: Declared = {}) => ({
  spec,
  name: spec.split(":")[0] ?? spec,
  module: `${spec.split(".")[0] ?? ""}/default`,
  description: { summary: "", reads: [], writes: [], ...declared },
});
const pipeline = (...steps: ReturnType<typeof step>[]) => ({ pipelines: [{ name: "save", steps }] });

const DOCUMENT = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
const corrects = step("redirects.validate", { writes: ["payload?", NOTES_CORRECTIONS] });
const answers = step("content.set:redirects", { writes: ["result"], output: correctedOutput(DOCUMENT) });
const silent = step("own.set", { writes: ["result"], output: DOCUMENT });
const signedIn = step("authn.requireUser", { security: "required" });
const cut = (grants: Record<string, string[]>) =>
  step("authz.fields:redirects?shape=item", { writes: ["result?"], narrows: { shape: "item", answers: grants } });

describe("unmergedCorrections", () => {
  it("accepts a pipeline that answers the corrections, also in the step itself and through extendsOutput", () => {
    expect(
      unmergedCorrections(
        pipeline(
          corrects,
          answers,
          step("redirects.export", { writes: ["result.redirects"], extendsOutput: DOCUMENT }),
        ),
      ),
    ).toEqual([]);
    expect(
      unmergedCorrections(
        pipeline(
          step("authn.createUser", { writes: ["result", NOTES_CORRECTIONS], output: correctedOutput(DOCUMENT) }),
        ),
      ),
    ).toEqual([]);
    expect(
      unmergedCorrections(
        pipeline(
          corrects,
          silent,
          step("own.answer", { writes: ["result._corrected?"], extendsOutput: CORRECTED_OUTPUT }),
        ),
      ),
    ).toEqual([]);
    expect(unmergedCorrections(pipeline(silent))).toEqual([]);
  });

  it("names the pipeline and the step when nothing after it answers them", () => {
    for (const steps of [
      [corrects, silent],
      [answers, corrects],
    ]) {
      expect(unmergedCorrections(pipeline(...steps))).toEqual([
        {
          check: "corrections-not-answered",
          pipeline: "save",
          message:
            'pipeline "save" runs redirects.validate, which corrects sent values, but no step after it adds the corrections to the answer, so a caller is not told that a value was stored in another form than it was sent',
          hint: "answer the write with withCorrections() and declare _corrected in the output of that step",
        },
      ]);
    }
  });

  it("names the step that replaces an answer with the corrections", () => {
    expect(
      unmergedCorrections(pipeline(corrects, answers, silent)).map(({ check, message }) => [
        check,
        message.includes("own.set replaces the answer"),
      ]),
    ).toEqual([["corrections-not-answered", true]]);
  });

  it("names the callers whose field grant leaves the member out, but not the anonymous one of a pipeline for signed-in callers", () => {
    const [found, ...others] = unmergedCorrections(
      pipeline(
        corrects,
        answers,
        cut({ anonymous: ["id"], "role:editor": ["id"], "role:chief": ["id", "_corrected"] }),
      ),
    );
    expect(others).toEqual([]);
    expect(found).toMatchObject({ check: "corrections-cut", pipeline: "save", hint: "add _corrected to these grants" });
    expect(found?.message).toContain(
      "the field grants of anonymous, role:editor at authz.fields:redirects?shape=item leave out _corrected",
    );
    expect(unmergedCorrections(pipeline(signedIn, corrects, answers, cut({ anonymous: ["id"] })))).toEqual([]);
  });

  describe("in a pipeline a job runs for an event, whose answer nobody reads", () => {
    const loads = (...writes: string[]) =>
      step("bulk.loadEntry:bulkMove", { writes: ["actor", "body", "payload", ...writes] });
    const moves = step("media.update", { writes: ["result", NOTES_CORRECTIONS], output: correctedOutput(DOCUMENT) });
    const starts = (writes: string[]) =>
      step("bulk.start:bulkMove?action=move", { writes: ["result", ...writes], output: correctedOutput(DOCUMENT) });
    const site = (entry: ReturnType<typeof step>[], ...start: ReturnType<typeof step>[]) => ({
      pipelines: [
        { name: "bulkMove", steps: entry },
        ...(start.length === 0 ? [] : [{ name: "startMove", steps: start }]),
      ],
    });

    it("names it when the step that starts the job does not say what is corrected", () => {
      expect(unmergedCorrections(site([loads(), moves], signedIn, starts([])))).toEqual([
        {
          check: "corrections-not-reported",
          pipeline: "bulkMove",
          message:
            'pipeline "bulkMove" runs media.update, which corrects sent values, but for a job, where nobody reads the answer, and bulk.start:bulkMove?action=move in "startMove" does not correct them before the job runs, so the user who starts the job is not told that a value was stored in another form than it was sent',
          hint: 'in "startMove", correct the values with noteCorrections() in or in front of bulk.start:bulkMove?action=move, so that the job gets the corrected ones and the answer of the start names them',
        },
      ]);
    });

    it("names a step that corrects the payload behind the one that keeps the corrections with the job, which no start can tell", () => {
      const byStart = (spec: string) =>
        step(spec, { writes: ["result", NOTES_CORRECTIONS], output: correctedOutput(DOCUMENT) });
      const record = step("own.record", { reads: [NOTES_CORRECTIONS] });
      const check = step("own.check:pages", { writes: ["payload.body?", NOTES_CORRECTIONS] });
      expect(unmergedCorrections(site([loads(), check, record], signedIn, starts([])))).toEqual([]);
      const answers = step("own.apply:pages", { writes: ["result", NOTES_CORRECTIONS] });
      expect(unmergedCorrections(site([loads(), record, answers], signedIn, byStart("own.start:bulkMove")))).toEqual(
        [],
      );
      const late = unmergedCorrections(site([loads(), record, check], signedIn, starts([])));
      expect(late).toEqual([
        {
          check: "corrections-not-reported",
          pipeline: "bulkMove",
          message:
            'pipeline "bulkMove" runs own.check:pages, which corrects sent values, but for a job, where nobody reads the answer, and own.record has kept the corrections with the job before it, so the user who started the job is not told that a value was stored in another form than it was sent',
          hint: "run own.check:pages in front of own.record, in the pipeline the job is derived from in front of the atomic group of the write",
        },
      ]);
    });

    it("says what is missing when no step names the pipeline of the job, and is content once the start does", () => {
      const byEvent = (spec: string) =>
        step(spec, { writes: ["result", NOTES_CORRECTIONS], output: correctedOutput(DOCUMENT) });
      const missing = {
        check: "corrections-not-reported",
        pipeline: "bulkMove",
        message:
          'pipeline "bulkMove" runs media.update, which corrects sent values, but for a job, where nobody reads the answer, and no step of another pipeline names "bulkMove" in its argument, so there is no start to be seen whose answer tells the user',
        hint: "give the step that starts the job the name of the pipeline as its argument, as in <step>:bulkMove, and correct the values with noteCorrections() in that step or in front of it; leave the pipeline out when nothing starts the job",
      };
      expect(unmergedCorrections(site([loads(), moves]))).toEqual([missing]);
      expect(unmergedCorrections(site([loads(), moves], signedIn, byEvent("own.startMove")))).toEqual([missing]);
      expect(unmergedCorrections(site([loads(), moves], signedIn, byEvent("own.startMove:bulkMove")))).toEqual([]);
    });

    it("accepts it when the start corrects, itself or in a step in front of it, and when the entry reports to an import", () => {
      expect(unmergedCorrections(site([loads(), moves], signedIn, starts([NOTES_CORRECTIONS])))).toEqual([]);
      expect(
        unmergedCorrections(
          site([loads(), moves], step("own.correct", { writes: ["body", NOTES_CORRECTIONS] }), starts([])),
        ),
      ).toEqual([]);
      expect(unmergedCorrections(site([loads("transferJob"), corrects, silent]))).toEqual([]);
    });

    it("accepts it when a step behind it keeps the corrections with the job, which the start cannot know", () => {
      const keeps = step("bulk.recordRestore", { reads: ["params.id", NOTES_CORRECTIONS] });
      expect(unmergedCorrections(site([loads(), moves, keeps], signedIn, starts([])))).toEqual([]);
      expect(unmergedCorrections(site([loads(), keeps, moves], signedIn, starts([])))).toHaveLength(1);
    });

    it("names the start of the job when its own answer leaves the corrections out", () => {
      expect(
        unmergedCorrections(site([loads(), moves], starts([NOTES_CORRECTIONS]), silent)).map(
          ({ check, pipeline: name }) => [check, name],
        ),
      ).toEqual([["corrections-not-answered", "startMove"]]);
    });
  });

  it("names a step that answers its own corrections without noting them when a later one replaces the answer, and each pipeline once", () => {
    const applies = step("workflow.apply:pages?transition=publish", {
      writes: ["result"],
      extendsOutput: correctedOutput(DOCUMENT),
    });
    expect(unmergedCorrections(pipeline(applies))).toEqual([]);
    expect(unmergedCorrections(pipeline(applies, silent), "workflow/default")).toEqual([
      {
        check: "corrections-not-answered",
        pipeline: "save",
        message:
          'pipeline "save" runs workflow.apply:pages?transition=publish, which corrects sent values, but own.set replaces the answer that carries the corrections, so a caller is not told that a value was stored in another form than it was sent',
        hint: "take _corrected over from the answer of workflow.apply:pages?transition=publish and declare it in the output of that step, or run that step in front of workflow.apply:pages?transition=publish",
      },
    ]);
    expect(
      unmergedCorrections(pipeline(corrects, answers, applies, silent)).map(({ message }) => message.split(",")[0]),
    ).toEqual(['pipeline "save" runs redirects.validate']);
  });

  it("looks only at the steps of a module when one is named", () => {
    expect(unmergedCorrections(pipeline(corrects, silent), "redirects/default")).toHaveLength(1);
    expect(unmergedCorrections(pipeline(corrects, silent), "authn/multi")).toEqual([]);
  });
});

describe("two corrections at one path", () => {
  const first = {
    path: "/body/0/text",
    value: "<p>a</p>",
    changes: ["control-characters" as const],
    removed: ["U+0007"],
  };
  const second = {
    path: "/body/0/text",
    value: "<p>b</p>",
    changes: ["edge-white-space" as const, "control-characters" as const],
    removed: ["U+0007", "U+0009"],
  };

  it("are one entry with the last stored value, every change and every removed character", () => {
    const noted = noteCorrections(noteCorrections(context(), [first]), [second]);
    expect(noted.corrections).toMatchObject({
      corrections: [
        {
          path: "/body/0/text",
          written: "<p>b</p>",
          changes: ["edge-white-space", "control-characters"],
          removed: ["U+0007", "U+0009"],
        },
      ],
      total: 1,
      changes: { "edge-white-space": 1, "control-characters": 1, "unicode-form": 0, "address-form": 0, shortened: 0 },
    });
  });

  it("drops the written value when the last one is too long to repeat", () => {
    const long = { ...second, value: "x".repeat(WRITTEN_LIMIT + 1) };
    expect(noteCorrections(noteCorrections(context(), [first]), [long]).corrections?.corrections[0]).not.toHaveProperty(
      "written",
    );
  });

  it("are counted once also where they are more than the entries named one by one", () => {
    const many = Array.from({ length: CORRECTIONS_LIMIT + 10 }, (_, i) => ({ ...first, path: `/body/${i}/text` }));
    const noted = noteCorrections(
      noteCorrections(context(), many),
      many.map((one) => ({ ...one, changes: ["edge-white-space" as const, "control-characters" as const] })),
    );
    expect(noted.corrections?.total).toBe(CORRECTIONS_LIMIT + 10);
    expect(noted.corrections?.changes).toMatchObject({
      "edge-white-space": CORRECTIONS_LIMIT + 10,
      "control-characters": CORRECTIONS_LIMIT + 10,
    });
  });
});
