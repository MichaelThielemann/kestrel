import { describe, expect, it } from "vitest";
import { transliterate } from "./transliterate.ts";

describe("transliterate", () => {
  it("spells German umlauts and ß out, keeping case", () => {
    expect(transliterate("Geschäftsbericht")).toBe("Geschaeftsbericht");
    expect(transliterate("Über Größe Öl Äpfel")).toBe("Ueber Groesse Oel Aepfel");
    expect(transliterate("ẞ")).toBe("SS");
  });

  it("maps the letters that have no decomposition", () => {
    expect(transliterate("Æsir æ Øre ø Łódź ł Œuvre œ")).toBe("Aesir ae Ore o Lodz l Oeuvre oe");
  });

  it("drops other combining marks", () => {
    expect(transliterate("Café Señor Crème")).toBe("Cafe Senor Creme");
  });

  it("treats composed and decomposed input alike", () => {
    expect(transliterate("Geschäftsbericht".normalize("NFD"))).toBe("Geschaeftsbericht");
    expect(transliterate("Über".normalize("NFD"))).toBe("Ueber");
  });

  it("leaves ASCII and unknown scripts alone", () => {
    expect(transliterate("Photo 1.JPG")).toBe("Photo 1.JPG");
    expect(transliterate("日本")).toBe("日本");
    expect(transliterate("Привет Йод")).toBe("Привет Йод");
    expect(transliterate("한글")).toBe("한글");
  });
});
