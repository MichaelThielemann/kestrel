import { describe, expect, it } from "vitest";
import { createFakeCompleteness } from "@michaelthielemann/kestrel-contracts/testing/fakeCompleteness";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { GAP_LIMIT } from "./completeness.ts";
import { declaredCut, undeclaredRestored, unreadReport, unreadSentence, type UnreadField } from "./declared.ts";

const completeness = createFakeCompleteness(
  {
    "pages.body": { entries: { known: ["type", "text"] } },
    "pages.seo": { known: ["title"] },
    "news.body": { known: [] },
  },
  { maxNodes: 5 },
);
const cut = declaredCut(completeness, "pages");

describe("declaredCut", () => {
  it("cuts every field the provider knows of the type, and leaves the document as it was", () => {
    const page = {
      id: "a",
      title: "A",
      body: [{ type: "text", text: "x", old: 1 }],
      seo: { title: "S", old: 2 },
      other: { old: 3 },
    };
    const before = structuredClone(page);
    expect(cut(page)).toEqual({
      document: { id: "a", title: "A", body: [{ type: "text", text: "x" }], seo: { title: "S" }, other: { old: 3 } },
      unread: [],
    });
    expect(page).toEqual(before);
  });

  it("answers the same document when it has nothing to leave out, and adds no field to it", () => {
    const page = { id: "a", body: [{ type: "text", text: "x" }], seo: null };
    expect(cut(page).document).toBe(page);
    expect(cut({ id: "a" }).document).toEqual({ id: "a" });
  });

  it("puts null in the place of each field that is too large, names them all and cuts the others", () => {
    const large = Array.from({ length: 6 }, () => ({ type: "text" }));
    const unread = { cause: "holds more than 5 values", fix: "shorten it" };
    expect(cut({ body: large, seo: { title: "S", old: 2 } })).toEqual({
      document: { body: null, seo: { title: "S" } },
      unread: [{ field: "body", ...unread }],
    });
    expect(cut({ body: large, seo: large }).unread.map(({ field }) => field)).toEqual(["body", "seo"]);
  });

  it("takes everything as declared without a provider", () => {
    const page = { body: [{ old: 1 }] };
    expect(declaredCut(undefined, "pages")(page).document).toBe(page);
  });
});

describe("unreadReport", () => {
  const unread: UnreadField = { field: "body", cause: "it holds too much", fix: "shorten it" };

  function report() {
    const logged: [string, unknown][] = [];
    const log = unreadReport(
      { ...silentLogger, error: (message, data) => void logged.push([message, data]) },
      "content/default",
    );
    return { logged, log };
  }

  it("logs the entry, the field, the cause and the fix once for a state of an entry", () => {
    const { logged, log } = report();
    for (const updatedAt of [1, 1, 2]) log({ type: "pages", id: "a", locale: "de" }, unread, updatedAt);
    log({ type: "pages", id: "a", locale: "en" }, unread, 2);
    log({ type: "settings" }, unread, 2);
    expect(logged.map(([message]) => message)).toEqual([
      ...Array.from(
        { length: 3 },
        () => 'content/default: pages/a is not given out because of its field "body": it holds too much; shorten it',
      ),
      'content/default: settings is not given out because of its field "body": it holds too much; shorten it',
    ]);
    expect(logged[0]?.[1]).toEqual({ reason: "value-too-large", type: "pages", id: "a", locale: "de", field: "body" });
  });

  it("forgets what it logged after a thousand entries, so that it does not grow with the site", () => {
    const { logged, log } = report();
    for (let id = 0; id <= 1000; id += 1) log({ type: "pages", id: String(id) }, unread, 1);
    log({ type: "pages", id: "1000" }, unread, 1);
    log({ type: "pages", id: "0" }, unread, 1);
    expect(logged).toHaveLength(1002);
  });

  it("says the same in one sentence", () => {
    expect(unreadSentence({ type: "pages", id: "a" }, unread)).toBe(
      'pages/a is not given out because of its field "body": it holds too much; shorten it',
    );
  });
});

describe("undeclaredRestored", () => {
  const gone = (path: string) => ({ path, kind: "type" as const, name: "gone" });

  it("names the parts by their place in the entry, a field with a slash in its name included", () => {
    expect(
      undeclaredRestored({ body: [gone("/0")], "a/b": [{ path: "", kind: "member", name: "x" }] }, undefined, "de"),
    ).toEqual({
      locale: "de",
      places: [gone("/body/0"), { path: "/a~1b", kind: "member", name: "x" }],
      total: 2,
    });
  });

  it("names as many as a refusal does and counts them all", () => {
    const answer = undeclaredRestored(
      { body: Array.from({ length: GAP_LIMIT + 3 }, (_, n) => gone(`/${n}`)) },
      undefined,
      undefined,
    );
    expect(answer?.places).toHaveLength(GAP_LIMIT);
    expect(answer).toMatchObject({ total: GAP_LIMIT + 3 });
    expect(answer).not.toHaveProperty("locale");
  });

  it("neither names nor counts a part in a field the caller does not see", () => {
    const kept = { except: ["title", "note"] };
    expect(undeclaredRestored({ body: [gone("/0")], note: [gone("/0")] }, kept, "de")).toEqual({
      locale: "de",
      places: [gone("/note/0")],
      total: 1,
    });
    expect(undeclaredRestored({ body: [gone("/0")] }, kept, "de")).toBeUndefined();
    expect(undeclaredRestored({ body: [] }, undefined, "de")).toBeUndefined();
    expect(undeclaredRestored(undefined, undefined, "de")).toBeUndefined();
  });
});
