import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { untitledRefusal } from "./untitledRefusal.ts";

const TEXT = { type: "text", localized: true } as const;
const fields = { slug: { type: "slug" }, title: TEXT, summary: TEXT } satisfies ContentModel["types"][string]["fields"];
const GERMAN = { title: null, summary: null, slug: "team", id: "1", createdAt: 1, updatedAt: 1 };

const refusalOf = (stored: boolean, unstated = false) =>
  untitledRefusal(
    { type: "pages", fields },
    ["en"],
    async () => ({ ...GERMAN, _translations: { de: true, en: stored } }),
    "de",
    () => false,
    "slug",
    undefined,
    unstated,
  );

describe("the refusal of a translation without its texts", () => {
  it("names every empty text of a language that was never stored, and says nothing of the state of the document where that is unknown to the caller", async () => {
    expect(await refusalOf(false)).toMatchObject({
      message: 'publishing in "en" needs every translated field of that locale filled; empty: title, summary (en)',
      details: { reason: "translationFieldsEmpty" },
      hint: "fill those fields",
    });
    const { message, hint } = (await refusalOf(false, true))!;
    expect(message).toBe(
      'a translation in "en" needs every translated field of that locale filled; empty: title, summary (en)',
    );
    expect(`${message} ${hint}`).not.toMatch(/publish|live|status/i);
  });

  it("is none for a language that was stored, when no text of it is required", async () => {
    expect(await refusalOf(true)).toBeNull();
  });
});
