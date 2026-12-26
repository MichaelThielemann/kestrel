import { describe, expect, it } from "vitest";
import { mediaEntrySchema, parseManifest } from "./format.ts";

const ENTRY = { id: "0e0e0e0e-0000-4000-8000-00000000000e", file: "files/0", filename: "garden.png", folder: "photos", contentType: "image/png", checksum: "a".repeat(64), provenance: null };
const ORIGIN = { kind: "ai", tool: "Caption helper", model: "vision-small-2" };

function entryWith(locales: Record<string, unknown>): unknown {
  return { ...ENTRY, locales };
}

describe("transfer/default media entries", () => {
  it("accept texts with and without an origin per text field", () => {
    expect(mediaEntrySchema.safeParse(entryWith({ de: { alt: "Garten" } })).success).toBe(true);
    expect(mediaEntrySchema.safeParse(entryWith({ de: { alt: "Garten", title: "Beet", textOrigin: { alt: ORIGIN, title: { ...ORIGIN, kind: "mixed" } } } })).success).toBe(true);
  });

  it("accept a tool and a model as they were typed, over several lines and with control characters", () => {
    expect(mediaEntrySchema.safeParse(entryWith({ de: { alt: "Garten", textOrigin: { alt: { ...ORIGIN, tool: "two\nlines", model: "\tM \u0007" } } } })).success).toBe(true);
  });

  it("refuse an origin of the wrong shape or without its text", () => {
    const refused: unknown[] = [
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, kind: "human" } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, model: "" } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, tool: "  " } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, tool: "x".repeat(201) } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, at: 1 } } },
      { alt: "Garten", textOrigin: { alt: null } },
      { alt: "Garten", textOrigin: { caption: ORIGIN } },
      { textOrigin: { alt: ORIGIN } },
      { alt: null, textOrigin: { alt: ORIGIN } },
      { alt: "", textOrigin: { alt: ORIGIN } },
      { alt: "Garten", textOrigin: { title: ORIGIN } },
    ];
    for (const texts of refused) expect(mediaEntrySchema.safeParse(entryWith({ de: texts })).success, JSON.stringify(texts)).toBe(false);
  });
});

describe("transfer/default manifest", () => {
  const manifest = (pages: Record<string, unknown>): unknown => ({
    format: "kestrel-transfer",
    formatVersion: 1,
    kestrelVersion: "6.1.0",
    createdAt: "2026-01-01T00:00:00.000Z",
    areas: { content: { pages: { kind: "multi", locales: ["de"], fields: { title: "text", body: "json", aside: "json" }, count: 1, ...pages } } },
  });

  it("accepts a collection marked as lacking the hidden blocks of its json fields", () => {
    const read = parseManifest(manifest({ hiddenBlocksOmitted: ["body", "aside"] }));
    expect(read).toMatchObject({ ok: true, manifest: { areas: { content: { pages: { hiddenBlocksOmitted: ["body", "aside"] } } } } });
    expect(parseManifest(manifest({}))).toMatchObject({ ok: true });
  });

  it("refuses a marker that is empty, names a field twice, or names a field that is unknown or not json", () => {
    const refused: Array<[unknown, RegExp]> = [
      [[], /hiddenBlocksOmitted/],
      [["body", "body"], /names "body" twice/],
      [["footer"], /hiddenBlocksOmitted\.0: must name a json field of the collection, and "footer" is not one of its fields/],
      [["title"], /"title" is a text field/],
      ["body", /hiddenBlocksOmitted/],
    ];
    for (const [marker, message] of refused) {
      const read = parseManifest(manifest({ hiddenBlocksOmitted: marker }));
      expect(read, JSON.stringify(marker)).toMatchObject({ ok: false, reason: "format" });
      if (!read.ok) expect(read.message).toMatch(message);
    }
  });
});
