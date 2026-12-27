import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TRANSFER_ENTRY_REASONS, TRANSFER_JOB_REASONS, TRANSFER_REQUEST_REASONS } from "./module.ts";

const dir = dirname(fileURLToPath(import.meta.url));
const sourcesOf = (folder: string): string[] =>
  readdirSync(folder)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "reasons.ts")
    .map((file) => readFileSync(join(folder, file), "utf8"));
const sources = sourcesOf(dir).join("\n");

const CHECK_STEPS = ["authn-multi", "content-default", "media-default", "site-default"]
  .flatMap((name) => sourcesOf(join(dir, "..", name)))
  .join("\n");
const NOTE_STEPS = [
  ...["content-default", "workflow-default"].map((name) => join(dir, "..", name)),
  ...["helpers", "internal"].map((name) => join(dir, "..", "contracts", "src", name)),
]
  .flatMap(sourcesOf)
  .join("\n");

const SETS = { TRANSFER_REQUEST_REASONS, TRANSFER_JOB_REASONS, TRANSFER_ENTRY_REASONS };
const NOT_REASONS: readonly string[] = ["lost", "string"];

const literals = (source: string, pattern: RegExp): string[] =>
  [...source.matchAll(pattern)].map((match) => match[1] ?? "");

describe("transfer/default: the reasons", () => {
  it("lists every reason the source writes", () => {
    const written = [
      ...sources.matchAll(/\breason:(?!\s*\{)\s*((?:[^,}\n]|\n(?=\s*[?:|&])|(?<=[?|&]\s*)\n)*)/g),
    ].flatMap((match) => literals((match[1] ?? "").replace(/[=!]== "[^"]*"/g, ""), /"([^"]*)"/g));
    written.push(
      ...literals(sources, /\b(?:skip|refuse|refusal)\(\s*"([^"]*)"/g),
      ...literals(sources, /\binvalid\(\s*check,\s*"([^"]*)"/g),
      ...literals(sources, /(?<!\bskipped: [\w.]*)\breason \?\? "([^"]*)"/g),
    );
    const constants = new Map(
      [...sources.matchAll(/\bconst ([A-Z][A-Z_]*) = "([^"]*)";/g)].map((match) => [match[1], match[2] ?? ""]),
    );
    for (const [, name] of sources.matchAll(/\breason: ([A-Z][A-Z_]*)\b/g))
      written.push(constants.get(name) ?? `${name} is not a text constant`);
    expect(
      written.filter(
        (reason) => !Object.values(SETS).some((set) => Object.hasOwn(set, reason)) && !NOT_REASONS.includes(reason),
      ),
    ).toEqual([]);
  });

  it("lists every reason of an answer among those of a refused request", () => {
    expect(
      literals(sources, /details: \{\s*reason: "([^"]*)"/g).filter(
        (reason) => !Object.hasOwn(TRANSFER_REQUEST_REASONS, reason),
      ),
    ).toEqual([]);
  });

  it("lists every reason a check step gives an entry", () => {
    const given = literals(
      CHECK_STEPS,
      /status: "(?:changed|unchanged|conflict)"(?:[^{}\n]|\{(?:[^{}\n]|\{[^{}\n]*\})*\})*\breason: "([^"]*)"/g,
    );
    expect(new Set(given)).toEqual(
      new Set(["differs", "unique", "exists", "location", "same-file", "username", "path"]),
    );
    expect(given.filter((reason) => !Object.hasOwn(TRANSFER_ENTRY_REASONS, reason))).toEqual([]);
  });

  it("lists every reason of a note", () => {
    const noted = literals(NOTE_STEPS, /\breport\(\{\s*reason: "([^"]*)"/g);
    expect(new Set(noted)).toEqual(new Set(["incomplete", "state-not-kept", "corrected", "corrected-more"]));
    expect(noted.filter((reason) => !Object.hasOwn(TRANSFER_ENTRY_REASONS, reason))).toEqual([]);
  });

  it.each(Object.entries(SETS))("uses every reason of %s", (_name, set) => {
    const everywhere = `${sources}\n${CHECK_STEPS}\n${NOTE_STEPS}`;
    expect(
      Object.keys(set).filter(
        (reason) =>
          reason !== "unknown" && !everywhere.includes(`"${reason}"`) && !new RegExp(`\\b${reason}: `).test(sources),
      ),
    ).toEqual([]);
  });

  it("lists every set in a table of the README", () => {
    const tables = [
      ...readFileSync(join(dir, "README.md"), "utf8").matchAll(
        /\| Reason \| Situation \|\n\|---\|---\|\n((?:\|.*\n)+)/g,
      ),
    ].map((match) => literals(match[1] ?? "", /^\| `([^`]+)` \|/gm).sort());
    expect(tables).toEqual(Object.values(SETS).map((set) => Object.keys(set).sort()));
  });

  it("gives a reason the same situation in every set", () => {
    const situations = new Map<string, Set<string>>();
    for (const set of Object.values(SETS))
      for (const [reason, situation] of Object.entries(set))
        situations.set(reason, (situations.get(reason) ?? new Set()).add(situation));
    expect([...situations].filter(([, said]) => said.size > 1)).toEqual([]);
  });
});
