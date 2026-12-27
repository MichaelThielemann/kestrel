import { describe, expect, it } from "vitest";
import { createContext } from "@michaelthielemann/kestrel/context";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { dropUndeclaredStep } from "./undeclared.step.ts";

const model: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: { kind: "multi", fields: { title: "text", body: "json" } },
    settings: { kind: "single", fields: { footer: "json" } },
  },
};
const completeness = createFakeCompleteness(
  { "pages.body": { entries: { known: ["text"] } }, "settings.footer": { known: ["text"] } },
  { maxNodes: 5 },
);
const LARGE = [1, 2, 3, 4, 5];

function step(arg: string, withProvider = true) {
  const errors: [string, Record<string, unknown> | undefined][] = [];
  const run = dropUndeclaredStep({
    model: () => model,
    logger: { ...silentLogger, error: (message, data) => void errors.push([message, data]) },
    ...(withProvider ? { completeness } : {}),
  })(arg);
  return {
    errors,
    run: async (result: unknown, payload: Record<string, unknown> = {}) =>
      run({ ...createContext({ trigger: { kind: "http", name: "GET /pages" }, payload }), result }),
  };
}

describe("content.dropUndeclared", () => {
  it("cuts one document and every item of a list, and leaves the rest of the result alone", async () => {
    const { run } = step("pages");
    const page = { id: "a", title: "A", body: [{ text: "x", old: 1 }] };
    expect(expectOk(await run(page)).result).toEqual({ id: "a", title: "A", body: [{ text: "x" }] });
    expect(expectOk(await run({ items: [page, { id: "b" }], total: 7 })).result).toEqual({
      items: [{ id: "a", title: "A", body: [{ text: "x" }] }, { id: "b" }],
      total: 7,
    });
    expect(page.body).toEqual([{ text: "x", old: 1 }]);
  });

  it("passes a result on that is no document", async () => {
    const { run } = step("pages");
    for (const result of [undefined, null, "text", 3]) expect(expectOk(await run(result)).result).toBe(result);
  });

  it("answers 404 for a document with a value it cannot read, with cause and fix, and logs it with its language", async () => {
    const { run, errors } = step("pages");
    const sentence = 'pages/a is not given out because of its field "body": holds more than 5 values; shorten it';
    const details = { reason: "value-too-large", type: "pages", id: "a", field: "body" };
    const failed = expectErr(await run({ id: "a", updatedAt: 1, body: LARGE }, { locale: "en" }), "NOT_FOUND");
    expect(failed).toMatchObject({ message: `content/default: ${sentence}`, details: { ...details, locale: "en" } });
    await run({ id: "a", updatedAt: 1, body: LARGE });
    await run({ id: "a", updatedAt: 1, body: LARGE });
    expect(errors).toEqual([
      [`content/default: ${sentence}`, { ...details, locale: "en" }],
      [`content/default: ${sentence}`, { ...details, locale: "de" }],
    ]);
  });

  it("leaves such a document out of a list and keeps the total, so that the pages of the list stay where they are", async () => {
    const { run, errors } = step("pages");
    expect(
      expectOk(
        await run({
          items: [
            { id: "a", body: LARGE },
            { id: "b", body: [] },
          ],
          total: 2,
        }),
      ).result,
    ).toEqual({ items: [{ id: "b", body: [] }], total: 2 });
    expect(errors).toHaveLength(1);
  });

  it("names a single type without an id", async () => {
    expect(expectErr(await step("settings").run({ footer: LARGE }), "NOT_FOUND").message).toContain(
      'settings is not given out because of its field "footer"',
    );
  });

  it("takes everything as declared without a provider", async () => {
    const page = { id: "a", body: [{ old: 1 }] };
    expect(expectOk(await step("pages", false).run(page)).result).toBe(page);
  });

  it("refuses a start with a type the content model does not have, or with an argument behind the type", () => {
    expect(() => step("posts")).toThrow('content.dropUndeclared:posts: the content model has no type "posts"');
    expect(() => step("pages?field=body")).toThrow("the content model has no type");
  });
});
