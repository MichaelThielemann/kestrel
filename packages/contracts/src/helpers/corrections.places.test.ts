import { describe, expect, it } from "vitest";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import { validateSchema } from "@michaelthielemann/kestrel/schema";
import type { TransferReportLine } from "../transferContext.ts";
import { correctSentTexts, correctText, correctTexts } from "./corrections.texts.ts";
import {
  boundedPointer,
  CORRECTED_OUTPUT,
  CORRECTION_CHANGES,
  CORRECTIONS_LIMIT,
  keysOf,
  noteCorrections,
  PATH_LIMIT,
  pointerTo,
  withCorrections,
  withoutCorrections,
  type CorrectedAt,
  type Correction,
  type CorrectionChange,
  type Place,
} from "./corrections.ts";
import { correctedFields } from "../internal/corrections.ts";
import { markupLoss, mergedMarkupLoss } from "./markup.ts";
import { REMOVED_LIMIT } from "./text-characters.ts";

type Random = () => number;
type AtPointer = Omit<CorrectedAt, "path"> & { path: string };

function random(seed: number): Random {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    const mixed = Math.imul(state ^ (state >>> 15), state | 1);
    const last = mixed ^ (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61));
    return ((last ^ (last >>> 14)) >>> 0) / 2 ** 32;
  };
}

const below = (next: Random, end: number): number => Math.floor(next() * end);
const pick = <T>(next: Random, list: readonly [T, ...T[]]): T => list[below(next, list.length)] ?? list[0];

const NAMES = [
  "a",
  "b",
  "text",
  "0",
  "1",
  "01",
  "-1",
  "10",
  "1e3",
  "",
  "a/b",
  "~",
  "~1",
  "__proto__",
  "ä",
  "999999999",
  "1000000000",
  "9007199254740993",
] as const;
const TEXTS = ["", "ok", "a\u0000", "\ud800b", "\u0000\u0000", " c ", "\udc00\u0000d", "\u{1f600}"] as const;
const REMOVED = ["U+0000", "U+D800", "U+0007"] as const;
const ELEMENTS = ["script", "iframe", "style"] as const;

function anyValue(next: Random, depth: number): unknown {
  const kind = next();
  if (depth === 0 || kind < 0.4) return pick(next, TEXTS);
  if (kind < 0.5) return pick<unknown>(next, [1, null, true]);
  const members = Array.from({ length: below(next, 7) }, () => anyValue(next, depth - 1));
  return kind < 0.75 ? members : Object.fromEntries(members.map((member) => [pick(next, NAMES), member]));
}

const anyBody = (next: Random): Record<string, unknown> =>
  Object.fromEntries(Array.from({ length: 1 + below(next, 6) }, () => [pick(next, NAMES), anyValue(next, 5)]));

function pointersIn(value: unknown, path = ""): string[] {
  if (typeof value !== "object" || value === null) return [path];
  return [path, ...Object.entries(value).flatMap(([key, member]) => pointersIn(member, `${path}${pointerTo(key)}`))];
}

const placeAt = (pointer: string): string | Place =>
  keysOf(pointer).reduce<Place | undefined>(
    (within, key) => ({ within, key: /^\d$/.test(key) ? Number(key) : key }),
    undefined,
  ) ?? "";

function anyList(next: Random, body: Record<string, unknown>): AtPointer[] {
  const [first = "/elsewhere", ...rest] = pointersIn(body).slice(1);
  return Array.from({ length: below(next, 90) }, () => {
    const changes = CORRECTION_CHANGES.filter(() => next() < 0.3);
    return {
      path: next() < 0.05 ? "/elsewhere/0" : pick(next, [first, ...rest]),
      changes,
      value: next() < 0.1 ? "x".repeat(1025) : `stored ${below(next, 9)}`,
      ...(changes.includes("control-characters") ? { removed: [pick(next, REMOVED)] } : {}),
      ...(changes.includes("disallowed-markup") ? { markup: [{ element: pick(next, ELEMENTS), count: 1 }] } : {}),
      ...(next() < 0.1 ? { sent: { field: "filename", value: "sent beside" } } : {}),
    };
  });
}

interface Plain {
  listed: Map<string, Correction>;
  paths: Map<string, readonly CorrectionChange[]>;
  lines: TransferReportLine[];
}

function plainWalk(value: unknown, path: string, found: AtPointer[]): unknown {
  if (typeof value === "string") {
    const text = correctText(value);
    if (text.changes.length > 0) found.push({ path, ...text });
    return text.value;
  }
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item, i) => plainWalk(item, `${path}/${i}`, found));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plainWalk(item, `${path}${pointerTo(key)}`, found)]),
  );
}

function plainCorrection({ path, value, changes, removed, markup }: AtPointer): Correction {
  const isRepeated = value !== undefined && value.length <= 1024 && !changes.includes("disallowed-markup");
  return {
    path,
    ...(isRepeated ? { written: value } : {}),
    changes,
    ...(removed === undefined ? {} : { removed }),
    ...(markup === undefined ? {} : { markup: markupLoss(markup) }),
  };
}

const bothChanges = (one: readonly CorrectionChange[], other: readonly CorrectionChange[]): CorrectionChange[] =>
  CORRECTION_CHANGES.filter((change) => one.includes(change) || other.includes(change));

function plainMerge(first: Correction | undefined, last: Correction): Correction {
  if (first === undefined) return last;
  const changes = bothChanges(first.changes, last.changes);
  const removed = [...new Set([...(first.removed ?? []), ...(last.removed ?? [])])].slice(0, REMOVED_LIMIT);
  const markup =
    first.markup !== undefined && last.markup !== undefined
      ? mergedMarkupLoss(first.markup, last.markup)
      : (first.markup ?? last.markup);
  return {
    path: last.path,
    ...(last.written === undefined || changes.includes("disallowed-markup") ? {} : { written: last.written }),
    changes,
    ...(removed.length === 0 ? {} : { removed }),
    ...(markup === undefined ? {} : { markup }),
  };
}

const numberOf = (paths: Plain["paths"], change: CorrectionChange): number =>
  [...paths.values()].filter((changes) => changes.includes(change)).length;

function plainNote(body: Record<string, unknown>, before: Plain, list: readonly AtPointer[]): Plain {
  const rank = (path: string): number => [...Object.keys(body), keysOf(path)[0]].indexOf(keysOf(path)[0]);
  const firstOnes = <T>(all: Iterable<readonly [string, T]>): Array<readonly [string, T]> =>
    [...all].sort(([a], [b]) => rank(a) - rank(b)).slice(0, CORRECTIONS_LIMIT);
  const now = new Map<string, { correction: Correction; sent: CorrectedAt["sent"] }>();
  for (const one of list.filter(({ changes }) => changes.length > 0)) {
    const known = now.get(one.path);
    now.set(one.path, {
      correction: plainMerge(known?.correction, plainCorrection(one)),
      sent: known === undefined ? one.sent : known.sent,
    });
  }
  if (now.size === 0) return before;
  const paths = new Map(before.paths);
  for (const [path, { correction }] of now) paths.set(path, bothChanges(paths.get(path) ?? [], correction.changes));
  const listed = new Map(before.listed);
  const lines = [...before.lines];
  for (const [path, { correction, sent }] of firstOnes(now)) {
    const merged = plainMerge(listed.get(path), correction);
    const isFirst = !before.paths.has(path);
    if (listed.has(path) || isFirst) listed.set(path, merged);
    const value =
      sent === undefined
        ? keysOf(path).reduce<unknown>(
            (inside, key) =>
              typeof inside === "object" && inside !== null && Object.hasOwn(inside, key)
                ? Reflect.get(inside, key)
                : undefined,
            body,
          )
        : sent.value;
    const isRepeated = isFirst && typeof value === "string" && !merged.changes.includes("disallowed-markup");
    lines.push({
      reason: "corrected",
      document: "p1",
      field: sent?.field ?? keysOf(path)[0] ?? "",
      ...(isRepeated ? { value } : {}),
      ...merged,
    });
  }
  const each = CORRECTION_CHANGES.filter((change) => numberOf(paths, change) > 0);
  if (paths.size > CORRECTIONS_LIMIT)
    lines.push({
      reason: "corrected-more",
      document: "p1",
      value: `${paths.size} corrected values, each as sent in the file`,
      written: `each as stored in the entry; changes: ${each.map((change) => `${numberOf(paths, change)} ${change}`).join(", ")}`,
      ...{ total: paths.size, counts: Object.fromEntries(each.map((change) => [change, numberOf(paths, change)])) },
    });
  return { listed: new Map(firstOnes(listed)), paths, lines };
}

const NOTHING: Plain = { listed: new Map(), paths: new Map(), lines: [] };

function importing(payload: Record<string, unknown>): { ctx: Context; lines: TransferReportLine[] } {
  const lines: TransferReportLine[] = [];
  return {
    ctx: {
      ...createContext({ trigger: { kind: "http", name: "test" }, body: payload }),
      params: { id: "p1" },
      transferJob: { mode: "import", report: (line) => void lines.push(line) },
    },
    lines,
  };
}

function expectSame(ctx: Context, plain: Plain): void {
  const { _corrected } = withCorrections(ctx, {});
  expect(_corrected).toEqual(
    plain.paths.size === 0 ? undefined : { corrections: [...plain.listed.values()], total: plain.paths.size },
  );
  for (const change of CORRECTION_CHANGES)
    expect(ctx.corrections?.changes[change] ?? 0).toBe(numberOf(plain.paths, change));
}

describe("corrections kept by their places, against a list with a pointer for each", () => {
  it("finds the same texts of any value in the same order", () => {
    const next = random(7);
    for (let round = 0; round < 500; round++) {
      const body = anyBody(next);
      const found: AtPointer[] = [];
      const value = plainWalk(body, "/of", found);
      const texts = correctTexts(body, "/of");
      expect(texts.value).toEqual(value);
      expect(texts.corrected.map((one) => ({ ...one, path: boundedPointer(one.path) }))).toEqual(found);
    }
  });

  it("names, counts and reports the same over several steps that meet at the same places", () => {
    const next = random(11);
    let beyond = 0;
    let met = 0;
    for (let round = 0; round < 500; round++) {
      const body = anyBody(next);
      const { ctx, lines } = importing(body);
      const texts: AtPointer[] = [];
      plainWalk(body, "", texts);
      const steps = [...Array.from({ length: 1 + below(next, 3) }, () => anyList(next, body)), texts];
      let noted = ctx;
      let plain = NOTHING;
      for (const list of steps) {
        const last = plain;
        plain = plainNote(body, last, list);
        const before = noted.corrections;
        const kept = structuredClone(before?.corrections);
        noted =
          list === texts
            ? { ...correctSentTexts(noted), payload: ctx.payload }
            : noteCorrections(
                noted,
                list.map((one) => ({ ...one, path: next() < 0.5 ? one.path : placeAt(one.path) })),
              );
        expect(before?.corrections).toEqual(kept);
        if (last.paths.size + list.length > plain.paths.size && last.paths.size > 0) met += 1;
      }
      expectSame(noted, plain);
      expect(lines).toEqual(plain.lines);
      if (plain.paths.size > CORRECTIONS_LIMIT) beyond += 1;
      const [some = "/elsewhere"] = [...plain.paths.keys()];
      const refused = [pick(next, [some, ...plain.paths.keys()]), "/nothing"];
      const isLeft = ([path]: readonly [string, unknown]): boolean =>
        !refused.some((one) => path === one || path.startsWith(`${one}/`));
      const less = withoutCorrections(noted, refused);
      const plainLess = {
        listed: new Map([...plain.listed].filter(isLeft)),
        paths: new Map([...plain.paths].filter(isLeft)),
        lines: plain.lines,
      };
      expectSame(less, plainLess);
      const again = anyList(next, body);
      expectSame(noteCorrections(less, again), plainNote(body, plainLess, again));
      expect(lines).toEqual(plainNote(body, plainLess, again).lines);
      expectSame(noted, plain);
    }
    expect(beyond).toBeGreaterThan(50);
    expect(met).toBeGreaterThan(300);
  });
});

describe("the fields something is noted in", () => {
  it("are those that still hold a correction after one was taken back", () => {
    const { ctx } = importing({ a: ["x\u0000", { b: "y\u0000" }], c: "z\u0000", d: "w" });
    const noted = correctSentTexts(ctx);
    expect(correctedFields(noted)).toEqual(["a", "c"]);
    expect(correctedFields(withoutCorrections(noted, ["/a/0"]))).toEqual(["a", "c"]);
    expect(correctedFields(withoutCorrections(noted, ["/a/0", "/a/1", "/d"]))).toEqual(["c"]);
    expect(correctedFields(ctx)).toEqual([]);
  });
});

describe("the pointer an answer names", () => {
  const cut = (pointer: string): string =>
    pointer.length <= PATH_LIMIT
      ? pointer
      : `${pointer.slice(0, PATH_LIMIT / 2)}\u2026${pointer.slice(-PATH_LIMIT / 2)}`.replace(/\p{Cs}/gu, "\ufffd");

  it("is exact up to the limit and cut in the middle beyond it, which its length tells", () => {
    const exact = `/${"k".repeat(PATH_LIMIT - 1)}`;
    const long = pointerTo("meta", "k".repeat(PATH_LIMIT), 7);
    expect([boundedPointer(exact), boundedPointer(placeAt(exact))]).toEqual([exact, exact]);
    expect(boundedPointer(placeAt(long))).toBe(`/meta/${"k".repeat(506)}\u2026${"k".repeat(510)}/7`);
    expect(boundedPointer(long)).toHaveLength(PATH_LIMIT + 1);
  });

  it("is cut the same whether the place is given as a pointer or by its keys", () => {
    const next = random(3);
    const parts = ["k", "\u{1f600}", "/", "~", "ab", "\ud800"] as const;
    for (let round = 0; round < 1000; round++) {
      const keys = Array.from({ length: 1 + below(next, 5) }, () =>
        Array.from({ length: below(next, pick(next, [4, 300, 1600])) }, () => pick(next, parts)).join(""),
      );
      const pointer = pointerTo(...keys);
      expect(boundedPointer(placeAt(pointer))).toBe(cut(pointer));
      expect(boundedPointer(pointer)).toBe(cut(pointer));
    }
  });

  it("stands for a place in the answer and in the report, both within their limits, and tells places apart that are cut alike", () => {
    const name = (middle: string): string => `${"k".repeat(PATH_LIMIT)}${middle}${"k".repeat(PATH_LIMIT)}`;
    const body = { [name("a")]: "x\u0000", [name("b")]: ["y\u0000"], [name("c")]: "z" };
    const { ctx, lines } = importing(body);
    const twice = correctSentTexts({ ...correctSentTexts(ctx), payload: body });
    const { _corrected } = withCorrections(twice, {});
    expect(_corrected?.total).toBe(2);
    expect(_corrected?.corrections.map(({ path, written }) => [path.length, written])).toEqual([
      [PATH_LIMIT + 1, "x"],
      [PATH_LIMIT + 1, "y"],
    ]);
    expect(validateSchema(CORRECTED_OUTPUT, { _corrected })).toEqual([]);
    expect(lines.map(({ field, value }) => [field?.length, value])).toEqual([
      [PATH_LIMIT + 1, "x\u0000"],
      [PATH_LIMIT + 1, "y\u0000"],
      [PATH_LIMIT + 1, undefined],
      [PATH_LIMIT + 1, undefined],
    ]);
  });
});
