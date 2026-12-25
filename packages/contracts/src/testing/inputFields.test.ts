import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  compareInputFields,
  INPUT_PROBES,
  inputFieldReport,
  InputProbeError,
  MISSING,
  probeInputField,
  type InputAnswer,
  type KnownDifference,
  type InputField,
  type InputObservation,
  type InputOutcome,
  type InputProbe,
} from "./inputFields.ts";

const field = (id: string, more: Partial<InputField> = {}): InputField => ({ id, source: "form", kind: "title", required: true, sample: "Text", types: ["string"], ...more });

const takesText = (value: unknown): InputAnswer => (typeof value === "string" ? { value } : { refused: true });
const refusesBlank = (value: unknown): InputAnswer => (typeof value === "string" && value.trim() !== "" ? { value } : { refused: true });
const trims = (value: unknown): InputAnswer => (typeof value === "string" ? { value: value.trim() } : { refused: true });
const trimsAndSaysSo = (value: unknown): InputAnswer => (typeof value === "string" ? { value: value.trim(), corrected: value !== value.trim() } : { refused: true });

async function outcomes(send: (value: unknown) => InputAnswer, of: InputField = field("a")): Promise<Record<string, InputOutcome>> {
  return Object.fromEntries((await probeInputField(of, send)).map(({ probe, outcome }) => [probe.name, outcome]));
}

async function observed(fields: ReadonlyArray<[InputField, (value: unknown) => InputAnswer]>): Promise<InputObservation[]> {
  return (await Promise.all(fields.map(([of, send]) => probeInputField(of, send)))).flat();
}

const findingsOf = (observations: readonly InputObservation[], known: readonly KnownDifference[] = []): string[] => compareInputFields(observations, known).map(({ problem, message }) => `${problem} ${message}`);

describe("INPUT_PROBES", () => {
  it("have names of their own", () => {
    const names = INPUT_PROBES.map((probe) => probe.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("carry the sample of the field, so only what is added can be refused", () => {
    const built = INPUT_PROBES.filter((probe) => ["tab", "HTML", "U+0007", "unpaired surrogate"].includes(probe.name)).map((probe) => probe.build(field("a", { sample: "ab" })));
    expect(built).toEqual([{ value: "ab\tab" }, { value: "<b>ab</b>" }, { value: "ab\u0007ab" }, { value: "ab\uD800ab" }]);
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
    expect(await outcomes(takesText)).toMatchObject({ missing: "refused", spaces: "unchanged", "outer spaces": "unchanged" });
    expect(await outcomes(trims)).toMatchObject({ spaces: "changed: trimmed", "outer spaces": "changed: trimmed", HTML: "unchanged" });
    expect(await outcomes((value) => (typeof value === "string" ? { value: value.normalize("NFC") } : { refused: true }))).toMatchObject({ "decomposed character": "changed: composed" });
    expect(await outcomes((value) => ({ value: value === "" ? null : value }))).toMatchObject({ empty: "changed: to null", missing: "unchanged", null: "unchanged" });
    expect(await outcomes((value) => ({ value: value === "" ? undefined : value }))).toMatchObject({ empty: "changed: removed" });
  });

  it("tells a correction the answer names from a silent change", async () => {
    expect(await outcomes(trimsAndSaysSo)).toMatchObject({ spaces: "corrected: trimmed", "outer spaces": "corrected: trimmed", HTML: "unchanged" });
  });

  it("describes a change without the sample, so fields with different samples compare", async () => {
    const repaired = (value: unknown): InputAnswer => ({ value: typeof value === "string" ? value.replaceAll("\uD800", "\uFFFD") : value });
    const expected = { "unpaired surrogate": 'changed: to "{sample}\\ufffd{sample}"' };
    expect(await outcomes(repaired, field("a", { sample: "ab" }))).toMatchObject(expected);
    expect(await outcomes(repaired, field("b", { sample: "a longer one" }))).toMatchObject(expected);
  });

  it("rejects when the check throws or does not answer, and never counts it as refused", async () => {
    const fails = (value: unknown): InputAnswer => {
      if (value === "") throw new Error("disk full");
      return { value };
    };
    await expect(probeInputField(field("a"), fails)).rejects.toThrow("a, empty: disk full");
    await expect(probeInputField(field("a"), () => new Promise<InputAnswer>(() => undefined), { timeoutMs: 5 })).rejects.toThrow("a, valid value: no answer within 5 ms");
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
    await expect(probeInputField(field("a"), () => ({ refused: true }))).rejects.toThrow("the input around the field is not valid");
  });
});

describe("compareInputFields", () => {
  it("finds a field that trims among fields of its kind that do not", async () => {
    const observations = await observed([[field("a"), takesText], [field("b"), trims], [field("c"), takesText]]);
    expect(findingsOf(observations)).toEqual([
      'difference title, probe "no-break space only"\n    changed: trimmed: b\n    unchanged: a, c',
      'difference title, probe "outer spaces"\n    changed: trimmed: b\n    unchanged: a, c',
      'difference title, probe "spaces"\n    changed: trimmed: b\n    unchanged: a, c',
      'difference title, probe "tab and line break only"\n    changed: trimmed: b\n    unchanged: a, c',
    ]);
  });

  it("finds a silent change even when every field of the kind makes it, and leaves a correction the answer names", async () => {
    const blanks = ["no-break space only", "outer spaces", "spaces", "tab and line break only"];
    const silent = await observed([[field("b"), trims], [field("a"), trims]]);
    expect(findingsOf(silent)).toEqual(blanks.map((probe) => `silent-change title, probe "${probe}"\n    changed: trimmed, and the answer does not say so: a, b`));
    expect(findingsOf(await observed([[field("a"), trimsAndSaysSo], [field("b"), trimsAndSaysSo]]))).toEqual([]);
  });

  it("finds a field that corrects and says so among fields that do it silently", async () => {
    const observations = await observed([[field("a"), trimsAndSaysSo], [field("b"), trims]]);
    expect(findingsOf(observations)).toContain('difference title, probe "spaces"\n    changed: trimmed: b\n    corrected: trimmed: a');
  });

  it("keeps a listed silent change as long as it is silent, whatever the other fields do", async () => {
    const listed: KnownDifference = { fields: ["a", "b"], probes: ["no-break space only", "outer spaces", "spaces", "tab and line break only"], outcome: "changed: trimmed", reason: "known" };
    expect(findingsOf(await observed([[field("a"), trims], [field("b"), trims]]), [listed])).toEqual([]);
    const said = findingsOf(await observed([[field("a"), trims], [field("b"), trimsAndSaysSo]]), [listed]);
    expect(said).toContain('known-difference-changed b, probe "spaces": corrected: trimmed, listed as changed: trimmed');
  });

  it("does not compare another kind, other rules, or for an empty value a required field with an optional one", async () => {
    const optional = (value: unknown): InputAnswer => (value === MISSING || value === null || typeof value === "string" ? { value } : { refused: true });
    const emptyRefused = (value: unknown): InputAnswer => (value === "" ? { refused: true } : takesText(value));
    expect(findingsOf(await observed([[field("a"), takesText], [field("b", { kind: "account name" }), refusesBlank]]))).toEqual([]);
    expect(findingsOf(await observed([[field("a"), takesText], [field("b", { rules: ["noEmptyContent"] }), refusesBlank]]))).toEqual([]);
    expect(findingsOf(await observed([[field("a"), emptyRefused], [field("b", { required: false }), optional]]))).toEqual([]);
  });

  it("accepts a difference that is listed with its outcome", async () => {
    const observations = await observed([[field("a"), takesText], [field("b"), refusesBlank]]);
    const probes = ["empty", "spaces", "tab and line break only", "no-break space only"];
    expect(findingsOf(observations, [{ fields: ["b"], probes, outcome: "refused", reason: "b keeps a name, which blanks do not make" }])).toEqual([]);
  });

  it("reports a known difference whose outcome changed, that is gone, or that names no place", async () => {
    const same = await observed([[field("a"), takesText], [field("b"), takesText]]);
    const listed = (more: Partial<KnownDifference>): KnownDifference => ({ fields: ["b"], probes: ["spaces"], outcome: "unchanged", reason: "known", ...more });
    expect(findingsOf(same, [listed({ outcome: "refused" })])).toContain('known-difference-changed b, probe "spaces": unchanged, listed as refused');
    expect(findingsOf(same, [listed({})])).toEqual(['known-difference-gone b, probe "spaces": the other fields of its kind answer unchanged as well']);
    expect(findingsOf(same, [listed({ fields: ["a", "b"] })])).toEqual(["a", "b"].map((id) => `known-difference-gone ${id}, probe "spaces": no field of its kind is left to differ from`));
    expect(findingsOf(same, [listed({ probes: ["blanks"] })])).toEqual(['known-difference-without-place b, probe "blanks": no such field or probe']);
  });

  it("reports a known difference without a reason and a place listed twice", async () => {
    const observations = await observed([[field("a"), takesText], [field("b"), refusesBlank]]);
    const probes = ["empty", "spaces", "tab and line break only", "no-break space only"];
    const blanks: KnownDifference = { fields: ["b"], probes, outcome: "refused", reason: "known" };
    expect(findingsOf(observations, [{ ...blanks, reason: " " }])).toEqual(["known-difference-without-reason b: the known difference gives no reason"]);
    expect(findingsOf(observations, [blanks, { ...blanks, probes: ["spaces"] }])).toEqual(['known-difference-twice b, probe "spaces": listed twice']);
  });

  it("does not compare a field at a probe that says nothing about it", async () => {
    const probe: InputProbe = { name: "read back", build: () => ({ value: "x" }) };
    const secret = await probeInputField(field("a"), () => ({ notJudged: "never read back" }), { probes: [probe] });
    const open = await probeInputField(field("b"), takesText, { probes: [probe] });
    expect(secret[0]?.outcome).toBe("not judged: never read back");
    expect(findingsOf([...secret, ...open])).toEqual([]);
  });

  it("throws for two fields with one id", async () => {
    const observations = await observed([[field("a"), takesText], [field("a"), takesText]]);
    expect(() => compareInputFields(observations)).toThrow("every field needs an id of its own");
  });
});

describe("inputFieldReport", () => {
  it("prints the same text whatever order it gets its parts in", async () => {
    const fields = [field("b"), field("a", { kind: "account name" }), field("c", { source: "file" })];
    const known: KnownDifference[] = [
      { fields: ["b", "a"], probes: ["spaces", "empty"], outcome: "refused", reason: "first" },
      { fields: ["c"], probes: ["tab"], outcome: "unchanged", reason: "second" },
    ];
    const findings = compareInputFields(await observed([[field("a"), takesText], [field("b"), trims]]));
    const gaps = [{ reason: "query parameters", items: ["b", "a"] }, { reason: "open objects", items: ["c"] }];
    const report = { title: "Fields", statements: ["One line."], fields, findings, known, gaps };
    const turned = { ...report, fields: [...fields].reverse(), findings: [...findings].reverse(), known: [...known].reverse(), gaps: [...gaps].reverse() };
    expect(inputFieldReport(turned)).toBe(inputFieldReport(report));
    expect(inputFieldReport({ ...report, findings: [] })).toBe(
      "Fields\nOne line.\n\nFields: 3\n  file: 1 (title 1)\n  form: 2 (account name 1, title 1)\n\nFindings: 0\n\nKnown differences: 2 (what differs and why it is so today, not which answer is right)\n  - refused at empty, spaces\n    first\n    a\n    b\n  - unchanged at tab\n    second\n    c\n\nNot covered:\n  open objects\n  - c\n  query parameters\n  - a\n  - b\n",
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
