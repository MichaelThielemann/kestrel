import { describe, expect, it } from "vitest";
import { runAtOnce } from "@michaelthielemann/kestrel-contracts/helpers/background-work";
import type { FoundRef } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { TransferRoute } from "./derive.ts";
import { holdSharedOffline, refusedGaps } from "./incomplete.ts";
import {
  planImportParts,
  outsideRefs,
  planOverwriteParts,
  completeChecksParts,
  type BrokenCounts,
  type IncompleteCounts,
  type OverwriteOption,
  type PlanRow,
} from "./plan.ts";
import type { ConflictMode, EntryCheck } from "./store.ts";

const completeChecks = (...input: Parameters<typeof completeChecksParts>) => runAtOnce(completeChecksParts(...input));
const planImport = (...input: Parameters<typeof planImportParts>) => runAtOnce(planImportParts(...input));
const planOverwrite = (...input: Parameters<typeof planOverwriteParts>) => runAtOnce(planOverwriteParts(...input));

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const field = (to: number, name: string, required = false): FoundRef => ({
  target: "pages",
  id: id(to),
  field: name,
  via: "field",
  required,
});
const body = (to: number): FoundRef => ({ target: "media", id: id(to), field: "body", via: "body", required: false });

function page(
  n: number,
  source: number,
  refs: FoundRef[] = [],
  check: Partial<EntryCheck> = {},
  locale = "de",
): PlanRow {
  return {
    n,
    area: "content",
    collection: "pages",
    locale,
    sourceId: id(source),
    check: { status: "new", refs, ...check },
  };
}

const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
  { pipeline: "importMedia", save: "uploadMedia", kind: "upload" },
  { pipeline: "importMediaDetails", save: "updateMedia", kind: "details" },
  { pipeline: "importUser", save: "createUser", kind: "user" },
  { pipeline: "importUpdateUser", save: "updateUser", kind: "updateUser" },
  { pipeline: "importActivateUser", save: "activateUser", kind: "activateUser" },
];

const always = (): boolean => true;

const MODES: readonly ConflictMode[] = ["skip", "stop", "overwrite"];
const UNDER = {
  neither: { includeBroken: false, removeHiddenBlocks: false },
  includeBroken: { includeBroken: true, removeHiddenBlocks: false },
  removeHiddenBlocks: { includeBroken: false, removeHiddenBlocks: true },
  both: { includeBroken: true, removeHiddenBlocks: true },
};

function countsWhatTheImportDoes(rows: readonly PlanRow[], routes: readonly TransferRoute[]): void {
  const { broken, incomplete, summary } = planOverwrite(rows, routes);
  const areaOf = (row: PlanRow): string => (row.area === "content" ? `content.${row.collection ?? ""}` : row.area);
  for (const choice of ["neither", "includeBroken", "removeHiddenBlocks", "both"] as const) {
    for (const conflictMode of MODES) {
      const { decisions } = planImport(rows, routes, { conflictMode, ...UNDER[choice] });
      const groupOf = (row: PlanRow): "broken" | "skipped" | "offline" | null => {
        const decision = decisions.get(row.n);
        if (decision?.run === true) return row.check?.incomplete?.action === "offline" ? "offline" : null;
        if (decision?.reason === "broken-reference") return "broken";
        return decision?.reason === "incomplete" ? "skipped" : null;
      };
      const done = (of: readonly PlanRow[]) => {
        const groups = of.map(groupOf);
        const ended = (group: string): number => groups.filter((one) => one === group).length;
        return { broken: ended("broken"), skipped: ended("skipped"), offline: ended("offline") };
      };
      const told = (left: BrokenCounts | undefined, gaps: IncompleteCounts | undefined) => {
        const overwriting = conflictMode === "overwrite";
        const dead = (overwriting ? left?.skippedOverwrite : left?.skipped) ?? 0;
        return {
          broken: UNDER[choice].includeBroken ? 0 : dead,
          skipped: (overwriting ? gaps?.skippedOverwrite : gaps?.skipped) ?? 0,
          offline: (overwriting ? gaps?.offlineOverwrite : gaps?.offline) ?? 0,
        };
      };
      const of = JSON.stringify([choice, conflictMode, rows]);
      expect(told(broken.total, incomplete.total[choice]), of).toEqual(done(rows));
      for (const area of new Set(rows.map(areaOf)))
        expect(told(broken.areas[area], incomplete.areas[area]?.[choice]), of).toEqual(
          done(rows.filter((row) => areaOf(row) === area)),
        );
      if (conflictMode !== "overwrite") continue;
      const stored = (group: string): number =>
        rows.filter(
          (row) => groupOf(row) === group && (row.check?.status === "changed" || row.check?.status === "conflict"),
        ).length;
      expect(incomplete.total[choice].skippedOverwrite - incomplete.total[choice].skipped, of).toBe(stored("skipped"));
      if (UNDER[choice].includeBroken) continue;
      expect(broken.total.skippedOverwrite - broken.total.skipped, of).toBe(stored("broken"));
      const knownDocument = (row: PlanRow): boolean =>
        rows.find((other) => other.sourceId === row.sourceId && other.collection === row.collection)?.check
          ?.existingId !== undefined;
      if (rows.some((row) => row.check?.existingId !== undefined && !knownDocument(row))) continue;
      const including = planImport(rows, routes, { conflictMode, ...UNDER.includeBroken }).decisions;
      const needsHidden = (row: PlanRow): boolean => {
        const decision = including.get(row.n);
        return groupOf(row) === "broken" && decision?.run === false && decision.reason !== "undeclared-content";
      };
      const { neither, includeBroken, removeHiddenBlocks, both } = summary.total;
      expect(both - includeBroken - removeHiddenBlocks + neither, of).toBe(rows.filter(needsHidden).length);
    }
  }
}

describe("the parts of the check verdict", () => {
  const rows = Array.from({ length: 1000 }, (_, n) => page(n, n));
  const parts = <T>(work: Generator<void, T, void>): { pauses: number; value: T } => {
    let pauses = 0;
    for (let part = work.next(); ; part = work.next()) {
      if (part.done === true) return { pauses, value: part.value };
      pauses += 1;
    }
  };

  it("lets many entries be interrupted and answers as an uninterrupted run does", () => {
    const overwrite = parts(planOverwriteParts(rows, ROUTES));
    expect(overwrite.pauses).toBeGreaterThanOrEqual(60);
    expect(overwrite.value).toEqual(planOverwrite(rows, ROUTES));
    const checks = parts(completeChecksParts(rows, new Set(), always));
    expect(checks.pauses).toBeGreaterThanOrEqual(20);
    expect(checks.value).toEqual(completeChecks(rows, new Set(), always));
  });
});

describe("completeChecks", () => {
  it("cuts a cycle at its optional ref fields, and makes the members of a cycle of required fields invalid", () => {
    const optional = completeChecks(
      [page(0, 1, [field(2, "parent")]), page(1, 2, [field(1, "related")])],
      new Set(),
      always,
    );
    expect(optional.get(0)?.defer).toEqual(["parent"]);
    expect(optional.get(1)?.defer).toEqual(["related"]);
    const required = completeChecks(
      [page(0, 1, [field(2, "owner", true)]), page(1, 2, [field(1, "owner", true)]), page(2, 3, [field(1, "parent")])],
      new Set(),
      always,
    );
    expect(required.get(0)).toMatchObject({ status: "invalid", reason: "required-cycle", cycle: ["owner"] });
    expect(required.get(1)).toMatchObject({ status: "invalid", reason: "required-cycle" });
    expect(required.get(2)).toMatchObject({
      status: "new",
      missing: [{ field: "parent", target: "pages", id: id(1), via: "field" }],
    });
  });

  it("does not cut a cycle in a collection the relink pass cannot write", () => {
    const changed = completeChecks(
      [page(0, 1, [field(2, "parent")]), page(1, 2, [field(1, "related")])],
      new Set(),
      () => false,
    );
    expect(changed.get(0)).toMatchObject({ status: "invalid", reason: "required-cycle" });
  });

  it("names references to nothing as missing (ref fields) or broken (bodies), and accepts stored targets", () => {
    const rows = [page(0, 1, [field(7, "parent"), body(8)]), page(1, 2, [body(9)]), page(2, 3, [field(9, "parent")])];
    expect(outsideRefs(rows).sort()).toEqual([`media:${id(8)}`, `media:${id(9)}`, `pages:${id(7)}`, `pages:${id(9)}`]);
    const changed = completeChecks(rows, new Set([`pages:${id(9)}`, `media:${id(9)}`]), always);
    expect(changed.get(0)).toMatchObject({
      status: "new",
      missing: [{ field: "parent", id: id(7) }],
      broken: [{ field: "body", id: id(8) }],
    });
    expect(changed.has(1)).toBe(false);
    expect(changed.has(2)).toBe(false);
  });

  it("makes the second of two entries that would get the same path collide", () => {
    const path = { path: "/team", conflict: null };
    const changed = completeChecks(
      [page(0, 1, [], { path }), page(1, 2, [], { path }), page(2, 2, [], { path }, "en")],
      new Set(),
      always,
    );
    expect(changed.get(1)).toMatchObject({ status: "conflict", reason: "path-duplicate" });
    expect(changed.has(2)).toBe(false);
  });

  it("tells same slugs apart by the parent the route's parent field holds, not by another reference to the collection", () => {
    const pending = (parent: number) => ({ path: null, conflict: null, parent: id(parent) });
    const rows = [
      { ...page(0, 1, [field(9, "related"), field(5, "parent")], { path: pending(5) }), slug: "team" },
      { ...page(1, 2, [field(9, "related"), field(6, "parent")], { path: pending(6) }), slug: "team" },
      { ...page(2, 3, [field(8, "related"), field(5, "parent")], { path: pending(5) }), slug: "team" },
    ];
    const changed = completeChecks(
      rows,
      new Set([`pages:${id(5)}`, `pages:${id(6)}`, `pages:${id(8)}`, `pages:${id(9)}`]),
      always,
    );
    expect(changed.has(1)).toBe(false);
    expect(changed.get(2)).toMatchObject({ status: "conflict", reason: "path-duplicate" });
  });

  it("finds a cycle that only a translation's localized reference closes", () => {
    const changed = completeChecks(
      [page(0, 1, [field(2, "parent")]), page(1, 2), page(2, 2, [field(1, "related")], {}, "en")],
      new Set(),
      always,
    );
    expect(changed.get(0)?.defer).toEqual(["parent"]);
    expect(changed.get(1)?.defer).toEqual(["related"]);
  });
});

describe("planImport", () => {
  it("runs a document after the targets of its translations' localized references", () => {
    const { decisions } = planImport(
      [page(0, 1, [], {}), page(1, 1, [field(2, "related")], {}, "en"), page(2, 2)],
      ROUTES,
      { conflictMode: "skip", includeBroken: false },
    );
    expect(decisions.get(2)).toMatchObject({ wave: 2 });
    expect(decisions.get(0)).toMatchObject({ wave: 4 });
    expect(decisions.get(1)).toMatchObject({ wave: 5 });
  });

  it("runs media first, their texts next, documents by the depth of their references and translations after their document", () => {
    const rows: PlanRow[] = [
      {
        n: 0,
        area: "media",
        collection: null,
        locale: null,
        sourceId: id(50),
        check: { status: "new" },
        texts: { de: { alt: "Ein Bild" } },
      },
      page(1, 1),
      page(2, 2, [field(1, "parent")]),
      page(3, 2, [field(1, "parent")], {}, "en"),
      page(4, 3, [field(2, "parent")]),
    ];
    const { decisions, added } = planImport(rows, ROUTES, { conflictMode: "skip", includeBroken: false });
    expect(decisions.get(0)).toEqual({ run: true, route: "importMedia", wave: 0 });
    expect(added).toEqual([
      {
        area: "details",
        parent: 0,
        locale: "de",
        sourceId: id(50),
        data: { alt: "Ein Bild" },
        decision: { run: true, route: "importMediaDetails", wave: 1 },
      },
    ]);
    expect(decisions.get(1)).toEqual({ run: true, route: "importCreatePage", wave: 2 });
    expect(decisions.get(2)).toEqual({ run: true, route: "importCreatePage", wave: 4 });
    expect(decisions.get(3)).toEqual({ run: true, route: "importUpdatePage", wave: 5 });
    expect(decisions.get(4)).toEqual({ run: true, route: "importCreatePage", wave: 6 });
  });

  it("skips changed and conflicting entries unless the job overwrites them, and entries with broken references unless chosen", () => {
    const rows = [
      page(0, 1, [], { status: "changed", existingId: id(1) }),
      page(1, 2, [], { status: "conflict", reason: "path" }),
      page(2, 3, [], { broken: [{ field: "body", target: "media", id: id(9), via: "body" }] }),
    ];
    const skip = planImport(rows, ROUTES, { conflictMode: "skip", includeBroken: false }).decisions;
    expect([skip.get(0), skip.get(1), skip.get(2)]).toEqual([
      { run: false, outcome: "skipped", reason: "changed" },
      { run: false, outcome: "skipped", reason: "path" },
      { run: false, outcome: "skipped", reason: "broken-reference" },
    ]);
    const overwrite = planImport(rows, ROUTES, { conflictMode: "overwrite", includeBroken: true }).decisions;
    expect([overwrite.get(0), overwrite.get(1), overwrite.get(2)]).toEqual([
      { run: true, route: "importUpdatePage", wave: 2, replaces: true },
      { run: false, outcome: "skipped", reason: "path" },
      { run: true, route: "importCreatePage", wave: 2 },
    ]);
  });

  describe("with references to nothing", () => {
    const broken = [{ field: "body", target: "media", id: id(90), via: "body" as const }];
    const hiddenBlocks = [{ field: "body", count: 2 }];
    const left = (reason: string) => ({ run: false, outcome: "skipped", reason });

    it("names them only where they are what keeps the entry out", () => {
      const notes = (row: PlanRow): PlanRow => ({ ...row, collection: "notes" });
      const rows = [
        page(0, 1, [], { broken }),
        page(1, 2, [], { status: "changed", existingId: id(2), broken }),
        page(2, 3, [], { status: "conflict", existingId: id(3), broken }),
        page(3, 4, [], { status: "changed", existingId: id(4), broken, hiddenBlocks }),
        page(4, 5, [], { status: "unchanged", existingId: id(5), broken }),
        page(5, 6, [], { status: "conflict", reason: "path", broken }),
        notes(page(6, 7, [], { broken })),
        notes(page(7, 8, [], { status: "changed", existingId: id(8), broken, hiddenBlocks })),
      ];
      const reasons = (conflictMode: ConflictMode) =>
        rows.map((row) => planImport(rows, ROUTES, { conflictMode, includeBroken: false }).decisions.get(row.n));
      const unchanged = { run: false, outcome: "unchanged" };
      for (const mode of ["skip", "stop"] as const)
        expect(reasons(mode), mode).toEqual([
          left("broken-reference"),
          left("changed"),
          left("conflict"),
          left("changed"),
          unchanged,
          left("path"),
          left("no-route"),
          left("changed"),
        ]);
      expect(reasons("overwrite")).toEqual([
        left("broken-reference"),
        left("broken-reference"),
        left("broken-reference"),
        left("broken-reference"),
        unchanged,
        left("path"),
        left("no-route"),
        left("no-route"),
      ]);
    });

    it("leaves every other entry with the decision it has under includeBroken, whatever its verdict, its language and the kind of its type", () => {
      const routes: TransferRoute[] = [
        ...ROUTES,
        { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
      ];
      const checks: Partial<EntryCheck>[] = (["new", "unchanged", "changed", "conflict", "invalid"] as const).flatMap(
        (status) => [{ status }, { status, existingId: id(1) }].flatMap((check) => [check, { ...check, hiddenBlocks }]),
      );
      const first = [
        undefined,
        page(0, 1),
        page(0, 1, [], { status: "changed", existingId: id(1) }),
        page(0, 1, [], { status: "conflict" }),
      ];
      for (const check of checks) {
        for (const primary of first) {
          for (const collection of ["pages", "settings", "notes"]) {
            const row = { ...page(1, 1, [], { ...check, broken }, primary === undefined ? "de" : "en"), collection };
            const rows = [...(primary === undefined ? [] : [{ ...primary, collection }]), row].map((entry) =>
              collection === "settings" ? { ...entry, sourceId: null } : entry,
            );
            for (const conflictMode of ["skip", "stop", "overwrite"] as const) {
              const every = planImport(rows, routes, {
                conflictMode,
                includeBroken: true,
                removeHiddenBlocks: true,
              }).decisions.get(1);
              for (const removeHiddenBlocks of [false, true]) {
                const without = planImport(rows, routes, {
                  conflictMode,
                  includeBroken: false,
                  removeHiddenBlocks,
                }).decisions.get(1);
                expect(without, JSON.stringify([rows, conflictMode, removeHiddenBlocks])).toEqual(
                  every?.run === true ? left("broken-reference") : every,
                );
              }
            }
          }
        }
      }
    });
  });

  it("updates a stored document whose language is still empty, and never empties its references for a cycle", () => {
    const rows = [
      page(0, 1, [field(2, "parent")], { existingId: id(1), defer: ["parent"] }),
      page(1, 2, [field(1, "related")], { defer: ["related"] }),
    ];
    const { decisions } = planImport(rows, ROUTES, { conflictMode: "skip", includeBroken: false });
    expect([decisions.get(0), decisions.get(1)]).toEqual([
      { run: true, route: "importUpdatePage", wave: 4 },
      { run: true, route: "importCreatePage", wave: 2, defer: ["related"] },
    ]);
    expect(planOverwrite(rows, ROUTES).entries.get(0)).toEqual({ action: "write", reason: null, requires: [] });
  });

  it("writes a user's roles and active flag when overwriting, never a new user's flag, and names a missing route", () => {
    const rows: PlanRow[] = [
      {
        n: 0,
        area: "users",
        collection: null,
        locale: null,
        sourceId: id(60),
        check: { status: "changed", existingId: id(61) },
        active: false,
      },
      { n: 1, area: "users", collection: null, locale: null, sourceId: id(62), check: { status: "new" }, active: true },
      { n: 2, area: "framing", collection: null, locale: null, sourceId: id(70), check: { status: "new" } },
    ];
    const { decisions, added } = planImport(rows, ROUTES, { conflictMode: "overwrite", includeBroken: false });
    expect(decisions.get(0)).toEqual({ run: true, route: "importUpdateUser", wave: 0, replaces: true });
    expect(decisions.get(1)).toEqual({ run: true, route: "importUser", wave: 0 });
    expect(added).toEqual([
      {
        area: "flag",
        parent: 0,
        locale: null,
        sourceId: id(60),
        data: { active: false },
        decision: { run: false, outcome: "skipped", reason: "no-route" },
      },
    ]);
    expect(decisions.get(2)).toEqual({ run: false, outcome: "skipped", reason: "parent-not-imported" });
  });
});

describe("planOverwrite", () => {
  const note = (n: number, source: number, check: Partial<EntryCheck>): PlanRow => ({
    n,
    area: "content",
    collection: "notes",
    locale: "de",
    sourceId: id(source),
    check: { status: "new", ...check },
  });
  const WITH_NOTES: TransferRoute[] = [
    ...ROUTES,
    { pipeline: "importCreateNote", save: "createNote", kind: "create", collection: "notes" },
  ];
  const hidden = [{ field: "body", count: 2 }];
  const broken = [{ field: "body", target: "media", id: id(90), via: "body" as const }];
  const CHOICES: Array<{ includeBroken: boolean; removeHiddenBlocks: boolean; options: OverwriteOption[] }> = [
    { includeBroken: false, removeHiddenBlocks: false, options: [] },
    { includeBroken: true, removeHiddenBlocks: false, options: ["includeBroken"] },
    { includeBroken: false, removeHiddenBlocks: true, options: ["removeHiddenBlocks"] },
    { includeBroken: true, removeHiddenBlocks: true, options: ["includeBroken", "removeHiddenBlocks"] },
  ];

  function agreesWithPlanImport(rows: PlanRow[], routes: TransferRoute[]): void {
    countsWhatTheImportDoes(rows, routes);
    const { entries } = planOverwrite(rows, routes);
    for (const choice of CHOICES) {
      const { decisions } = planImport(rows, routes, {
        conflictMode: "overwrite",
        includeBroken: choice.includeBroken,
        removeHiddenBlocks: choice.removeHiddenBlocks,
      });
      const keeping = (conflictMode: ConflictMode) =>
        planImport(rows, routes, { conflictMode, includeBroken: choice.includeBroken }).decisions;
      for (const row of rows) {
        const plan = entries.get(row.n);
        const decision = decisions.get(row.n);
        const acts =
          plan !== undefined &&
          (plan.action === "replace" || plan.action === "write") &&
          plan.requires.every((option) => choice.options.includes(option));
        expect(decision?.run === true).toBe(acts);
        expect(decision?.run === true && decision.replaces === true).toBe(acts && plan.action === "replace");
        for (const kept of [keeping("skip"), keeping("stop")])
          expect(kept.get(row.n)?.run === true).toBe(acts && plan.action === "write");
      }
    }
  }

  it("skips an entry whose write deletes undeclared parts, names the option and counts with and without it", () => {
    const loss = (total: number, unhidden = 0) => ({ undeclared: { places: [], total, unhidden } });
    const rows: PlanRow[] = [
      page(0, 1, [], { status: "changed", existingId: id(1) }),
      page(1, 2, [], { status: "changed", existingId: id(2), ...loss(3, 1) }),
      page(2, 2, [], {}, "en"),
      page(3, 3, [], { status: "changed", existingId: id(3), hiddenBlocks: hidden, ...loss(2) }),
      page(4, 4, [], { status: "changed", existingId: id(4), broken, ...loss(1) }),
      page(5, 5, [], { status: "conflict", reason: "locked", ...loss(9) }),
    ];
    const { entries, summary, undeclared } = planOverwrite(rows, ROUTES);
    expect([0, 1, 2, 3, 4, 5].map((n) => entries.get(n))).toEqual([
      { action: "replace", reason: null, requires: [] },
      { action: "replace", reason: null, requires: ["removeUndeclared"] },
      { action: "write", reason: null, requires: [] },
      { action: "replace", reason: null, requires: ["removeHiddenBlocks", "removeUndeclared"] },
      { action: "replace", reason: null, requires: ["includeBroken", "removeUndeclared"] },
      { action: "skip", reason: "locked", requires: [] },
    ]);
    expect(summary.total).toEqual({ neither: 1, includeBroken: 1, removeHiddenBlocks: 1, both: 1 });
    expect(undeclared).toMatchObject({
      entries: 3,
      parts: 6,
      unhidden: 1,
      overwrite: { total: { neither: 2, includeBroken: 3, removeHiddenBlocks: 3, both: 4 } },
    });
    const reasons = (removeUndeclared: boolean) =>
      [
        ...planImport(rows, ROUTES, {
          conflictMode: "overwrite",
          includeBroken: true,
          removeHiddenBlocks: true,
          removeUndeclared,
        }).decisions.values(),
      ].map((decision) => (decision.run ? "written" : decision.reason));
    expect(reasons(false)).toEqual([
      "written",
      "undeclared-content",
      "written",
      "undeclared-content",
      "undeclared-content",
      "locked",
    ]);
    expect(reasons(true)).toEqual(["written", "written", "written", "written", "written", "locked"]);
    agreesWithPlanImport(rows, ROUTES);
  });

  it("skips an entry with parts in the file the site does not declare in every mode, and counts per mode what it is imported without", () => {
    const inFile = (total: number, unhidden = 0) => ({ undeclaredInFile: { places: [], total, unhidden } });
    const rows: PlanRow[] = [
      page(0, 1, [], inFile(2, 1)),
      page(1, 1, [], { broken }, "en"),
      page(2, 2, [], { status: "changed", existingId: id(2), ...inFile(3) }),
      page(3, 3, [], {
        status: "changed",
        existingId: id(3),
        ...inFile(4),
        undeclared: { places: [], total: 1, unhidden: 0 },
      }),
      page(4, 4),
    ];
    const { entries, summary, broken: dead, undeclared } = planOverwrite(rows, ROUTES);
    expect([0, 1, 2, 3, 4].map((n) => entries.get(n))).toEqual([
      { action: "write", reason: null, requires: ["removeUndeclared"] },
      { action: "write", reason: null, requires: ["includeBroken", "removeUndeclared"] },
      { action: "replace", reason: null, requires: ["removeUndeclared"] },
      { action: "replace", reason: null, requires: ["removeUndeclared"] },
      { action: "write", reason: null, requires: [] },
    ]);
    expect([summary.total.both, dead.total.skipped]).toEqual([0, 0]);
    expect(undeclared).toMatchObject({
      entries: 1,
      parts: 1,
      inFile: { skip: { entries: 1, parts: 2, unhidden: 1 }, overwrite: { entries: 3, parts: 9, unhidden: 1 } },
      overwrite: { total: { neither: 2, both: 2 } },
      broken: { total: { skipped: 1, skippedOverwrite: 1 } },
    });
    const reasons = (conflictMode: ConflictMode, removeUndeclared: boolean) =>
      [...planImport(rows, ROUTES, { conflictMode, includeBroken: true, removeUndeclared }).decisions.values()].map(
        (decision) => (decision.run ? "written" : decision.reason),
      );
    for (const mode of ["skip", "stop"] as const) {
      expect(reasons(mode, false)).toEqual([
        "undeclared-in-file",
        "parent-not-imported",
        "changed",
        "changed",
        "written",
      ]);
      expect(reasons(mode, true)).toEqual(["written", "written", "changed", "changed", "written"]);
    }
    expect(reasons("overwrite", false)).toEqual([
      "undeclared-in-file",
      "parent-not-imported",
      "undeclared-in-file",
      "undeclared-content",
      "written",
    ]);
    expect(reasons("overwrite", true)).toEqual(["written", "written", "written", "written", "written"]);
    agreesWithPlanImport(rows, ROUTES);
  });

  it("says nothing of undeclared parts where none are deleted", () => {
    expect(
      planOverwrite(
        [
          page(0, 1, [], { status: "changed", existingId: id(1) }),
          page(1, 2, [], { status: "unchanged", existingId: id(2) }),
        ],
        ROUTES,
      ).undeclared,
    ).toBeNull();
  });

  it("does not replace a medium that conflicts with a stored one, which the import never writes over", () => {
    const rows: PlanRow[] = [
      {
        n: 0,
        area: "media",
        collection: null,
        locale: null,
        sourceId: id(50),
        check: { status: "conflict", existingId: id(50), reason: "exists" },
      },
      {
        n: 1,
        area: "media",
        collection: null,
        locale: null,
        sourceId: id(51),
        check: { status: "conflict", existingId: id(52), reason: "location" },
      },
    ];
    const { entries, summary } = planOverwrite(rows, ROUTES);
    expect(entries.get(0)).toEqual({ action: "skip", reason: "exists", requires: [] });
    expect(entries.get(1)).toEqual({ action: "skip", reason: "location", requires: [] });
    expect(summary.total).toEqual({ neither: 0, includeBroken: 0, removeHiddenBlocks: 0, both: 0 });
    agreesWithPlanImport(rows, ROUTES);
  });

  it("skips a changed document of a collection without an update route, naming the missing route", () => {
    const rows = [note(0, 1, { status: "changed", existingId: id(1) }), note(1, 2, {})];
    const { entries } = planOverwrite(rows, WITH_NOTES);
    expect(entries.get(0)).toEqual({ action: "skip", reason: "no-route", requires: [] });
    expect(entries.get(1)).toEqual({ action: "write", reason: null, requires: [] });
    agreesWithPlanImport(rows, WITH_NOTES);
  });

  it("skips a changed or conflicting entry whose stored counterpart the check did not name", () => {
    const rows = [
      page(0, 1, [], { status: "changed" }),
      page(1, 2, [], { status: "conflict", reason: "path" }),
      page(2, 3, [], { status: "conflict" }),
    ];
    const { entries } = planOverwrite(rows, ROUTES);
    expect(entries.get(0)).toEqual({ action: "skip", reason: "changed", requires: [] });
    expect(entries.get(1)).toEqual({ action: "skip", reason: "path", requires: [] });
    expect(entries.get(2)).toEqual({ action: "skip", reason: "conflict", requires: [] });
    agreesWithPlanImport(rows, ROUTES);
  });

  it("replaces a changed document whose path another entry of the file takes first, as the import does", () => {
    const path = { path: "/team", conflict: null };
    const rows = [page(0, 1, [], { path }), page(1, 2, [], { status: "changed", existingId: id(2), path })];
    const changed = completeChecks(rows, new Set(), always);
    expect(changed.get(1)).toMatchObject({ status: "conflict", reason: "path-duplicate", existingId: id(2) });
    const completed = rows.map((row) => ({ ...row, check: changed.get(row.n) ?? row.check }));
    expect(planOverwrite(completed, ROUTES).entries.get(1)).toEqual({ action: "replace", reason: null, requires: [] });
    agreesWithPlanImport(completed, ROUTES);
  });

  it("names the options a replacement needs, also for a translation whose document needs one, and counts them per choice", () => {
    const rows: PlanRow[] = [
      page(0, 1, [], { status: "changed", existingId: id(1) }),
      page(1, 2, [], { status: "changed", existingId: id(2), broken }),
      page(2, 3, [], { status: "changed", existingId: id(3), hiddenBlocks: hidden }),
      page(3, 4, [], { status: "conflict", reason: "locked", existingId: id(4), broken, hiddenBlocks: hidden }),
      page(4, 5, [], { broken }),
      page(5, 5, [], {}, "en"),
      {
        n: 6,
        area: "users",
        collection: null,
        locale: null,
        sourceId: id(60),
        check: { status: "changed", existingId: id(61) },
      },
      page(7, 6, [], { status: "unchanged", existingId: id(6) }),
    ];
    const { entries, summary } = planOverwrite(rows, ROUTES);
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((n) => entries.get(n))).toEqual([
      { action: "replace", reason: null, requires: [] },
      { action: "replace", reason: null, requires: ["includeBroken"] },
      { action: "replace", reason: null, requires: ["removeHiddenBlocks"] },
      { action: "replace", reason: null, requires: ["includeBroken", "removeHiddenBlocks"] },
      { action: "write", reason: null, requires: ["includeBroken"] },
      { action: "write", reason: null, requires: ["includeBroken"] },
      { action: "replace", reason: null, requires: [] },
      { action: "unchanged", reason: null, requires: [] },
    ]);
    expect(summary.total).toEqual({ neither: 2, includeBroken: 3, removeHiddenBlocks: 3, both: 5 });
    expect(summary.areas).toEqual({
      "content.pages": { neither: 1, includeBroken: 2, removeHiddenBlocks: 2, both: 4 },
      users: { neither: 1, includeBroken: 1, removeHiddenBlocks: 1, both: 1 },
    });
    agreesWithPlanImport(rows, ROUTES);
  });

  it("skips what refers to an entry that is skipped for its references, and its other languages, and writes all of them with includeBroken", () => {
    const missing = [{ field: "parent", target: "pages", id: id(9), via: "field" as const }];
    const rows = [
      page(0, 3, [field(2, "parent")]),
      page(1, 2, [field(1, "parent")]),
      page(2, 1, [field(9, "parent")], { missing }),
      page(3, 1, [], {}, "en"),
      page(4, 4, [field(5, "parent")]),
      page(5, 5, [], { status: "conflict", existingId: id(5) }),
    ];
    const reasons = (includeBroken: boolean) =>
      [...planImport(rows, ROUTES, { conflictMode: "skip", includeBroken }).decisions.values()].map((decision) =>
        decision.run ? "run" : decision.reason,
      );
    expect(reasons(false)).toEqual([
      "missing-target",
      "missing-target",
      "broken-reference",
      "parent-not-imported",
      "run",
      "conflict",
    ]);
    expect(reasons(true)).toEqual(["run", "run", "run", "run", "run", "conflict"]);
    expect(planOverwrite(rows, ROUTES).broken.total.skipped).toBe(3);
  });

  it("counts the entries skipped for references to nothing as the import without includeBroken skips them, in every conflict mode", () => {
    const rows: PlanRow[] = [
      page(0, 1, [], { status: "changed", existingId: id(1), broken }),
      page(1, 2, [], { broken }),
      page(2, 2, [], {}, "en"),
      page(3, 3, [], { status: "invalid", reason: "required-cycle", broken }),
      page(4, 4, [], { status: "unchanged", existingId: id(4), broken }),
      page(5, 5),
      { n: 6, area: "media", collection: null, locale: null, sourceId: id(50), check: { status: "new", broken } },
      page(7, 7, [], {
        status: "changed",
        existingId: id(7),
        broken,
        incomplete: { action: "skip", gaps: [], total: 1 },
      }),
      page(8, 8, [], {
        status: "conflict",
        reason: "path",
        broken,
        incomplete: { action: "skip", gaps: [], total: 1 },
      }),
    ];
    const { broken: counted } = planOverwrite(rows, ROUTES);
    expect(counted).toEqual({
      total: { skipped: 2, skippedOverwrite: 3 },
      areas: { "content.pages": { skipped: 1, skippedOverwrite: 2 }, media: { skipped: 1, skippedOverwrite: 1 } },
    });
    for (const conflictMode of ["skip", "overwrite", "stop"] as const) {
      const { decisions } = planImport(rows, ROUTES, { conflictMode, includeBroken: false });
      expect(
        [...decisions.values()].filter((decision) => !decision.run && decision.reason === "broken-reference"),
      ).toHaveLength(conflictMode === "overwrite" ? counted.total.skippedOverwrite : counted.total.skipped);
    }
    expect(planOverwrite([page(0, 1)], ROUTES).broken).toEqual({
      total: { skipped: 0, skippedOverwrite: 0 },
      areas: {},
    });
    agreesWithPlanImport(rows, ROUTES);
  });
});

describe("entries with empty required fields", () => {
  const gaps = (locale: string, action: "offline" | "skip" = "offline") => ({
    action,
    gaps: [{ locale, paths: ["/title"], total: 1 }],
    total: 1,
  });
  const broken = [{ field: "body", target: "media", id: id(90), via: "body" as const }];
  const hiddenBlocks = [{ field: "body", count: 2 }];
  const OPTIONS = [false, true].flatMap((includeBroken) =>
    [false, true].map((removeHiddenBlocks) => ({ includeBroken, removeHiddenBlocks })),
  );
  const left = (reason: string) => ({ run: false, outcome: "skipped", reason });

  it("leaves an entry out that would put a gap into live content, before its broken references and hidden blocks and whatever the options", () => {
    const rows = [
      page(0, 1, [], { status: "changed", existingId: id(1), broken, hiddenBlocks, incomplete: gaps("de", "skip") }),
      page(1, 1, [], { incomplete: gaps("en") }, "en"),
      page(2, 2, [], { incomplete: gaps("de") }),
      page(3, 3, [], { existingId: id(3), broken, incomplete: gaps("de", "skip") }),
    ];
    for (const options of OPTIONS) {
      const { decisions } = planImport(rows, ROUTES, { conflictMode: "overwrite", ...options });
      expect([decisions.get(0), decisions.get(3)]).toEqual([left("incomplete"), left("incomplete")]);
      expect(decisions.get(2)).toMatchObject({ run: true });
      for (const conflictMode of MODES)
        expect(planImport(rows, ROUTES, { conflictMode, ...options }).decisions.get(3)).toEqual(left("incomplete"));
    }
    countsWhatTheImportDoes(rows, ROUTES);
  });

  it("names the reason that keeps an entry out without its gaps too", () => {
    const incomplete = gaps("de", "skip");
    const rows = [
      page(0, 1, [], { status: "unchanged", existingId: id(1), broken, incomplete }),
      page(1, 2, [], { status: "changed", existingId: id(2), broken, incomplete }),
      page(2, 3, [], { status: "conflict", existingId: id(3), incomplete }),
      page(3, 4, [], { status: "conflict", reason: "path", incomplete }),
      page(4, 5, [], { status: "changed", existingId: id(5) }),
      page(5, 5, [], { status: "changed", existingId: id(5), incomplete: gaps("en", "skip") }, "en"),
      { ...page(6, 6, [], { incomplete }), collection: "notes" },
    ];
    const reasons = (conflictMode: ConflictMode, includeBroken: boolean) =>
      [0, 1, 2, 3, 5, 6].map((n) => planImport(rows, ROUTES, { conflictMode, includeBroken }).decisions.get(n));
    const unchanged = { run: false, outcome: "unchanged" };
    for (const includeBroken of [false, true]) {
      for (const mode of ["skip", "stop"] as const)
        expect(reasons(mode, includeBroken), mode).toEqual([
          unchanged,
          left("changed"),
          left("conflict"),
          left("path"),
          left("changed"),
          left("no-route"),
        ]);
      expect(reasons("overwrite", includeBroken)).toEqual([
        unchanged,
        left("incomplete"),
        left("incomplete"),
        left("path"),
        left("incomplete"),
        left("no-route"),
      ]);
    }
    countsWhatTheImportDoes(rows, ROUTES);
  });

  it("writes no entry that would put a gap into live content, whatever its verdict, its language, the kind of its type and the choices", () => {
    const routes: TransferRoute[] = [
      ...ROUTES,
      { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
    ];
    const incomplete = gaps("de", "skip");
    const checks: Partial<EntryCheck>[] = (["new", "unchanged", "changed", "conflict", "invalid"] as const).flatMap(
      (status) =>
        [{ status }, { status, existingId: id(1) }].flatMap((check) => [
          check,
          { ...check, broken },
          { ...check, hiddenBlocks },
        ]),
    );
    const first = [
      undefined,
      page(0, 1),
      page(0, 1, [], { status: "changed", existingId: id(1) }),
      page(0, 1, [], { status: "unchanged", existingId: id(1) }),
    ];
    for (const check of checks) {
      for (const primary of first) {
        for (const collection of ["pages", "settings"]) {
          const row = { ...page(1, 1, [], { ...check, incomplete }, primary === undefined ? "de" : "en"), collection };
          const rows = [...(primary === undefined ? [] : [{ ...primary, collection }]), row].map((entry) =>
            collection === "settings" ? { ...entry, sourceId: null } : entry,
          );
          for (const conflictMode of MODES)
            for (const options of OPTIONS)
              expect(
                planImport(rows, routes, { conflictMode, ...options }).decisions.get(1),
                JSON.stringify([rows, conflictMode, options]),
              ).toMatchObject({ run: false });
        }
      }
    }
  });

  it("counts what is left out and what arrives offline, per area and by conflict mode", () => {
    const rows = [
      page(0, 1, [], { status: "changed", existingId: id(1), incomplete: gaps("de", "skip") }),
      page(1, 2, [], { incomplete: gaps("de") }),
      page(2, 3, [], { status: "changed", existingId: id(3), incomplete: gaps("de") }),
      page(3, 4, [], { status: "invalid", reason: "required-cycle", incomplete: gaps("de") }),
      page(4, 5),
      page(5, 6, [], { existingId: id(6), incomplete: gaps("de", "skip") }),
      page(6, 7, [], { status: "unchanged", existingId: id(7), incomplete: gaps("de", "skip") }),
      page(7, 8, [], { status: "conflict", reason: "path", incomplete: gaps("de", "skip") }),
    ];
    const under = (found: IncompleteCounts) => ({
      neither: found,
      includeBroken: found,
      removeHiddenBlocks: found,
      both: found,
    });
    const counts = under({ skipped: 1, skippedOverwrite: 2, offline: 1, offlineOverwrite: 2 });
    expect(planOverwrite(rows, ROUTES).incomplete).toEqual({ total: counts, areas: { "content.pages": counts } });
    expect(planOverwrite([page(0, 1)], ROUTES).incomplete).toEqual({
      total: under({ skipped: 0, skippedOverwrite: 0, offline: 0, offlineOverwrite: 0 }),
      areas: {},
    });
    countsWhatTheImportDoes(rows, ROUTES);
  });

  it("counts under each choice of the options what an import with exactly these does", () => {
    const rows = [
      page(0, 1, [], { broken, incomplete: gaps("de") }),
      page(1, 1, [], { incomplete: gaps("en") }, "en"),
      page(2, 2, [], { incomplete: gaps("de") }),
      page(3, 3, [], { status: "changed", existingId: id(3), hiddenBlocks, incomplete: gaps("de") }),
      page(4, 4, [], { status: "changed", existingId: id(4), broken, hiddenBlocks, incomplete: gaps("de") }),
      page(5, 5, [], { status: "changed", existingId: id(5), broken, hiddenBlocks, incomplete: gaps("de", "skip") }),
      page(6, 6, [], { broken }),
    ];
    const { broken: links, incomplete } = planOverwrite(rows, ROUTES);
    expect(links.total).toEqual({ skipped: 2, skippedOverwrite: 3 });
    expect(incomplete.total).toEqual({
      neither: { skipped: 0, skippedOverwrite: 1, offline: 1, offlineOverwrite: 1 },
      includeBroken: { skipped: 0, skippedOverwrite: 1, offline: 3, offlineOverwrite: 3 },
      removeHiddenBlocks: { skipped: 0, skippedOverwrite: 1, offline: 1, offlineOverwrite: 2 },
      both: { skipped: 0, skippedOverwrite: 1, offline: 3, offlineOverwrite: 5 },
    });
    expect(incomplete.areas).toEqual({ "content.pages": incomplete.total });
    countsWhatTheImportDoes(rows, ROUTES);
  });

  it("names an area whose entries only an option brings in", () => {
    const none = { skipped: 0, skippedOverwrite: 0, offline: 0, offlineOverwrite: 0 };
    const one = { ...none, offline: 1, offlineOverwrite: 1 };
    expect(planOverwrite([page(0, 1, [], { broken, incomplete: gaps("de") })], ROUTES).incomplete.areas).toEqual({
      "content.pages": { neither: none, includeBroken: one, removeHiddenBlocks: none, both: one },
    });
  });

  it("counts every entry at most once per choice and conflict mode, whatever its verdict, its gaps, its references and its language", () => {
    const routes: TransferRoute[] = [
      ...ROUTES,
      { pipeline: "importSetSettings", save: "setSettings", kind: "set", collection: "settings" },
    ];
    const either = <T extends object>(check: Partial<EntryCheck>, more: T) => [check, { ...check, ...more }];
    const checks = (["new", "unchanged", "changed", "conflict", "invalid"] as const)
      .flatMap((status) => either({ status }, { existingId: id(1) }))
      .flatMap((check) => either(check, { broken }))
      .flatMap((check) => either(check, { hiddenBlocks }))
      .flatMap((check) => [check, { ...check, incomplete: gaps("de") }, { ...check, incomplete: gaps("de", "skip") }]);
    for (const collection of ["pages", "settings"]) {
      const entry = (n: number, check: Partial<EntryCheck>, locale: string): PlanRow => ({
        ...page(n, 1, [], check, locale),
        collection,
        ...(collection === "settings" ? { sourceId: null } : {}),
      });
      for (const check of checks) {
        countsWhatTheImportDoes([entry(0, check, "de")], routes);
        for (const first of [
          {},
          { broken },
          { incomplete: gaps("de") },
          { incomplete: gaps("de", "skip") },
          { status: "changed" as const, existingId: id(1), hiddenBlocks },
          { status: "changed" as const, existingId: id(1), broken },
        ])
          countsWhatTheImportDoes([entry(0, first, "de"), entry(1, check, "en")], routes);
      }
    }
  });

  it("holds every language of a document offline when they share the state and one has a gap", () => {
    const shared = { ...gaps("en"), shared: true as const };
    const rows = [
      page(0, 1),
      page(1, 1, [], { incomplete: shared }, "en"),
      page(2, 2, [], { incomplete: gaps("de") }),
      page(3, 2, [], {}, "en"),
      page(4, 3, [], { status: "invalid", reason: "path" }),
      page(5, 3, [], { incomplete: shared }, "en"),
    ];
    const changed = holdSharedOffline(rows);
    expect(changed.get(0)?.incomplete).toEqual(shared);
    expect(changed.get(1)?.incomplete).toEqual(shared);
    expect([...changed.keys()]).toEqual([0, 1, 5]);
  });

  it("reads the gaps of a refused run, and none from another refusal", () => {
    expect(
      refusedGaps({
        reason: "incomplete",
        locale: "de",
        gaps: [{ locale: "de", paths: ["/title"], total: 1 }],
        total: 1,
      }),
    ).toEqual(gaps("de", "skip"));
    expect(refusedGaps({ reason: "stale", gaps: [], total: 0 })).toBeNull();
    expect(refusedGaps(undefined)).toBeNull();
  });
});
