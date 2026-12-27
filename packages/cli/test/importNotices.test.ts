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

async function imported(
  checked: Record<string, unknown>,
  items: unknown[],
  choice: Partial<ImportChoice>,
): Promise<{ progress: string; risk: string[] }> {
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
  await runImport(
    new Scripted("http://127.0.0.1:1", new Map()),
    file,
    {
      mode: "import",
      conflictMode: "skip",
      includeBroken: false,
      removeHiddenBlocks: false,
      removeUndeclared: false,
      omitHiddenBlocks: false,
      partBytes: 1024,
      ...choice,
    },
    async (lines) => (risk.push(...lines), true),
    { progress: written, pollMs: 1 },
  );
  return { progress, risk };
}

const each = (n: number, one: string, many: string): string => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const left = (progress: string): string[] =>
  progress.split("\n").filter((line) => /left as (they are|it is)/.test(line));

describe("what an import announces before it starts", () => {
  const checked = {
    summary: { "content.pages": { new: 1, changed: 6 }, media: { conflict: 1 } },
    hiddenBlocks: { pages: 4 },
    overwrite: { total: { neither: 1, includeBroken: 3, removeHiddenBlocks: 2, both: 5 }, areas: {} },
  };
  const hidden = (n: number): string =>
    each(
      n,
      "entry is left as it is because the file lacks the hidden blocks its stored document has; --remove-hidden-blocks replaces it as well.",
      "entries are left as they are because the file lacks the hidden blocks their stored documents have; --remove-hidden-blocks replaces them as well.",
    );
  const others = (n: number): string =>
    each(n, "changed or conflicting entry is left as it is.", "changed or conflicting entries are left as they are.");

  it.each([
    [{}, 1, [others(5), hidden(1)], 0],
    [{ includeBroken: true }, 3, [others(2), hidden(2)], 0],
    [{ removeHiddenBlocks: true }, 2, [others(5)], 1],
    [{ includeBroken: true, removeHiddenBlocks: true }, 5, [others(2)], 2],
  ])(
    "counts what an overwrite with %o replaces and leaves from the plan of the check",
    async (options, replaced, notices, losing) => {
      const { progress, risk } = await imported(checked, [], { conflictMode: "overwrite", ...options });
      expect(left(progress)).toEqual(notices);
      expect(risk.slice(0, 2)).toEqual([
        each(
          replaced,
          "existing entry will be replaced. Its current content is lost unless the site's version history keeps it.",
          "existing entries will be replaced. Their current content is lost unless the site's version history keeps it.",
        ),
        `Saves by editors to the same ${replaced === 1 ? "entry" : "entries"} while the import runs can be replaced as well.`,
      ]);
      expect(risk.slice(2)).toEqual(
        losing === 0
          ? []
          : [
              each(
                losing,
                "entry loses the hidden blocks of its stored document, which the file does not carry.",
                "of them lose the hidden blocks of their stored documents, which the file does not carry.",
              ),
            ],
      );
    },
  );

  it("leaves every changed or conflicting entry without overwriting, and does not ask", async () => {
    const { progress, risk } = await imported(checked, [], {});
    expect(left(progress)).toEqual([others(7)]);
    expect(risk).toEqual([]);
  });

  it("does not ask when an overwrite replaces nothing", async () => {
    const { progress, risk } = await imported(
      {
        summary: { media: { conflict: 2 } },
        hiddenBlocks: null,
        overwrite: { total: { neither: 0, includeBroken: 0, removeHiddenBlocks: 0, both: 0 }, areas: {} },
      },
      [],
      { conflictMode: "overwrite" },
    );
    expect(left(progress)).toEqual([others(2)]);
    expect(risk).toEqual([]);
  });

  it("asks about every changed or conflicting entry when the server names no plan", async () => {
    const { progress, risk } = await imported({ ...checked, overwrite: undefined }, [], { conflictMode: "overwrite" });
    expect(left(progress)).toEqual([hidden(4)]);
    expect(risk[0]).toContain("7 existing entries will be replaced.");
  });

  describe("about entries with an empty required field", () => {
    const counts = (skipped: number, skippedOverwrite: number, offline: number, offlineOverwrite: number) => ({
      skipped,
      skippedOverwrite,
      offline,
      offlineOverwrite,
    });
    const incomplete = {
      total: {
        neither: counts(1, 3, 1, 2),
        includeBroken: counts(1, 3, 4, 5),
        removeHiddenBlocks: counts(1, 3, 1, 6),
        both: counts(1, 3, 4, 7),
      },
      areas: {},
    };
    const about = (progress: string): string[] =>
      progress.split("\n").filter((line) => line.includes("empty required field"));
    const out = (n: number): string =>
      each(
        n,
        "entry is left out because it would put an empty required field into live content.",
        "entries are left out because they would put an empty required field into live content.",
      );
    const offline = (n: number): string =>
      `${each(n, "entry is", "entries are")} imported offline because of an empty required field.`;

    it.each([
      [{}, 1, 1],
      [{ conflictMode: "stop" }, 1, 1],
      [{ includeBroken: true }, 1, 4],
      [{ conflictMode: "overwrite" }, 3, 2],
      [{ conflictMode: "overwrite", includeBroken: true }, 3, 5],
      [{ conflictMode: "overwrite", removeHiddenBlocks: true }, 3, 6],
      [{ conflictMode: "overwrite", includeBroken: true, removeHiddenBlocks: true }, 3, 7],
    ] as const)("says for %o how many are left out and how many arrive offline", async (choice, skipped, drafts) => {
      expect(about((await imported({ ...checked, incomplete }, [], choice)).progress)).toEqual([
        out(skipped),
        offline(drafts),
      ]);
    });

    it("counts a stored entry that is left out for its gaps not once more among the changed ones", async () => {
      expect(left((await imported({ ...checked, incomplete }, [], { conflictMode: "overwrite" })).progress)).toEqual([
        others(3),
        hidden(1),
      ]);
      expect(left((await imported({ ...checked, incomplete }, [], {})).progress)).toEqual([others(7)]);
    });

    it("says nothing where there is none or the server names no counts", async () => {
      const none = counts(0, 0, 0, 0);
      for (const given of [
        undefined,
        null,
        { total: { neither: none, includeBroken: none, removeHiddenBlocks: none, both: none }, areas: {} },
      ])
        expect(
          about((await imported({ ...checked, incomplete: given }, [], { conflictMode: "overwrite" })).progress),
        ).toEqual([]);
    });
  });

  describe("about entries with a link to nothing", () => {
    const broken = { total: { skipped: 1, skippedOverwrite: 4 }, areas: {} };
    const about = (progress: string): string[] =>
      progress.split("\n").filter((line) => line.includes("points at nothing"));
    const several = (n: number, also = ""): string =>
      `${n} entries are left out because a relation, link or media id in them points at nothing; --include-broken imports them${also}.`;
    const single =
      "1 entry is left out because a relation, link or media id in it points at nothing; --include-broken imports it.";

    it.each([
      [{}, [single], [others(7)]],
      [{ conflictMode: "stop" }, [single], []],
      [
        { conflictMode: "overwrite" },
        [several(4, ", 1 of them only together with --remove-hidden-blocks")],
        [others(2), hidden(1)],
      ],
      [{ conflictMode: "overwrite", removeHiddenBlocks: true }, [several(4)], [others(2)]],
      [{ includeBroken: true }, [], [others(7)]],
      [{ conflictMode: "overwrite", includeBroken: true }, [], [others(2), hidden(2)]],
    ] as const)(
      "says for %o how many are left out, and counts none of them among the changed ones too",
      async (choice, notices, stay) => {
        const { progress } = await imported({ ...checked, broken }, [], choice);
        expect(about(progress)).toEqual(notices);
        expect(left(progress)).toEqual(stay);
      },
    );

    it("names --remove-hidden-blocks where no left out entry comes without it", async () => {
      const total = { neither: 1, includeBroken: 1, removeHiddenBlocks: 1 };
      const told = async (n: number) =>
        about(
          (
            await imported(
              {
                ...checked,
                overwrite: { total: { ...total, both: 1 + n }, areas: {} },
                broken: { total: { skipped: 0, skippedOverwrite: n }, areas: {} },
              },
              [],
              { conflictMode: "overwrite" },
            )
          ).progress,
        );
      expect(await told(2)).toEqual([several(2, ", only together with --remove-hidden-blocks")]);
      expect(await told(1)).toEqual([
        single.replace("imports it.", "imports it, only together with --remove-hidden-blocks."),
      ]);
    });
  });

  it("names nothing the import leaves out or writes where the server refuses to start it because of conflictMode stop", async () => {
    const counts = { skipped: 1, skippedOverwrite: 1, offline: 1, offlineOverwrite: 1 };
    const found = {
      ...checked,
      broken: { total: { skipped: 1, skippedOverwrite: 1 }, areas: {} },
      incomplete: {
        total: { neither: counts, includeBroken: counts, removeHiddenBlocks: counts, both: counts },
        areas: {},
      },
    };
    const items = [
      {
        area: "content",
        collection: "pages",
        locale: "de",
        sourceId: "Added",
        label: "Added",
        check: "new",
        problems: { broken: [{ field: "body", target: "pages", id: "gone", via: "body" }] },
        overwrite: { action: "write", reason: null, requires: ["includeBroken"] },
      },
    ];
    const lines = async (stopBlocked: boolean, choice: Partial<ImportChoice>): Promise<number> =>
      (await imported({ ...found, stopBlocked }, items, choice)).progress
        .split("\n")
        .filter((line) => /left out|imported offline|is imported although/.test(line)).length;
    expect(await lines(true, { conflictMode: "stop" })).toBe(0);
    expect(await lines(true, { conflictMode: "stop", includeBroken: true })).toBe(0);
    expect(await lines(false, { conflictMode: "stop" })).toBe(3);
    expect(await lines(true, { conflictMode: "skip" })).toBe(3);
    expect(await lines(true, { conflictMode: "skip", includeBroken: true })).toBe(3);
  });

  describe("about entries that hold parts the site no longer declares", () => {
    const total = (neither: number, includeBroken: number, removeHiddenBlocks: number, both: number) => ({
      total: { neither, includeBroken, removeHiddenBlocks, both },
      areas: {},
    });
    const none = { skipped: 0, skippedOverwrite: 0, offline: 0, offlineOverwrite: 0 };
    const noGaps = { total: { neither: none, includeBroken: none, removeHiddenBlocks: none, both: none }, areas: {} };
    const entry = (label: string, loss: unknown, requires: string[]) => ({
      area: "content",
      collection: "pages",
      locale: "de",
      sourceId: label,
      label,
      check: "changed",
      problems: { undeclared: loss },
      overwrite: { action: "replace", reason: null, requires },
    });
    const place = (path: string, kind = "member", name = "old") => ({ path, kind, name });
    const items = [
      entry(
        "Start",
        {
          places: [place("/body/0", "type", "teaser"), place("/body/1/hidden", "member", "hidden")],
          total: 9,
          unhidden: 1,
        },
        ["removeUndeclared"],
      ),
      entry("Both", { places: [place("/seo/old")], total: 1, unhidden: 0 }, ["removeHiddenBlocks", "removeUndeclared"]),
      entry("Broken", { places: [place("/body", "value", "body")], total: 1, unhidden: 0 }, [
        "includeBroken",
        "removeUndeclared",
      ]),
    ];
    const found = {
      summary: { "content.pages": { changed: 5 } },
      hiddenBlocks: { pages: 1 },
      overwrite: total(2, 2, 2, 2),
      broken: { total: { skipped: 0, skippedOverwrite: 1 }, areas: {} },
      incomplete: noGaps,
      undeclared: {
        entries: 3,
        parts: 11,
        unhidden: 1,
        inFile: { skip: { entries: 0, parts: 0, unhidden: 0 }, overwrite: { entries: 0, parts: 0, unhidden: 0 } },
        overwrite: total(3, 4, 4, 5),
        broken: { total: { skipped: 0, skippedOverwrite: 1 }, areas: {} },
        incomplete: noGaps,
      },
    };
    const start =
      "  content.pages Start (de): /body/0 (block teaser), /body/1/hidden and 7 more; 1 hidden block becomes visible to visitors";
    const both = "  content.pages Both (de): /seo/old";
    const lines = (progress: string): string[] =>
      progress
        .split("\n")
        .filter(
          (line) =>
            /undeclared|declares?|content\.pages |left (as|out)|hidden in the file/.test(line) &&
            !line.startsWith("  content.pages:"),
        );

    it("leaves them alone with their places and the option that replaces them, and counts each entry once", async () => {
      const { progress, risk } = await imported(found, items, { conflictMode: "overwrite" });
      expect(lines(progress)).toEqual([
        "2 entries are left as they are because replacing them deletes parts of their stored documents that the site no longer declares; --remove-undeclared replaces them as well, 1 of them only together with --remove-hidden-blocks:",
        start,
        both,
        "1 entry is left out because a relation, link or media id in it points at nothing; --include-broken imports it, only together with --remove-undeclared.",
      ]);
      expect(risk).toHaveLength(2);
    });

    it("lists with --remove-undeclared what is lost before it asks, and says that hidden blocks become visible", async () => {
      const { progress, risk } = await imported(found, items, { conflictMode: "overwrite", removeUndeclared: true });
      expect(risk).toEqual([
        "3 existing entries will be replaced. Their current content is lost unless the site's version history keeps it.",
        "Saves by editors to the same entries while the import runs can be replaced as well.",
        "1 entry loses parts of its stored document that the site no longer declares:",
        start,
        "1 block that is hidden in the stored content becomes visible to visitors, because the mark that hides it is among these parts.",
      ]);
      expect(lines(progress)).toEqual([
        hidden(1),
        "1 entry is left out because a relation, link or media id in it points at nothing; --include-broken imports it.",
      ]);
      expect(
        (
          await imported(found, items, {
            conflictMode: "overwrite",
            removeUndeclared: true,
            includeBroken: true,
            removeHiddenBlocks: true,
          })
        ).risk.filter((line) => line.startsWith("  ")),
      ).toEqual([start, both, "  content.pages Broken (de): /body (all of it)"]);
    });

    describe("in the file", () => {
      const inFile = (
        label: string,
        action: "write" | "replace",
        requires: string[],
        more: Record<string, unknown> = {},
      ) => ({
        ...entry(label, undefined, requires),
        check: action === "write" ? "new" : "changed",
        problems: {
          undeclaredInFile: {
            places: [place("/body/0", "type", "teaser"), place("/body/1/hidden", "member", "hidden")],
            total: 2,
            unhidden: 1,
          },
          ...more,
        },
        overwrite: { action, reason: null, requires },
      });
      const report = [
        inFile("Added", "write", ["removeUndeclared"]),
        inFile("Edited", "replace", ["removeUndeclared"]),
        inFile("Twice", "replace", ["removeUndeclared"], {
          undeclared: { places: [place("/seo/old")], total: 1, unhidden: 0 },
        }),
        inFile("Dead link", "write", ["includeBroken", "removeUndeclared"]),
      ];
      const checkedFile = {
        summary: { "content.pages": { new: 2, changed: 3 } },
        overwrite: total(1, 1, 1, 1),
        broken: { total: { skipped: 1, skippedOverwrite: 1 }, areas: {} },
        incomplete: noGaps,
        undeclared: {
          ...found.undeclared,
          entries: 1,
          overwrite: total(3, 3, 3, 3),
          broken: { total: { skipped: 1, skippedOverwrite: 1 }, areas: {} },
        },
      };
      const parts = "/body/0 (block teaser), /body/1/hidden; 1 hidden block becomes visible to visitors";
      const nowhere =
        "1 entry is left out because a relation, link or media id in it points at nothing; --include-broken imports it";

      it("leaves the entries out with their places and the option that imports them without the parts", async () => {
        expect(lines((await imported(checkedFile, report, {})).progress)).toEqual([
          "3 changed or conflicting entries are left as they are.",
          "1 entry is left out because it holds parts in the file that the site does not declare; --remove-undeclared imports it without them:",
          `  content.pages Added (de): ${parts}`,
          `${nowhere}, only together with --remove-undeclared.`,
        ]);
        expect(lines((await imported(checkedFile, report, { conflictMode: "overwrite" })).progress)).toEqual([
          "1 entry is left as it is because replacing it deletes parts of its stored document that the site no longer declares; --remove-undeclared replaces it as well:",
          "  content.pages Twice (de): /seo/old",
          "2 entries are left out because they hold parts in the file that the site does not declare; --remove-undeclared imports them without these parts:",
          `  content.pages Added (de): ${parts}`,
          `  content.pages Edited (de): ${parts}`,
          `${nowhere}, only together with --remove-undeclared.`,
        ]);
      });

      it("names with --remove-undeclared what the entries are imported without, and the hidden blocks that become visible", async () => {
        const { progress, risk } = await imported(checkedFile, report, { removeUndeclared: true });
        expect(lines(progress)).toEqual([
          "3 changed or conflicting entries are left as they are.",
          `${nowhere}.`,
          "1 entry is imported without parts that it holds in the file and the site does not declare:",
          `  content.pages Added (de): ${parts}`,
          "1 block that is hidden in the file becomes visible to visitors, because the mark that hides it is among these parts.",
        ]);
        expect(risk).toEqual([]);
      });
    });

    it("says nothing of them where no stored entry is replaced", async () => {
      for (const conflictMode of ["skip", "stop"] as const)
        expect((await imported(found, items, { conflictMode })).progress).not.toContain("declares");
    });
  });

  it("lists an entry with a link to nothing only where the chosen options write it", async () => {
    const item = (label: string, check: string, overwrite: unknown) => ({
      area: "content",
      collection: "pages",
      locale: "de",
      sourceId: label,
      label,
      check,
      problems: { broken: [{ field: "body", target: "pages", id: "gone", via: "body" }] },
      overwrite,
    });
    const plan = (action: string, requires: string[] = ["includeBroken"], reason: string | null = null) => ({
      action,
      reason,
      requires,
    });
    const items = [
      item("Added", "new", plan("write")),
      item("Edited", "changed", plan("replace")),
      item("Hidden", "changed", plan("replace", ["includeBroken", "removeHiddenBlocks"])),
      item("Same", "unchanged", plan("unchanged", [])),
      item("Taken", "conflict", plan("skip", [], "path")),
      item("Invalid", "invalid", plan("skip", [], "missing-target")),
    ];
    const listed = async (choice: Partial<ImportChoice>, given: unknown[] = items): Promise<string[]> =>
      [
        ...(await imported(checked, given, { includeBroken: true, ...choice })).progress.matchAll(
          /^ {2}content\.pages (\w+) \(de\): body → pages gone$/gm,
        ),
      ].map((match) => match[1] ?? "");
    expect(await listed({})).toEqual(["Added"]);
    expect(await listed({ conflictMode: "stop" })).toEqual(["Added"]);
    expect(await listed({ conflictMode: "overwrite" })).toEqual(["Added", "Edited"]);
    expect(await listed({ conflictMode: "overwrite", removeHiddenBlocks: true })).toEqual([
      "Added",
      "Edited",
      "Hidden",
    ]);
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
    expect(outcomeLine(ended("unchanged", "skipped", "skipped"))).toBe(
      "imported 0 of 3 entries, 1 unchanged, 2 skipped",
    );
    expect(
      outcomeLine(ended("failed", "cancelled", "deferred", "skipped", "unchanged", "updated", "created", "created")),
    ).toBe(
      "imported 3 of 8 entries, 1 unchanged, 1 skipped, 1 written without all of its references, 1 cancelled, 1 failed",
    );
    expect(outcomeLine(ended("deferred", "deferred"))).toBe(
      "imported 0 of 2 entries, 2 written without all of their references",
    );
    expect(outcomeLine([])).toBe("imported 0 of 0 entries");
  });
});
