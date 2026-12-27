import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const MARK = /^ {2}Upgrade rule: (.+)$/;
const VALUE = /^(?:none, by hand|`[^`]+`(?:, `[^`]+`)*)$/;
const REFERENCE_FROM_MAJOR = 7;

interface BreakingEntry {
  section: string;
  inReference: boolean;
  line: number;
  lines: string[];
}

function ruleIds(upgrading: string): Set<string> {
  const ids = new Set<string>();
  let inReference = false;
  for (const text of upgrading.split("\n")) {
    if (text.startsWith("## ")) inReference = text === "## Rule reference";
    if (!inReference || !text.startsWith("| ") || text.startsWith("| Rule id") || text.startsWith("|---")) continue;
    const cell = text.slice(2, text.indexOf(" | "));
    for (const id of cell.matchAll(/`([^`]+)`/g)) ids.add(id[1]!);
  }
  return ids;
}

function breakingEntries(changelog: string): BreakingEntry[] {
  const entries: BreakingEntry[] = [];
  let section: string | undefined;
  let inReference = false;
  let breaking = false;
  let fenced = false;
  let current: BreakingEntry | undefined;
  changelog.split("\n").forEach((text, index) => {
    const heading = /^## (Unreleased|(\d+)\.\d+\.\d+\S*)/.exec(text);
    if (heading !== null && !fenced) {
      section = heading[1] === "Unreleased" || Number(heading[2]) >= 6 ? heading[1] : undefined;
      inReference = heading[1] === "Unreleased" || Number(heading[2]) >= REFERENCE_FROM_MAJOR;
      breaking = false;
      current = undefined;
      return;
    }
    if (/^\s*```/.test(text)) fenced = !fenced;
    if (!fenced && text.startsWith("### ")) {
      breaking = /^### Breaking\b/.test(text);
      current = undefined;
      return;
    }
    if (section === undefined || !breaking) return;
    if (!fenced && /^[-*+] /.test(text)) {
      current = { section, inReference, line: index + 1, lines: [] };
      entries.push(current);
    }
    current?.lines.push(text);
  });
  return entries;
}

function problems(changelog: string, ids: ReadonlySet<string>): string[] {
  const found: string[] = [];
  for (const entry of breakingEntries(changelog)) {
    const where = `${entry.section} line ${entry.line}`;
    const last = [...entry.lines].reverse().find((text) => text.trim() !== "");
    const value = last === undefined ? null : MARK.exec(last)?.[1];
    if (value === null || value === undefined) found.push(`${where}: the entry does not end with "Upgrade rule: …"`);
    else if (!VALUE.test(value))
      found.push(`${where}: "${value}" is neither rule ids in backticks nor "none, by hand"`);
    else if (entry.inReference)
      for (const id of value.matchAll(/`([^`]+)`/g))
        if (!ids.has(id[1]!)) found.push(`${where}: "${id[1]}" is not in the rule reference`);
  }
  return found;
}

const sampleIds = new Set(["deps/zod-range", "steps/removed"]);

describe("breaking entries marked with their upgrade rule", () => {
  it("marks every breaking entry of the 6.0.0 section and later, from 7.0.0 on with rules from the rule reference", () => {
    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    const ids = ruleIds(readFileSync(join(root, "docs", "upgrading.md"), "utf8"));
    expect(ids.size).toBeGreaterThan(20);
    expect(breakingEntries(changelog).filter((entry) => entry.section === "6.0.0").length).toBeGreaterThan(80);
    expect(problems(changelog, ids)).toEqual([]);
  });

  it("reads the ids of the rule reference, several to a row", () => {
    const upgrading = [
      "## Other",
      "| [`not/a-rule`](#a) | x |",
      "## Rule reference",
      "| Rule id | Tier |",
      "|---|---|",
      "| [`steps/removed`](#steps-removed) | source |",
      "| [`deps/a`](#deps-a), `deps/b`, `deps/c` | source |",
      "| `boot/unlinked` | boot |",
      "## Later",
      "| [`not/either`](#a) | x |",
    ].join("\n");
    expect([...ruleIds(upgrading)]).toEqual(["steps/removed", "deps/a", "deps/b", "deps/c", "boot/unlinked"]);
  });

  it("accepts a mark after a paragraph and after a nested list", () => {
    const changelog = [
      "## Unreleased",
      "### Breaking",
      "- A paragraph.",
      "",
      "  Upgrade rule: `deps/zod-range`, `steps/removed`",
      "",
      "- A list:",
      "  - one",
      "",
      "  Upgrade rule: none, by hand",
      "",
      "### Added",
      "- Not a breaking entry.",
    ].join("\n");
    expect(breakingEntries(changelog)).toHaveLength(2);
    expect(problems(changelog, sampleIds)).toEqual([]);
  });

  it("fails an entry without a mark", () => {
    const changelog = [
      "## 6.1.0 – 2026-12-01",
      "### Breaking",
      "- Marked.",
      "",
      "  Upgrade rule: none, by hand",
      "- Not marked.",
      "",
      "  More text.",
    ].join("\n");
    expect(problems(changelog, sampleIds)).toEqual(['6.1.0 line 6: the entry does not end with "Upgrade rule: …"']);
  });

  it("does not take a nested list item for the mark", () => {
    const changelog = [
      "## Unreleased",
      "### Breaking",
      "- Another list:",
      "  - one",
      "  - Upgrade rule: `steps/removed`",
    ].join("\n");
    expect(problems(changelog, sampleIds)).toHaveLength(1);
  });

  it("checks entries written with an asterisk and a heading that goes on after Breaking", () => {
    const changelog = [
      "## Unreleased",
      "### Breaking changes",
      "* Starred entry.",
      "",
      "  Upgrade rule: none, by hand",
      "* Starred and not marked.",
    ].join("\n");
    expect(breakingEntries(changelog)).toHaveLength(2);
    expect(problems(changelog, sampleIds)).toHaveLength(1);
  });

  it("fails a mark that is not the last line of its entry", () => {
    const changelog = [
      "## 6.1.0 – 2026-12-01",
      "### Breaking",
      "- Entry.",
      "",
      "  Upgrade rule: none, by hand",
      "",
      "  Trailing text.",
    ].join("\n");
    expect(problems(changelog, sampleIds)).toHaveLength(1);
  });

  it("fails a rule id that is not in the rule reference", () => {
    const changelog = [
      "## Unreleased",
      "### Breaking",
      "- Entry.",
      "",
      "  Upgrade rule: `steps/removed`, `steps/invented`",
    ].join("\n");
    expect(problems(changelog, sampleIds)).toEqual([
      'Unreleased line 3: "steps/invented" is not in the rule reference',
    ]);
  });

  it("fails a mark that is neither rule ids nor the by-hand form", () => {
    const changelog = [
      "## Unreleased",
      "### Breaking",
      "- One.",
      "",
      "  Upgrade rule: manual",
      "- Two.",
      "",
      "  Upgrade rule: steps/removed",
    ].join("\n");
    expect(problems(changelog, sampleIds)).toHaveLength(2);
  });

  it("checks the mark of a 6.x entry but not whether its rules are still in the reference", () => {
    const changelog = [
      "## 6.0.0 – 2026-11-16",
      "### Breaking",
      "- Gone.",
      "",
      "  Upgrade rule: `steps/gone`",
      "- Bad.",
      "",
      "  Upgrade rule: manual",
    ].join("\n");
    expect(problems(changelog, sampleIds)).toEqual([
      '6.0.0 line 6: "manual" is neither rule ids in backticks nor "none, by hand"',
    ]);
  });

  it("does not check the 5.x sections", () => {
    const changelog = [
      "## 6.0.1 – 2026-11-18",
      "### Fixed",
      "- A fix.",
      "## 5.5.0 – 2026-09-19",
      "### Breaking",
      "- Without a mark.",
    ].join("\n");
    expect(breakingEntries(changelog)).toEqual([]);
    expect(problems(changelog, sampleIds)).toEqual([]);
  });

  it("keeps a list item inside a code fence out of the entries", () => {
    const changelog = [
      "## Unreleased",
      "### Breaking",
      "- Entry with a fence:",
      "  ```",
      "- not an entry",
      "  ```",
      "",
      "  Upgrade rule: none, by hand",
    ].join("\n");
    expect(breakingEntries(changelog)).toHaveLength(1);
    expect(problems(changelog, sampleIds)).toEqual([]);
  });
});
