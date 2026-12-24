import { writeFileSync } from "node:fs";
import { Writable } from "node:stream";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TransferClient, type TransferStep } from "../src/transfer/client.ts";
import { outcomeLine, runImport, type ImportChoice } from "../src/transfer/import.ts";
import { removeDir, tempDir } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function imported(checked: Record<string, unknown>, items: unknown[], choice: Partial<ImportChoice>): Promise<{ progress: string; risk: string[] }> {
  class Scripted extends TransferClient {
    private phase = "checked";

    override async call(step: TransferStep): Promise<Record<string, unknown>> {
      if (step === "transfer.confirm") this.phase = "finished";
      if (step === "transfer.job") return { id: "job-1", phase: this.phase, failure: null, summary: {}, ...checked };
      return { id: "job-1", items };
    }
  }
  const dir = tempDir("import-notices");
  dirs.push(dir);
  const file = join(dir, "site.zip");
  writeFileSync(file, "zip");
  let progress = "";
  const written = new Writable({
    write: (chunk, _encoding, done) => {
      progress += String(chunk);
      done();
    },
  });
  const risk: string[] = [];
  await runImport(new Scripted("http://127.0.0.1:1", new Map()), file, { mode: "import", conflictMode: "skip", includeBroken: false, removeHiddenBlocks: false, omitHiddenBlocks: false, partBytes: 1024, ...choice }, async (lines) => (risk.push(...lines), true), { progress: written, pollMs: 1 });
  return { progress, risk };
}

const left = (progress: string): string[] => progress.split("\n").filter((line) => line.includes("left as they are"));

describe("what an import announces before it starts", () => {
  const checked = { summary: { "content.pages": { new: 1, changed: 6 }, media: { conflict: 1 } }, hiddenBlocks: { pages: 4 }, overwrite: { total: { neither: 1, includeBroken: 3, removeHiddenBlocks: 2, both: 5 }, areas: {} } };
  const hidden = (n: number): string => `${n} entries are left as they are because the file lacks the hidden blocks their stored documents have; --remove-hidden-blocks replaces them as well.`;
  const others = (n: number): string => `${n} changed or conflicting entries are left as they are.`;

  it.each([
    [{}, 1, [others(5), hidden(1)], 0],
    [{ includeBroken: true }, 3, [others(2), hidden(2)], 0],
    [{ removeHiddenBlocks: true }, 2, [others(5)], 1],
    [{ includeBroken: true, removeHiddenBlocks: true }, 5, [others(2)], 2],
  ])("counts what an overwrite with %o replaces and leaves from the plan of the check", async (options, replaced, notices, losing) => {
    const { progress, risk } = await imported(checked, [], { conflictMode: "overwrite", ...options });
    expect(left(progress)).toEqual(notices);
    expect(risk[0]).toMatch(new RegExp(`^${replaced} existing entries will be replaced\\.`));
    expect(risk.filter((line) => line.includes("lose the hidden blocks"))).toEqual(losing === 0 ? [] : [`${losing} of them lose the hidden blocks of their stored documents, which the file does not carry.`]);
  });

  it("leaves every changed or conflicting entry without overwriting, and does not ask", async () => {
    const { progress, risk } = await imported(checked, [], {});
    expect(left(progress)).toEqual([others(7)]);
    expect(risk).toEqual([]);
  });

  it("does not ask when an overwrite replaces nothing", async () => {
    const { progress, risk } = await imported({ summary: { media: { conflict: 2 } }, hiddenBlocks: null, overwrite: { total: { neither: 0, includeBroken: 0, removeHiddenBlocks: 0, both: 0 }, areas: {} } }, [], { conflictMode: "overwrite" });
    expect(left(progress)).toEqual([others(2)]);
    expect(risk).toEqual([]);
  });

  it("asks about every changed or conflicting entry when the server names no plan", async () => {
    const { progress, risk } = await imported({ ...checked, overwrite: undefined }, [], { conflictMode: "overwrite" });
    expect(left(progress)).toEqual([hidden(4)]);
    expect(risk[0]).toContain("7 existing entries will be replaced.");
  });

  it("lists an entry with a link to nothing only where the chosen options write it", async () => {
    const item = (label: string, check: string, overwrite: unknown) => ({ area: "content", collection: "pages", locale: "de", sourceId: label, label, check, problems: { broken: [{ field: "body", target: "pages", id: "gone", via: "body" }] }, overwrite });
    const plan = (action: string, requires: string[] = ["includeBroken"], reason: string | null = null) => ({ action, reason, requires });
    const items = [
      item("Added", "new", plan("write")),
      item("Edited", "changed", plan("replace")),
      item("Hidden", "changed", plan("replace", ["includeBroken", "removeHiddenBlocks"])),
      item("Same", "unchanged", plan("unchanged", [])),
      item("Taken", "conflict", plan("skip", [], "path")),
      item("Invalid", "invalid", plan("skip", [], "missing-target")),
    ];
    const listed = async (choice: Partial<ImportChoice>, given: unknown[] = items): Promise<string[]> => [...(await imported(checked, given, { includeBroken: true, ...choice })).progress.matchAll(/^ {2}content\.pages (\w+) \(de\): body → pages gone$/gm)].map((match) => match[1] ?? "");
    expect(await listed({})).toEqual(["Added"]);
    expect(await listed({ conflictMode: "stop" })).toEqual(["Added"]);
    expect(await listed({ conflictMode: "overwrite" })).toEqual(["Added", "Edited"]);
    expect(await listed({ conflictMode: "overwrite", removeHiddenBlocks: true })).toEqual(["Added", "Edited", "Hidden"]);
    expect(await listed({ includeBroken: false })).toEqual([]);
    const planless = items.map((entry) => ({ ...entry, overwrite: undefined }));
    expect(await listed({}, planless)).toEqual(["Added"]);
    expect(await listed({ conflictMode: "overwrite" }, planless)).toEqual(["Added", "Edited", "Hidden", "Taken"]);
  });
});

describe("what an import says at its end", () => {
  const ended = (...outcomes: (string | null)[]) => outcomes.map((outcome) => ({ outcome }));

  it("counts only created and updated entries as imported and names every other outcome with its number", () => {
    expect(outcomeLine(ended("created", "updated"))).toBe("imported 2 of 2 entries");
    expect(outcomeLine(ended("unchanged", "skipped", "skipped"))).toBe("imported 0 of 3 entries, 1 unchanged, 2 skipped");
    expect(outcomeLine(ended("failed", "cancelled", "deferred", "skipped", "unchanged", "updated", "created", "created"))).toBe("imported 3 of 8 entries, 1 unchanged, 1 skipped, 1 written without all of its references, 1 cancelled, 1 failed");
    expect(outcomeLine(ended("deferred", "deferred"))).toBe("imported 0 of 2 entries, 2 written without all of their references");
    expect(outcomeLine([])).toBe("imported 0 of 0 entries");
  });
});
