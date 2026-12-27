import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyFreeze,
  applyToolchain,
  compareSurface,
  computeHashes,
  CONTRACTS_DIR,
  contractCompilerOptions,
  readSurface,
  releaseSurface,
  TOOLCHAIN,
  trackedFiles,
  UNFROZEN_FILES,
  type Surface,
} from "./contractSurface.ts";
import { tempDir } from "../test-fixtures/tempDir.ts";

describe("the frozen contract surface", () => {
  it("matches the hashes recorded in packages/contracts/surface.json", () => {
    const hashes = computeHashes(join(CONTRACTS_DIR, "src"), contractCompilerOptions(CONTRACTS_DIR));
    expect(compareSurface(readSurface(), hashes, TOOLCHAIN).map((problem) => problem.message)).toEqual([]);
  }, 60_000);

  it("leaves out only the files the surface does not freeze", () => {
    const { declarations, suites } = trackedFiles(join(CONTRACTS_DIR, "src"));
    expect(declarations).not.toContain("errors.ts");
    expect(UNFROZEN_FILES.filter((file) => suites.includes(file) || declarations.includes(file))).toEqual([]);
    expect(declarations.length).toBeGreaterThan(0);
    expect(suites.length).toBeGreaterThan(0);
  });
});

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  types: [],
  skipLibCheck: true,
};

const DECLARATION = "export interface Store {\n  save(id: string): Promise<void>;\n}\n";
const SUITE =
  'export function storeTests(make: () => unknown): void {\n  if (make() === undefined) throw new Error("no store");\n}\n';

const dirs: string[] = [];

function hashesOf(files: Record<string, string>): Record<string, string> {
  const dir = tempDir("contract-surface-");
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return computeHashes(dir, options);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the hash of a contract file", () => {
  const base = hashesOf({ "store.ts": DECLARATION, "store.contract.test.ts": SUITE });

  it("ignores comments and whitespace in a declaration and in a suite", () => {
    const edited = hashesOf({
      "store.ts": `/** Saves one document. */\nexport interface Store {\n\n    // the id of the document\n    save( id : string ) : Promise<void> ;\n}\n`,
      "store.contract.test.ts": `/** Checks a store. */\nexport function storeTests( make : () => unknown ) : void {\n\n  // the store must exist\n  if ( make() === undefined ) throw new Error( "no store" );\n}\n`,
    });
    expect(edited).toEqual(base);
  });

  it("changes with a signature of a frozen declaration", () => {
    const changed = hashesOf({
      "store.ts": DECLARATION.replace("id: string", "id: string, force: boolean"),
      "store.contract.test.ts": SUITE,
    });
    expect(changed["store.ts"]).not.toBe(base["store.ts"]);
    expect(changed["store.contract.test.ts"]).toBe(base["store.contract.test.ts"]);
  });

  it("changes with a value of the step access table of a step set", () => {
    const read = (file: string) => readFileSync(join(CONTRACTS_DIR, "src", file), "utf8");
    const source = read("workflow.steps.ts");
    const files = (text: string) => ({
      "workflow.steps.ts": text,
      "helpers/stepSet.ts": read("helpers/stepSet.ts"),
      "stepSet.ts": read("stepSet.ts"),
    });
    const recorded = hashesOf(files(source))["workflow.steps.ts"];
    const edited = source.replace(
      '"workflow.history": { reads: ["params.id"]',
      '"workflow.history": { reads: ["params.id", "identity"]',
    );
    expect(edited).not.toBe(source);
    expect(hashesOf(files(edited))["workflow.steps.ts"]).not.toBe(recorded);
  });

  it("changes with what a shared suite asserts", () => {
    const changed = hashesOf({
      "store.ts": DECLARATION,
      "store.contract.test.ts": SUITE.replace("no store", "store missing"),
    });
    expect(changed["store.contract.test.ts"]).not.toBe(base["store.contract.test.ts"]);
    expect(changed["store.ts"]).toBe(base["store.ts"]);
  });

  it("covers only the top-level files that are frozen", () => {
    const hashes = hashesOf({
      "store.ts": DECLARATION,
      "errors.ts": "export type E = string;\n",
      "store.unit.test.ts": "export const x = 1;\n",
      "helpers/util.ts": "export const y = 2;\n",
    });
    expect(Object.keys(hashes)).toEqual(["store.ts"]);
  });
});

const TS = "5.9.3";

function recorded(overrides: Record<string, Partial<Surface["entries"][string]>> = {}, typescript = TS): Surface {
  return {
    typescript,
    entries: {
      "store.ts": { hash: "a", addedIn: "6.0.1", ...overrides["store.ts"] },
      "store.contract.test.ts": { hash: "b", addedIn: "6.0.1", ...overrides["store.contract.test.ts"] },
    },
  };
}

describe("comparing the recorded surface with the files", () => {
  it("is quiet when every hash is the recorded one", () => {
    expect(compareSurface(recorded(), { "store.ts": "a", "store.contract.test.ts": "b" }, TS)).toEqual([]);
  });

  it("states the rule for a changed frozen declaration: never in place, a new contract next to the old one, ask the owner", () => {
    const [problem] = compareSurface(recorded(), { "store.ts": "changed", "store.contract.test.ts": "b" }, TS);
    expect(problem?.file).toBe("store.ts");
    expect(problem?.message).toMatch(/frozen since 6\.0\.1/);
    expect(problem?.message).toMatch(/never changes in place, not even in a major release/);
    expect(problem?.message).toMatch(/new contract file next to the old one \(name@N\+1\)/);
    expect(problem?.message).toMatch(/goes to the owner/);
    expect(problem?.message).not.toMatch(/contracts:freeze/);
  });

  it("names the meaning of a changed shared suite and the way out for a restructuring", () => {
    const [problem] = compareSurface(recorded(), { "store.ts": "a", "store.contract.test.ts": "changed" }, TS);
    expect(problem?.message).toMatch(/meaning in executable form/);
    expect(problem?.message).toMatch(/--unchanged/);
  });

  it("asks only for a freeze where the file is not released yet or the suite change is already recorded", () => {
    const entries = recorded({
      "store.ts": { addedIn: "Unreleased" },
      "store.contract.test.ts": { changedIn: "Unreleased" },
    });
    const problems = compareSurface(entries, { "store.ts": "x", "store.contract.test.ts": "y" }, TS);
    expect(problems.map((problem) => problem.message)).toEqual([
      expect.stringMatching(/changed again after it was recorded as changed; run pnpm contracts:freeze/),
      expect.stringMatching(/not released yet, so run pnpm contracts:freeze/),
    ]);
  });

  it("reports a file that is not recorded and a recorded file that is gone", () => {
    const problems = compareSurface(recorded(), { "store.ts": "a", "other.ts": "c" }, TS);
    expect(problems.map((problem) => problem.file)).toEqual(["other.ts", "store.contract.test.ts"]);
    expect(problems[0]?.message).toMatch(/not in surface\.json/);
    expect(problems[1]?.message).toMatch(/removing it needs a major/);
  });

  it("treats a recorded removal as settled while the file stays away, and refuses it when the file is back", () => {
    const entries: Surface = {
      typescript: TS,
      entries: { "store.ts": { hash: null, addedIn: "6.0.1", changedIn: "Unreleased" } },
    };
    expect(compareSurface(entries, {}, TS)).toEqual([]);
    expect(compareSurface(entries, { "store.ts": "a" }, TS)).toHaveLength(1);
  });

  it("names the toolchain rehash only when the compiler version differs and a hash is off", () => {
    const old = recorded({}, "5.8.0");
    expect(compareSurface(old, { "store.ts": "a", "store.contract.test.ts": "b" }, TS)).toEqual([]);
    const problems = compareSurface(old, { "store.ts": "z", "store.contract.test.ts": "b" }, TS);
    expect(problems.at(-1)?.message).toMatch(/recorded with TypeScript 5\.8\.0 and 5\.9\.3 is installed.*--toolchain/);
    expect(
      compareSurface(recorded(), { "store.ts": "z", "store.contract.test.ts": "b" }, TS).map((problem) => problem.file),
    ).toEqual(["store.ts"]);
  });
});

describe("recording the surface", () => {
  const initial = { initialVersion: "6.0.1", toolchain: TS };

  it("records every file of a first surface with the released version and the compiler version", () => {
    const { surface } = applyFreeze(null, { "store.ts": "a" }, initial);
    expect(surface).toEqual({ typescript: TS, entries: { "store.ts": { hash: "a", addedIn: "6.0.1" } } });
  });

  it("adds a new file as Unreleased without marking it as a change", () => {
    const { surface } = applyFreeze(
      recorded(),
      { "store.ts": "a", "store.contract.test.ts": "b", "media.ts": "m" },
      initial,
    );
    expect(surface.entries["media.ts"]).toEqual({ hash: "m", addedIn: "Unreleased" });
    expect(surface.entries["store.ts"]).toEqual({ hash: "a", addedIn: "6.0.1" });
  });

  it("rehashes a file that is not released yet without marking a change", () => {
    const { surface } = applyFreeze(
      recorded({ "store.ts": { addedIn: "Unreleased" } }),
      { "store.ts": "z", "store.contract.test.ts": "b" },
      initial,
    );
    expect(surface.entries["store.ts"]).toEqual({ hash: "z", addedIn: "Unreleased" });
  });

  it("refuses a changed released declaration and records nothing", () => {
    expect(() => applyFreeze(recorded(), { "store.ts": "z", "store.contract.test.ts": "b" }, initial)).toThrow(
      /store\.ts is frozen since 6\.0\.1 and a frozen contract never changes in place, not even in a major release/,
    );
    expect(() =>
      applyFreeze(recorded(), { "store.ts": "z", "store.contract.test.ts": "y" }, { ...initial, unchanged: "same" }),
    ).toThrow(/never changes in place/);
  });

  it("refuses a released declaration that is back after its removal was recorded", () => {
    const entries: Surface = {
      typescript: TS,
      entries: { "store.ts": { hash: null, addedIn: "6.0.1", changedIn: "Unreleased" } },
    };
    expect(() => applyFreeze(entries, { "store.ts": "a" }, initial)).toThrow(/never changes in place/);
  });

  it("marks a changed released suite as changed in Unreleased", () => {
    const { surface } = applyFreeze(recorded(), { "store.ts": "a", "store.contract.test.ts": "y" }, initial);
    expect(surface.entries["store.contract.test.ts"]).toEqual({ hash: "y", addedIn: "6.0.1", changedIn: "Unreleased" });
  });

  it("keeps the meaning of a changed suite given a reason", () => {
    const { surface } = applyFreeze(
      recorded(),
      { "store.ts": "a", "store.contract.test.ts": "y" },
      { ...initial, unchanged: "same assertions, restructured" },
    );
    expect(surface.entries["store.contract.test.ts"]).toEqual({
      hash: "y",
      addedIn: "6.0.1",
      unchangedMeaning: "same assertions, restructured",
    });
  });

  it("drops the reason of a suite that changes again without one, and marks the change", () => {
    const entries = recorded({ "store.contract.test.ts": { unchangedMeaning: "same assertions, restructured" } });
    const { surface } = applyFreeze(entries, { "store.ts": "a", "store.contract.test.ts": "w" }, initial);
    expect(surface.entries["store.contract.test.ts"]).toEqual({ hash: "w", addedIn: "6.0.1", changedIn: "Unreleased" });
  });

  it("does not let a reason replace a change already recorded for the suite", () => {
    const entries = recorded({ "store.contract.test.ts": { changedIn: "Unreleased" } });
    expect(() =>
      applyFreeze(entries, { "store.ts": "a", "store.contract.test.ts": "y" }, { ...initial, unchanged: "same" }),
    ).toThrow(/no released shared suite changed/);
  });

  it("refuses a reason when no released suite changed", () => {
    expect(() =>
      applyFreeze(recorded(), { "store.ts": "a", "store.contract.test.ts": "b" }, { ...initial, unchanged: "same" }),
    ).toThrow(/no released shared suite changed/);
  });

  it("records the removal of a released file and forgets a removed file that was never released", () => {
    const entries: Surface = {
      ...recorded(),
      entries: { ...recorded().entries, "new.ts": { hash: "n", addedIn: "Unreleased" } },
    };
    const { surface } = applyFreeze(entries, { "store.contract.test.ts": "b" }, initial);
    expect(surface.entries["store.ts"]).toEqual({ hash: null, addedIn: "6.0.1", changedIn: "Unreleased" });
    expect(surface.entries["new.ts"]).toBeUndefined();
  });

  it("refuses to record anything while the recorded compiler version differs from the installed one", () => {
    expect(() =>
      applyFreeze(recorded({}, "5.8.0"), { "store.ts": "a", "store.contract.test.ts": "b" }, initial),
    ).toThrow(/--toolchain first/);
  });

  it("stamps every Unreleased marker with the version at the release and drops the reasons", () => {
    const entries = recorded({
      "store.ts": { addedIn: "Unreleased" },
      "store.contract.test.ts": { changedIn: "Unreleased", unchangedMeaning: "same" },
    });
    expect(releaseSurface(entries, "6.1.0")).toEqual({
      typescript: TS,
      entries: {
        "store.ts": { hash: "a", addedIn: "6.1.0" },
        "store.contract.test.ts": { hash: "b", addedIn: "6.0.1", changedIn: "6.1.0" },
      },
    });
  });
});

describe("rehashing after a TypeScript update", () => {
  const files = { "store.ts": "A", "store.contract.test.ts": "B" };

  it("rehashes every entry and the compiler version without changing a marker", () => {
    const old = recorded(
      {
        "store.ts": { addedIn: "Unreleased" },
        "store.contract.test.ts": { changedIn: "Unreleased", unchangedMeaning: "same" },
      },
      "5.8.0",
    );
    expect(applyToolchain(old, files, TS)).toEqual({
      typescript: TS,
      entries: {
        "store.ts": { hash: "A", addedIn: "Unreleased" },
        "store.contract.test.ts": { hash: "B", addedIn: "6.0.1", changedIn: "Unreleased", unchangedMeaning: "same" },
      },
    });
  });

  it("is refused while the recorded compiler version is the installed one", () => {
    expect(() => applyToolchain(recorded(), files, TS)).toThrow(/applies only after a TypeScript update/);
  });

  it("is refused when the set of files differs, so a contract change cannot ride along", () => {
    const old = recorded({}, "5.8.0");
    expect(() => applyToolchain(old, { "store.ts": "A" }, TS)).toThrow(/files differ.*store\.contract\.test\.ts/);
    expect(() => applyToolchain(old, { ...files, "media.ts": "M" }, TS)).toThrow(/files differ.*media\.ts/);
  });

  it("leaves a recorded removal as it is", () => {
    const old: Surface = {
      typescript: "5.8.0",
      entries: { ...recorded().entries, "gone.ts": { hash: null, addedIn: "6.0.1", changedIn: "Unreleased" } },
    };
    expect(applyToolchain(old, files, TS).entries["gone.ts"]).toEqual({
      hash: null,
      addedIn: "6.0.1",
      changedIn: "Unreleased",
    });
  });
});
