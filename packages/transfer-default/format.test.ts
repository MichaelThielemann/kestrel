import { describe, expect, it } from "vitest";
import { mediaEntrySchema } from "./format.ts";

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

  it("refuse an origin of the wrong shape or without its text", () => {
    const refused: unknown[] = [
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, kind: "human" } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, model: "" } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, tool: "  " } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, tool: "x".repeat(201) } } },
      { alt: "Garten", textOrigin: { alt: { ...ORIGIN, model: "two\nlines" } } },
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
