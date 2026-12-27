import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  compareInputFields,
  DATE_PROBES,
  INPUT_PROBES,
  inputFieldReport,
  InputProbeError,
  MISSING,
  probeInputField,
  type InputAnswer,
  type KnownDifference,
  type KnownLimits,
  type InputField,
  type InputObservation,
  type InputOutcome,
  type InputProbe,
} from "./inputFields.ts";

const field = (id: string, more: Partial<InputField> = {}): InputField => ({
  id,
  source: "form",
  kind: "title",
  required: true,
  sample: "Text",
  types: ["string"],
  ...more,
});

const takesText = (value: unknown): InputAnswer => (typeof value === "string" ? { value } : { refused: true });
const refusesBlank = (value: unknown): InputAnswer =>
  typeof value === "string" && value.trim() !== "" ? { value } : { refused: true };
const trims = (value: unknown): InputAnswer =>
  typeof value === "string" ? { value: value.trim() } : { refused: true };
const trimsAndSaysSo = (value: unknown): InputAnswer =>
  typeof value === "string" ? { value: value.trim(), corrected: value !== value.trim() } : { refused: true };

async function outcomes(
  send: (value: unknown) => InputAnswer,
  of: InputField = field("a"),
): Promise<Record<string, InputOutcome>> {
  return Object.fromEntries((await probeInputField(of, send)).map(({ probe, outcome }) => [probe.name, outcome]));
}

async function observed(
  fields: ReadonlyArray<[InputField, (value: unknown) => InputAnswer]>,
): Promise<InputObservation[]> {
  return (await Promise.all(fields.map(([of, send]) => probeInputField(of, send)))).flat();
}

const findingsOf = (observations: readonly InputObservation[], known: readonly KnownDifference[] = []): string[] =>
  compareInputFields(observations, known).map(({ problem, message }) => `${problem} ${message}`);

describe("INPUT_PROBES", () => {
  it("have names of their own", () => {
    const names = INPUT_PROBES.map((probe) => probe.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("carry the sample of the field, so only what is added can be refused", () => {
    const built = INPUT_PROBES.filter((probe) =>
      ["tab", "HTML", "U+0007", "unpaired surrogate"].includes(probe.name),
    ).map((probe) => probe.build(field("a", { sample: "ab" })));
    expect(built).toEqual([
      { value: "ab\tab" },
      { value: "<b>ab</b>" },
      { value: "ab\u0007ab" },
      { value: "ab\uD800ab" },
    ]);
  });

  it("send a date alone and one with a time to a field for dates", () => {
    expect(DATE_PROBES.map((probe) => [probe.name, probe.build(field("a", { types: ["number"] }))])).toEqual([
      ["ISO date", { value: "2026-01-31" }],
      ["ISO date and time", { value: "2026-01-31T12:00:00Z" }],
    ]);
  });

  it("send one character more than the field takes, and nothing longer in any other probe", () => {
    const built = new Map(INPUT_PROBES.map((probe) => [probe.name, probe.build(field("a", { maxLength: 6 }))]));
    expect(built.get("one over the limit")).toEqual({ value: "TextTex" });
    expect(built.get("tab")).toEqual({ notJudged: "longer than the field takes" });
    expect(built.get("spaces")).toEqual({ value: "   " });
  });

  it("leave out what says nothing about a field: its own type and a limit it does not have", () => {
    const built = new Map(INPUT_PROBES.map((probe) => [probe.name, probe.build(field("a", { types: ["integer"] }))]));
    expect(built.get("number")).toEqual({ notJudged: "a type the field takes" });
    expect(built.get("one over the limit")).toEqual({ notJudged: "no declared limit" });
    expect(built.get("boolean")).toEqual({ value: true });
  });
});

describe("probeInputField", () => {
  it("tells refused, unchanged and changed apart, and says how a value was changed", async () => {
    expect(await outcomes(takesText)).toMatchObject({
      missing: "refused",
      spaces: "unchanged",
      "outer spaces": "unchanged",
    });
    expect(await outcomes(trims)).toMatchObject({
      spaces: "changed: trimmed",
      "outer spaces": "changed: trimmed",
      HTML: "unchanged",
    });
    expect(
      await outcomes((value) => (typeof value === "string" ? { value: value.normalize("NFC") } : { refused: true })),
    ).toMatchObject({ "decomposed character": "changed: composed" });
    expect(await outcomes((value) => ({ value: value === "" ? null : value }))).toMatchObject({
      empty: "changed: to null",
      missing: "unchanged",
      null: "unchanged",
    });
    expect(await outcomes((value) => ({ value: value === "" ? undefined : value }))).toMatchObject({
      empty: "changed: removed",
    });
  });

  it("tells a correction the answer names from a silent change", async () => {
    expect(await outcomes(trimsAndSaysSo)).toMatchObject({
      spaces: "corrected: trimmed",
      "outer spaces": "corrected: trimmed",
      HTML: "unchanged",
    });
  });

  it("describes a change without the sample, so fields with different samples compare", async () => {
    const repaired = (value: unknown): InputAnswer => ({
      value: typeof value === "string" ? value.replaceAll("\uD800", "\uFFFD") : value,
    });
    const expected = { "unpaired surrogate": 'changed: to "{sample}\\ufffd{sample}"' };
    expect(await outcomes(repaired, field("a", { sample: "ab" }))).toMatchObject(expected);
    expect(await outcomes(repaired, field("b", { sample: "a longer one" }))).toMatchObject(expected);
  });

  it("tells a change of letter case at the probe for it alone, so fields whose samples have other capitals compare", async () => {
    const lowers = (value: unknown): InputAnswer => ({
      value: typeof value === "string" ? value.toLowerCase() : value,
    });
    const uppers = (value: unknown): InputAnswer => ({
      value: typeof value === "string" ? value.toUpperCase() : value,
    });
    for (const sample of ["Text", "about", "e.g. (NEWS)"]) {
      expect(await outcomes(lowers, field("a", { sample }))).toMatchObject({
        "mixed case": "changed: lower-cased",
        tab: "unchanged",
        HTML: "unchanged",
      });
      expect(await outcomes(uppers, field("a", { sample }))).toMatchObject({
        "mixed case": "changed: upper-cased",
        tab: "unchanged",
      });
    }
    const slugs = (value: unknown): InputAnswer => ({
      value: typeof value === "string" ? value.toLowerCase().replaceAll("\t", "-") : value,
    });
    expect(
      findingsOf(
        await observed([
          [field("a"), slugs],
          [field("b", { sample: "about" }), slugs],
        ]),
      ).filter((finding) => finding.startsWith("difference")),
    ).toEqual([]);
  });

  it("does not take the text of a probe for the sample when both read alike", async () => {
    const lowers = (value: unknown): InputAnswer => ({
      value: typeof value === "string" ? value.toLowerCase() : value,
    });
    const changed = async (send: (value: unknown) => InputAnswer, sample: string): Promise<string[]> =>
      Object.entries(await outcomes(send, field("a", { sample }))).flatMap(([probe, outcome]) =>
        outcome.startsWith("changed") ? [`${probe}: ${outcome}`] : [],
      );
    for (const sample of ["abc", "aBc", "b", "B", "Script", "Alert"]) {
      expect(await changed((value) => ({ value }), sample), sample).toEqual([]);
      expect(await changed(lowers, sample), sample).toEqual(["mixed case: changed: lower-cased"]);
    }
  });

  it("tells what changed a value before it arrived from what the code under test did with it", async () => {
    const byBrowser = (arrived: string, then: InputAnswer): InputAnswer => ({
      ...then,
      arrived: { value: arrived, by: "the browser" },
    });
    const send = (value: unknown): InputAnswer => {
      if (value === "Text\nText") return byBrowser("Text Text", { value: "Text Text" });
      if (value === "Text\r\nText") return byBrowser("Text\nText", { value: "TextText" });
      if (value === "  Text  ") return byBrowser("  Text  ", { value: "Text" });
      if (value === "\t\n") return byBrowser("", { refused: true });
      if (value === "   ") return byBrowser("", { value: null, corrected: true });
      return { value };
    };
    expect(await outcomes(send)).toMatchObject({
      "line break": 'changed on the way in by the browser: to "{sample} {sample}"',
      CRLF: 'changed on the way in by the browser: to "{sample}\\n{sample}", then changed: to "{sample}{sample}"',
      "outer spaces": "changed: trimmed",
      "tab and line break only": "changed on the way in by the browser: trimmed, then refused",
      spaces: "changed on the way in by the browser: trimmed, then corrected: to null",
      HTML: "unchanged",
    });
  });

  it("rejects when the check throws or does not answer, and never counts it as refused", async () => {
    const fails = (value: unknown): InputAnswer => {
      if (value === "") throw new Error("disk full");
      return { value };
    };
    await expect(probeInputField(field("a"), fails)).rejects.toThrow("a, empty: disk full");
    await expect(
      probeInputField(field("a"), () => new Promise<InputAnswer>(() => undefined), { timeoutMs: 5 }),
    ).rejects.toThrow("a, valid value: no answer within 5 ms");
  });

  it("goes on after an error when the caller takes it, and leaves out the probe", async () => {
    const errors: InputProbeError[] = [];
    const found = await probeInputField(
      field("a"),
      (value) => {
        if (value === "" || value === null) throw new Error("status 500");
        return { value };
      },
      { onError: (error) => errors.push(error) },
    );
    expect(errors.map((error) => `${error.field} ${error.probe}`)).toEqual(["a null", "a empty"]);
    expect(found.map(({ probe }) => probe.name)).not.toContain("empty");
    expect(found).toHaveLength(INPUT_PROBES.length - 2);
  });

  it("rejects when the valid value is refused, since no later refusal could be put down to the field", async () => {
    await expect(probeInputField(field("a"), () => ({ refused: true }))).rejects.toBeInstanceOf(InputProbeError);
    await expect(probeInputField(field("a"), () => ({ refused: true }))).rejects.toThrow(
      "the input around the field is not valid",
    );
  });
});

describe("compareInputFields", () => {
  it("finds a field that trims among fields of its kind that do not", async () => {
    const observations = await observed([
      [field("a"), takesText],
      [field("b"), trims],
      [field("c"), takesText],
    ]);
    expect(findingsOf(observations)).toEqual([
      'difference title, probe "no-break space only"\n    changed: trimmed: b\n    unchanged: a, c',
      'difference title, probe "outer spaces"\n    changed: trimmed: b\n    unchanged: a, c',
      'difference title, probe "spaces"\n    changed: trimmed: b\n    unchanged: a, c',
      'difference title, probe "tab and line break only"\n    changed: trimmed: b\n    unchanged: a, c',
    ]);
  });

  it("finds a silent change even when every field of the kind makes it, and leaves a correction the answer names", async () => {
    const blanks = ["no-break space only", "outer spaces", "spaces", "tab and line break only"];
    const silent = await observed([
      [field("b"), trims],
      [field("a"), trims],
    ]);
    expect(findingsOf(silent)).toEqual(
      blanks.map(
        (probe) => `silent-change title, probe "${probe}"\n    changed: trimmed, and the answer does not say so: a, b`,
      ),
    );
    expect(
      findingsOf(
        await observed([
          [field("a"), trimsAndSaysSo],
          [field("b"), trimsAndSaysSo],
        ]),
      ),
    ).toEqual([]);
  });

  it("finds a field that corrects and says so among fields that do it silently", async () => {
    const observations = await observed([
      [field("a"), trimsAndSaysSo],
      [field("b"), trims],
    ]);
    expect(findingsOf(observations)).toContain(
      'difference title, probe "spaces"\n    changed: trimmed: b\n    corrected: trimmed: a',
    );
  });

  it("keeps a listed silent change as long as it is silent, whatever the other fields do", async () => {
    const listed: KnownDifference = {
      fields: ["a", "b"],
      probes: ["no-break space only", "outer spaces", "spaces", "tab and line break only"],
      outcome: "changed: trimmed",
      reason: "known",
    };
    expect(
      findingsOf(
        await observed([
          [field("a"), trims],
          [field("b"), trims],
        ]),
        [listed],
      ),
    ).toEqual([]);
    const said = findingsOf(
      await observed([
        [field("a"), trims],
        [field("b"), trimsAndSaysSo],
      ]),
      [listed],
    );
    expect(said).toContain(
      'known-difference-changed b, probe "spaces": corrected: trimmed, listed as changed: trimmed',
    );
  });

  it("does not hold the code under test for what changed a value on the way in, only for what it did itself", async () => {
    const arrives =
      (then: (value: string) => string) =>
      (value: unknown): InputAnswer =>
        value === "Text\nText"
          ? { value: then("Text Text"), arrived: { value: "Text Text", by: "the browser" } }
          : takesText(value);
    expect(
      findingsOf(
        await observed([
          [field("a"), arrives((value) => value)],
          [field("b"), arrives((value) => value)],
        ]),
      ),
    ).toEqual([]);
    expect(
      findingsOf(
        await observed([
          [field("a"), arrives(() => "x")],
          [field("b"), arrives(() => "x")],
        ]),
      ),
    ).toEqual([
      'silent-change title, probe "line break"\n    changed on the way in by the browser: to "{sample} {sample}", then changed: to "x", and the answer does not say so: a, b',
    ]);
  });

  describe("with an expected answer", () => {
    const asEntered = (id: string): InputField =>
      field(id, { expected: (probe) => (probe.name === "outer spaces" ? { value: "  Text  " } : undefined) });
    const padding = (outcome: InputOutcome): KnownDifference => ({
      fields: ["a", "b"],
      probes: ["outer spaces"],
      outcome,
      reason: "known",
    });
    const onlyPadding = (value: unknown): InputAnswer =>
      value === "  Text  " ? { value: "Text", corrected: true } : takesText(value);

    it("finds a change all fields of a kind make alike", async () => {
      const alike = await observed([
        [asEntered("a"), onlyPadding],
        [asEntered("b"), onlyPadding],
      ]);
      expect(findingsOf(alike)).toEqual([
        'unexpected title, probe "outer spaces"\n    corrected: trimmed, expected unchanged: a, b',
      ]);
      expect(findingsOf(alike, [padding("corrected: trimmed")])).toEqual([]);
    });

    it("reports a known difference that is gone because the answer is the expected one", async () => {
      const mended = await observed([
        [asEntered("a"), takesText],
        [asEntered("b"), onlyPadding],
      ]);
      expect(
        findingsOf(mended, [
          { ...padding("unchanged"), fields: ["a"] },
          { ...padding("corrected: trimmed"), fields: ["b"] },
        ]),
      ).toEqual(['known-difference-gone a, probe "outer spaces": unchanged, as expected']);
    });

    it("takes a value the text stands for, and compares the field with the expected answer alone", async () => {
      const paragraphs = (value: unknown): InputAnswer => ({
        value: typeof value === "string" ? `<p>${value}</p>` : value,
      });
      const probes = INPUT_PROBES.filter((probe) => ["tab", "HTML"].includes(probe.name));
      const typed = field("a", {
        expected: (probe) => ({ value: probe.name === "tab" ? "<p>Text\tText</p>" : "<p>&lt;b&gt;Text&lt;/b&gt;</p>" }),
      });
      const observations = [
        ...(await probeInputField(typed, paragraphs, { probes })),
        ...(await probeInputField(field("b"), takesText, { probes })),
      ];
      expect(findingsOf(observations)).toEqual([
        'unexpected title, probe "HTML"\n    changed: to "<p><b>{sample}</b></p>", expected changed: to "<p>&lt;b&gt;{sample}&lt;/b&gt;</p>": a',
      ]);
    });

    it("can expect a refusal", async () => {
      const probes = INPUT_PROBES.filter((probe) => probe.name === "empty");
      const needed = field("a", { expected: () => ({ refused: true }) });
      expect(findingsOf(await probeInputField(needed, refusesBlank, { probes }))).toEqual([]);
      expect(findingsOf(await probeInputField(needed, takesText, { probes }))).toEqual([
        'unexpected title, required, probe "empty"\n    unchanged, expected refused: a',
      ]);
    });

    it("is no field compared with nothing", async () => {
      const probes = INPUT_PROBES.filter((probe) => probe.name === "outer spaces");
      const observations = await probeInputField(asEntered("a"), takesText, { probes });
      const report = inputFieldReport(
        {
          title: "Fields",
          statements: [],
          fields: [asEntered("a")],
          observations,
          findings: [],
          known: [],
          limits: [],
          gaps: [],
        },
        { short: true },
      );
      expect(report).toContain(
        "Compared with an expected answer: 1\nCompared with nothing: 0 of 0 groups have a single field",
      );
    });
  });

  it("does not compare another kind, other rules, or for an empty value a required field with an optional one", async () => {
    const optional = (value: unknown): InputAnswer =>
      value === MISSING || value === null || typeof value === "string" ? { value } : { refused: true };
    const emptyRefused = (value: unknown): InputAnswer => (value === "" ? { refused: true } : takesText(value));
    expect(
      findingsOf(
        await observed([
          [field("a"), takesText],
          [field("b", { kind: "account name" }), refusesBlank],
        ]),
      ),
    ).toEqual([]);
    expect(
      findingsOf(
        await observed([
          [field("a"), takesText],
          [field("b", { rules: ["noEmptyContent"] }), refusesBlank],
        ]),
      ),
    ).toEqual([]);
    expect(
      findingsOf(
        await observed([
          [field("a"), emptyRefused],
          [field("b", { required: false }), optional],
        ]),
      ),
    ).toEqual([]);
  });

  it("accepts a difference that is listed with its outcome", async () => {
    const observations = await observed([
      [field("a"), takesText],
      [field("b"), refusesBlank],
    ]);
    const probes = ["empty", "spaces", "tab and line break only", "no-break space only"];
    expect(
      findingsOf(observations, [
        { fields: ["b"], probes, outcome: "refused", reason: "b keeps a name, which blanks do not make" },
      ]),
    ).toEqual([]);
  });

  it("reports a known difference whose outcome changed, that is gone, or that names no place", async () => {
    const same = await observed([
      [field("a"), takesText],
      [field("b"), takesText],
    ]);
    const listed = (more: Partial<KnownDifference>): KnownDifference => ({
      fields: ["b"],
      probes: ["spaces"],
      outcome: "unchanged",
      reason: "known",
      ...more,
    });
    expect(findingsOf(same, [listed({ outcome: "refused" })])).toEqual([
      'known-difference-changed b, probe "spaces": unchanged, listed as refused',
    ]);
    expect(findingsOf(same, [listed({})])).toEqual([
      'known-difference-gone b, probe "spaces": the other fields of its kind answer unchanged as well',
    ]);
    expect(findingsOf(same, [listed({ fields: ["a", "b"] })])).toEqual(
      ["a", "b"].map(
        (id) => `known-difference-gone ${id}, probe "spaces": no field of its kind is left to differ from`,
      ),
    );
    expect(findingsOf(same, [listed({ probes: ["blanks"] })])).toEqual([
      'known-difference-without-place b, probe "blanks": no such field or probe',
    ]);
  });

  it("reports a listed place the probe is not judged at, since nothing can differ there", async () => {
    const observations = await observed([
      [field("a"), takesText],
      [field("b"), takesText],
    ]);
    const known: KnownDifference = {
      fields: ["b"],
      probes: ["one over the limit"],
      outcome: "not judged: no declared limit",
      reason: "known",
    };
    expect(findingsOf(observations, [known])).toEqual([
      'known-difference-gone b, probe "one over the limit": not judged there, so there is nothing to differ',
    ]);
  });

  it("finds the fields of one kind that declare different limits, one finding for the kind", async () => {
    const observations = await observed([
      [field("a", { maxLength: 20 }), takesText],
      [field("b"), takesText],
      [field("c", { maxLength: 200 }), takesText],
      [field("d", { maxLength: 200 }), takesText],
      [field("e", { kind: "name", maxLength: 9 }), takesText],
    ]);
    const limits = (known: readonly KnownLimits[]): string[] =>
      compareInputFields(observations, [], known)
        .filter(({ problem }) => problem.includes("limits"))
        .map(({ problem, message }) => `${problem} ${message}`);
    const listed: KnownLimits = {
      kind: "title",
      limits: { 20: ["a"], none: ["b"] },
      others: { limit: "200", fields: 2 },
      reason: "each form sets its own",
    };
    const changed = (now: string): string[] => [
      `known-limits-changed title: 20 (a), 200 (c, d), none (b), listed as ${now}`,
    ];
    expect(limits([])).toEqual(["limits title: 20 (a), 200 (c, d), none (b)"]);
    expect(limits([listed])).toEqual([]);
    expect(
      limits([{ ...listed, limits: { 200: ["d", "c"], none: ["b"] }, others: { limit: "20", fields: 1 } }]),
    ).toEqual([]);
    expect(limits([{ ...listed, limits: { 20: ["b"], none: ["a"] } }])).toEqual(
      changed("20 (b), 200 for 2 more, none (a)"),
    );
    expect(limits([{ ...listed, others: { limit: "200", fields: 1 } }])).toEqual(
      changed("20 (a), 200 for 1 more, none (b)"),
    );
    expect(limits([{ ...listed, others: { limit: "300", fields: 2 } }])).toEqual(
      changed("20 (a), 300 for 2 more, none (b)"),
    );
    expect(limits([{ ...listed, limits: { 20: ["a"] } }])).toEqual(changed("20 (a), 200 for 2 more"));
    expect(limits([{ ...listed, limits: { 20: ["a"], 200: ["c"], none: ["b"] } }])).toEqual(
      changed("20 (a), 200 (c), 200 for 2 more, none (b)"),
    );
    expect(limits([listed, { ...listed, kind: "name", limits: { 9: ["e"] } }])).toEqual([
      "known-limits-gone name: its fields declare no different limits",
    ]);
    expect(limits([listed, listed])).toEqual(["known-limits-twice title: listed twice"]);
    expect(limits([{ ...listed, reason: "" }])).toEqual([
      "known-limits-without-reason title: the known limits give no reason",
    ]);
  });

  it("does not ask a field that takes no text for a limit", async () => {
    const observations = await observed([
      [field("a", { maxLength: 20 }), takesText],
      [field("b", { types: ["number"], sample: 1 }), (value) => ({ value })],
    ]);
    expect(findingsOf(observations).filter((finding) => finding.startsWith("limits"))).toEqual([]);
  });

  it("reports a known difference without a reason and a place listed twice", async () => {
    const observations = await observed([
      [field("a"), takesText],
      [field("b"), refusesBlank],
    ]);
    const probes = ["empty", "spaces", "tab and line break only", "no-break space only"];
    const blanks: KnownDifference = { fields: ["b"], probes, outcome: "refused", reason: "known" };
    expect(findingsOf(observations, [{ ...blanks, reason: " " }])).toEqual([
      "known-difference-without-reason b: the known difference gives no reason",
    ]);
    expect(findingsOf(observations, [blanks, { ...blanks, probes: ["spaces"] }])).toEqual([
      'known-difference-twice b, probe "spaces": listed twice',
    ]);
  });

  it("does not compare a field at a probe that says nothing about it", async () => {
    const probe: InputProbe = { name: "read back", build: () => ({ value: "x" }) };
    const secret = await probeInputField(field("a"), () => ({ notJudged: "never read back" }), { probes: [probe] });
    const open = await probeInputField(field("b"), takesText, { probes: [probe] });
    expect(secret[0]?.outcome).toBe("not judged: never read back");
    expect(findingsOf([...secret, ...open])).toEqual([]);
  });

  it("throws for two fields with one id", async () => {
    const observations = await observed([
      [field("a"), takesText],
      [field("a"), takesText],
    ]);
    expect(() => compareInputFields(observations)).toThrow("every field needs an id of its own");
  });
});

describe("inputFieldReport", () => {
  const fields = [field("b"), field("a", { kind: "account name" }), field("c", { source: "file" })];
  const known: KnownDifference[] = [
    { fields: ["b", "a"], probes: ["spaces", "empty"], outcome: "refused", reason: "first" },
    { fields: ["c"], probes: ["tab"], outcome: "unchanged", reason: "second" },
  ];
  const limits: KnownLimits[] = [
    { kind: "title", limits: { none: ["d"], 100: ["f", "e"] }, others: { limit: "20", fields: 2 }, reason: "third" },
  ];
  const gaps = [
    { reason: "query parameters", items: ["b", "a"] },
    { reason: "open objects", items: ["c"] },
    { reason: "nothing left", items: [] },
  ];
  const probes = INPUT_PROBES.filter((probe) => ["empty", "spaces"].includes(probe.name));
  const report = async () => {
    const observations = (await Promise.all(fields.map((of) => probeInputField(of, takesText, { probes })))).flat();
    return {
      title: "Fields",
      statements: ["One line."],
      fields,
      observations,
      findings: compareInputFields(
        await observed([
          [field("a"), takesText],
          [field("b"), trims],
        ]),
      ),
      known,
      limits,
      gaps,
    };
  };

  it("prints the same text whatever order it gets its parts in", async () => {
    const parts = await report();
    const turned = {
      ...parts,
      fields: [...fields].reverse(),
      observations: [...parts.observations].reverse(),
      findings: [...parts.findings].reverse(),
      known: [...known].reverse(),
      gaps: [...gaps].reverse(),
    };
    expect(inputFieldReport(turned)).toBe(inputFieldReport(parts));
    expect(inputFieldReport(turned, { short: true })).toBe(inputFieldReport(parts, { short: true }));
  });

  it("names every known difference, known limit, field compared with nothing and gap", async () => {
    expect(inputFieldReport({ ...(await report()), findings: [] })).toBe(
      [
        "Fields",
        "One line.",
        "",
        "Fields: 3",
        "  file: 1 (title 1)",
        "  form: 2 (account name 1, title 1)",
        "",
        "Findings: 0",
        "",
        "Known differences: 2 (what differs and why it is so today, not which answer is right)",
        "  - refused at empty, spaces",
        "    first",
        "    a",
        "    b",
        "  - unchanged at tab",
        "    second",
        "    c",
        "",
        "Kinds with known different limits: 1",
        "  - title: 20 for 2 more, 100 (e, f), none (d)",
        "    third",
        "",
        "Compared with an expected answer: 0",
        "",
        "Compared with nothing: 2 of 4 groups have a single field",
        "  - account name: a: empty, spaces",
        "",
        "Not covered: 3",
        "  open objects",
        "  - c",
        "  query parameters",
        "  - a",
        "  - b",
        "",
      ].join("\n"),
    );
  });

  it("gives the number of each section in its short form, and still every finding", async () => {
    const short = inputFieldReport(await report(), { short: true });
    expect(short).toContain("Findings: 4\n  difference\n  - title, probe");
    expect(short.slice(short.indexOf("Known differences"))).toBe(
      [
        "Known differences: 2 (what differs and why it is so today, not which answer is right)",
        "Kinds with known different limits: 1",
        "Compared with an expected answer: 0",
        "Compared with nothing: 2 of 4 groups have a single field",
        "Not covered: 3",
        "  open objects: 1",
        "  query parameters: 2",
        "",
      ].join("\n"),
    );
  });
});

describe("the module", () => {
  it("imports nothing of Node or a test runner, so a test in a browser environment can use it", () => {
    const source = readFileSync(fileURLToPath(new URL("./inputFields.ts", import.meta.url)), "utf8");
    expect([...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1])).toEqual(["../helpers/guards.ts"]);
    expect(source).not.toMatch(/\b(?:Buffer|process|require)\b/);
  });
});
