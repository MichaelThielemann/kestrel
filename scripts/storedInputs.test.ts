import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { silentLogger } from "../packages/core/src/index.ts";
import {
  compareInputFields,
  INPUT_PROBES,
  inputFieldReport,
  type InputField,
  type InputFinding,
  type InputObservation,
} from "../packages/contracts/src/testing/inputFields.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";
import { inputRegister, registerText, type InputRegister } from "./inputFields/register.ts";
import { inputSources } from "./inputFields/sources.ts";
import { ACCOUNT_WAYS, CONFIGURED_NAME, signInsAsTyped } from "./storedInputs/accounts.ts";
import { APART, NOT_TYPED } from "./storedInputs/apart.ts";
import { KNOWN_STORED_DIFFERENCES } from "./storedInputs/knownDifferences.ts";
import { FORM_FIELDS, MEDIA_WAYS } from "./storedInputs/media.ts";
import { startSite, type Site } from "./storedInputs/site.ts";
import { observeWay, type Way, type Ways } from "./storedInputs/way.ts";
import { OTHER_WAYS } from "./storedInputs/ways.ts";

const root = resolve(fileURLToPath(import.meta.url), "../..");
const REPORT = "input-fields-report/stored.txt";
const WAYS: Ways = { ...ACCOUNT_WAYS, ...MEDIA_WAYS, ...OTHER_WAYS };

const STATEMENTS = [
  "Every way a module gets a typed value on is sent the same values over HTTP. What is compared is the value read afterwards, not the answer of the write.",
  "A run without findings does not prove that the values are treated as they should be: the known differences say what is.",
  "The numbers of characters the fields declare are compared in report.txt.",
];

const GAPS = [
  {
    reason: "Input no endpoint takes",
    items: [
      "the roles of the first account and the name of a recovered one in the configuration",
      "migrations",
      "arguments of the command line tools",
    ],
  },
];

const found = (observations: readonly InputObservation[]): InputFinding[] =>
  compareInputFields(observations, KNOWN_STORED_DIFFERENCES).filter(({ problem }) => problem !== "limits");

const stepOf = ({ id }: InputField): string => id.slice(0, id.lastIndexOf(" $"));

function placesOf({ fields }: InputRegister): {
  open: string[];
  unused: string[];
  gaps: Array<{ reason: string; items: string[] }>;
} {
  const typed = fields.map(({ field }) => field).filter(({ kind }) => !Object.hasOwn(NOT_TYPED, kind));
  const known = new Set([...typed, ...FORM_FIELDS, CONFIGURED_NAME].map(({ id }) => id));
  const without = typed.filter(({ id }) => !Object.hasOwn(WAYS, id));
  const listed = new Set(without.flatMap((field) => [field.id, stepOf(field)]));
  const items = new Map<string, string[]>();
  for (const [place, reason] of [...Object.entries(APART), ...Object.entries(NOT_TYPED)])
    items.set(reason, [...(items.get(reason) ?? []), place]);
  return {
    open: without
      .filter((field) => ![field.id, stepOf(field)].some((place) => Object.hasOwn(APART, place)))
      .map(({ id }) => id),
    unused: [
      ...Object.keys(WAYS).filter((id) => !known.has(id)),
      ...Object.keys(APART).filter((place) => !listed.has(place)),
    ],
    gaps: [...items].map(([reason, own]) => ({ reason, items: own })),
  };
}

describe("values stored through the endpoints of the example", { timeout: 600_000 }, () => {
  let site: Site;
  let register: InputRegister;
  let fields: Map<string, InputField>;
  let observations: InputObservation[] = [];
  let findings: InputFinding[] = [];
  let report = "";
  const errors: string[] = [];
  const otherAnswers: string[] = [];

  const observe = (id: string, way: Way): Promise<InputObservation[]> => {
    const field = fields.get(id);
    if (field === undefined) throw new Error(`${id} is no field`);
    return observeWay(site, field, way, {
      onError: ({ message }) => void errors.push(message),
      onOtherAnswer: (message) => void otherAnswers.push(message),
    });
  };
  const observeAll = async (ways: Ways): Promise<InputObservation[]> => {
    const own: InputObservation[] = [];
    for (const [id, way] of Object.entries(ways)) if (fields.has(id)) own.push(...(await observe(id, way)));
    return own;
  };

  beforeAll(async () => {
    const sources = await inputSources(root, tempDir("kestrel-stored-inputs-"));
    register = inputRegister(sources.inputs);
    await sources.stop();
    fields = new Map(
      [...register.fields.map(({ field }) => field), ...FORM_FIELDS, CONFIGURED_NAME].map((field) => [field.id, field]),
    );
    site = await startSite(root, tempDir("kestrel-stored-inputs-"), silentLogger);
    observations = (await Promise.all([ACCOUNT_WAYS, MEDIA_WAYS, OTHER_WAYS].map(observeAll))).flat();
    findings = found(observations);
    const observed = [...new Set(observations.map(({ field }) => field))];
    const parts = {
      title: "Stored inputs",
      statements: STATEMENTS,
      fields: observed,
      observations,
      findings,
      known: KNOWN_STORED_DIFFERENCES,
      limits: [],
      gaps: [...placesOf(register).gaps, ...GAPS],
    };
    report = `${inputFieldReport(parts)}\nEvery field and what became of each value:\n${registerText(observations)}`;
    mkdirSync(join(root, "input-fields-report"), { recursive: true });
    writeFileSync(join(root, REPORT), report);
  }, 600_000);

  afterAll(() => site?.stop());

  it("have a way for each field a value is typed into, or a reason why not, and no entry is left over", () => {
    const { open, unused } = placesOf(register);
    expect(open).toEqual([]);
    expect(unused).toEqual([]);
  });

  it("are taken or refused for what they are: no other answer, and none that comes too late", () => {
    expect(errors).toEqual([]);
  });

  it("are read afterwards as the answer of the write gave them back", () => {
    expect(otherAnswers).toEqual([]);
  });

  it("are the same within a kind on every way, and changed only where the answer says so, apart from the known differences", () => {
    expect(findings.map(({ problem, message }) => `${problem}: ${message}`)).toEqual([]);
  });

  it("give a report that holds no id and no time, so the next run gives the same one", () => {
    expect(report).toMatch(/^Fields: [1-9]/m);
    expect(report).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|\b1[6-9]\d{11}\b/);
  });

  it("let an account sign in with the name as it was typed, but for characters the stored name lost", async () => {
    const names = INPUT_PROBES.flatMap((probe) => {
      const built = probe.build(CONFIGURED_NAME);
      return "value" in built && typeof built.value === "string" ? [[probe.name, built.value] as const] : [];
    });
    expect(await signInsAsTyped(site, new Map(names))).toEqual({
      signedIn: [
        "outer spaces",
        "HTML",
        "script",
        "special characters",
        "mixed case",
        "decomposed character",
        "zero-width space",
      ],
      turnedAway: ["tab", "line break", "CRLF", "U+0007", "U+0000", "unpaired surrogate"],
    });
  });

  it("show a module that changes a value behind its declaration and says nothing", async () => {
    const id = "media/default media.update $.alt";
    const way = MEDIA_WAYS[id];
    if (way === undefined) throw new Error(`${id} has no way`);
    const trimming: Way = {
      ...way,
      write: (at, value) => way.write(at, typeof value === "string" ? value.trim() : value),
    };
    const planted = [...observations.filter(({ field }) => field.id !== id), ...(await observe(id, trimming))];
    expect(found(planted).map(({ message }) => message)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          new RegExp(`probe "outer spaces"\n {4}changed: trimmed: ${id.replaceAll(/[.$]/g, "\\$&")}\n`),
        ),
      ]),
    );
  });
});
