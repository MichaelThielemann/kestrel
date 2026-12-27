import { describe, expect, it } from "vitest";
import { readJson } from "./json.ts";

describe("readJson", () => {
  it.each([
    '{"a":{"__proto__":1}}',
    '[{"constructor" \n : 1}]',
    '{"\\u0070rototype":1}',
    '{"a":"x","\\u005F\\u005fproto__":1}',
    '{"construct\\u006Fr":1}',
  ])("refuses a forbidden key however it is written: %s", (text) => {
    expect(readJson(text)).toMatchObject({ ok: false });
  });

  it("takes the same words where they are no key", () => {
    expect(readJson('{"a":"constructor","b":["prototype","__proto__"],"c":"\\u0041:"}')).toEqual({
      ok: true,
      value: { a: "constructor", b: ["prototype", "__proto__"], c: "A:" },
    });
  });
});
