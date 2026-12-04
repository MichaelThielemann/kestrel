import { describe, expect, it } from "vitest";
import type { FoundRef } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { TransferRoute } from "./derive.ts";
import { completeChecks, outsideRefs, planImport, type PlanRow } from "./plan.ts";
import type { EntryCheck } from "./store.ts";

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const field = (to: number, name: string, required = false): FoundRef => ({ target: "pages", id: id(to), field: name, via: "field", required });
const body = (to: number): FoundRef => ({ target: "media", id: id(to), field: "body", via: "body", required: false });

function page(n: number, source: number, refs: FoundRef[] = [], check: Partial<EntryCheck> = {}, locale = "de"): PlanRow {
  return { n, area: "content", collection: "pages", locale, sourceId: id(source), check: { status: "new", refs, ...check } };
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

describe("completeChecks", () => {
  it("cuts a cycle at its optional ref fields, and makes the members of a cycle of required fields invalid", () => {
    const optional = completeChecks([page(0, 1, [field(2, "parent")]), page(1, 2, [field(1, "related")])], new Set(), always);
    expect(optional.get(0)?.defer).toEqual(["parent"]);
    expect(optional.get(1)?.defer).toEqual(["related"]);
    const required = completeChecks([page(0, 1, [field(2, "owner", true)]), page(1, 2, [field(1, "owner", true)]), page(2, 3, [field(1, "parent")])], new Set(), always);
    expect(required.get(0)).toMatchObject({ status: "invalid", reason: "required-cycle", cycle: ["owner"] });
    expect(required.get(1)).toMatchObject({ status: "invalid", reason: "required-cycle" });
    expect(required.get(2)).toMatchObject({ status: "invalid", reason: "missing-target", missing: [{ field: "parent", target: "pages", id: id(1), via: "field" }] });
  });

  it("does not cut a cycle in a collection the relink pass cannot write", () => {
    const changed = completeChecks([page(0, 1, [field(2, "parent")]), page(1, 2, [field(1, "related")])], new Set(), () => false);
    expect(changed.get(0)).toMatchObject({ status: "invalid", reason: "required-cycle" });
  });

  it("names references to nothing as missing (ref fields) or broken (bodies), and accepts stored targets", () => {
    const rows = [page(0, 1, [field(7, "parent"), body(8)]), page(1, 2, [body(9)]), page(2, 3, [field(9, "parent")])];
    expect(outsideRefs(rows).sort()).toEqual([`media:${id(8)}`, `media:${id(9)}`, `pages:${id(7)}`, `pages:${id(9)}`]);
    const changed = completeChecks(rows, new Set([`pages:${id(9)}`, `media:${id(9)}`]), always);
    expect(changed.get(0)).toMatchObject({ status: "invalid", missing: [{ field: "parent", id: id(7) }], broken: [{ field: "body", id: id(8) }] });
    expect(changed.has(1)).toBe(false);
    expect(changed.has(2)).toBe(false);
  });

  it("makes the second of two entries that would get the same path collide", () => {
    const path = { path: "/team", conflict: null };
    const changed = completeChecks([page(0, 1, [], { path }), page(1, 2, [], { path }), page(2, 2, [], { path }, "en")], new Set(), always);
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
    const changed = completeChecks(rows, new Set([`pages:${id(5)}`, `pages:${id(6)}`, `pages:${id(8)}`, `pages:${id(9)}`]), always);
    expect(changed.has(1)).toBe(false);
    expect(changed.get(2)).toMatchObject({ status: "conflict", reason: "path-duplicate" });
  });

  it("finds a cycle that only a translation's localized reference closes", () => {
    const changed = completeChecks([page(0, 1, [field(2, "parent")]), page(1, 2), page(2, 2, [field(1, "related")], {}, "en")], new Set(), always);
    expect(changed.get(0)?.defer).toEqual(["parent"]);
    expect(changed.get(1)?.defer).toEqual(["related"]);
  });
});

describe("planImport", () => {
  it("runs a document after the targets of its translations' localized references", () => {
    const { decisions } = planImport([page(0, 1, [], {}), page(1, 1, [field(2, "related")], {}, "en"), page(2, 2)], ROUTES, { conflictMode: "skip", includeBroken: false });
    expect(decisions.get(2)).toMatchObject({ wave: 2 });
    expect(decisions.get(0)).toMatchObject({ wave: 4 });
    expect(decisions.get(1)).toMatchObject({ wave: 5 });
  });

  it("runs media first, their texts next, documents by the depth of their references and translations after their document", () => {
    const rows: PlanRow[] = [
      { n: 0, area: "media", collection: null, locale: null, sourceId: id(50), check: { status: "new" }, texts: { de: { alt: "Ein Bild" } } },
      page(1, 1),
      page(2, 2, [field(1, "parent")]),
      page(3, 2, [field(1, "parent")], {}, "en"),
      page(4, 3, [field(2, "parent")]),
    ];
    const { decisions, added } = planImport(rows, ROUTES, { conflictMode: "skip", includeBroken: false });
    expect(decisions.get(0)).toEqual({ run: true, route: "importMedia", wave: 0 });
    expect(added).toEqual([{ area: "details", parent: 0, locale: "de", sourceId: id(50), data: { alt: "Ein Bild" }, decision: { run: true, route: "importMediaDetails", wave: 1 } }]);
    expect(decisions.get(1)).toEqual({ run: true, route: "importCreatePage", wave: 2 });
    expect(decisions.get(2)).toEqual({ run: true, route: "importCreatePage", wave: 4 });
    expect(decisions.get(3)).toEqual({ run: true, route: "importUpdatePage", wave: 5 });
    expect(decisions.get(4)).toEqual({ run: true, route: "importCreatePage", wave: 6 });
  });

  it("skips changed and conflicting entries unless the job overwrites them, and entries with broken references unless chosen", () => {
    const rows = [page(0, 1, [], { status: "changed", existingId: id(1) }), page(1, 2, [], { status: "conflict", reason: "path" }), page(2, 3, [], { broken: [{ field: "body", target: "media", id: id(9), via: "body" }] })];
    const skip = planImport(rows, ROUTES, { conflictMode: "skip", includeBroken: false }).decisions;
    expect([skip.get(0), skip.get(1), skip.get(2)]).toEqual([
      { run: false, outcome: "skipped", reason: "changed" },
      { run: false, outcome: "skipped", reason: "path" },
      { run: false, outcome: "skipped", reason: "broken-reference" },
    ]);
    const overwrite = planImport(rows, ROUTES, { conflictMode: "overwrite", includeBroken: true }).decisions;
    expect([overwrite.get(0), overwrite.get(1), overwrite.get(2)]).toEqual([
      { run: true, route: "importUpdatePage", wave: 2 },
      { run: false, outcome: "skipped", reason: "path" },
      { run: true, route: "importCreatePage", wave: 2 },
    ]);
  });

  it("writes a user's roles and active flag when overwriting, never a new user's flag, and names a missing route", () => {
    const rows: PlanRow[] = [
      { n: 0, area: "users", collection: null, locale: null, sourceId: id(60), check: { status: "changed", existingId: id(61) }, active: false },
      { n: 1, area: "users", collection: null, locale: null, sourceId: id(62), check: { status: "new" }, active: true },
      { n: 2, area: "framing", collection: null, locale: null, sourceId: id(70), check: { status: "new" } },
    ];
    const { decisions, added } = planImport(rows, ROUTES, { conflictMode: "overwrite", includeBroken: false });
    expect(decisions.get(0)).toEqual({ run: true, route: "importUpdateUser", wave: 0 });
    expect(decisions.get(1)).toEqual({ run: true, route: "importUser", wave: 0 });
    expect(added).toEqual([{ area: "flag", parent: 0, locale: null, sourceId: id(60), data: { active: false }, decision: { run: false, outcome: "skipped", reason: "no-route" } }]);
    expect(decisions.get(2)).toEqual({ run: false, outcome: "skipped", reason: "parent-not-imported" });
  });
});
