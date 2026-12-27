import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { isErr } from "@michaelthielemann/kestrel/result";
import { routedSite } from "./__fixtures__/routed.ts";
import type { IndexOptions } from "./paths.ts";
import { routeWith } from "./routes.ts";

const fields: Record<string, FieldDefinition> = {
  slug: { type: "slug", required: true, localized: true },
  title: { type: "text", required: true, localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};
const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: { kind: "multi", fields: { ...fields, parent: { type: "ref", to: "pages" } } },
    posts: { kind: "multi", fields },
    settings: { kind: "single", fields: { title: { type: "text" }, mounts: { type: "json" } } },
  },
};
const ROUTES = {
  pages: routeWith({ home: "home", liveWhen: { status: "published" }, parentField: "parent" }),
  posts: routeWith({ liveWhen: { status: "published" }, mount: true }),
};

async function site(config: { maxCascade?: number } = {}) {
  const s = await routedSite({
    model: MODEL,
    routes: ROUTES,
    config: { mounts: { type: "settings", field: "mounts" }, ...config },
  });
  const save = async (type: string, id: string, options?: IndexOptions) => {
    const runId = randomUUID();
    const indexed = await s.paths.index(type, id, runId, undefined, undefined, options);
    await s.paths.announce(runId);
    return indexed;
  };
  const create = async (type: string, slug: string, more: Record<string, unknown> = {}): Promise<string> => {
    const { id } = expectOk(await s.content.create(type, { slug, title: slug, status: "published", ...more }));
    expectOk(
      await s.content.update(type, id, { slug: `${slug}-en`, title: slug, status: "published" }, { locale: "en" }),
    );
    return id;
  };
  const remove = async (type: string, id: string, breakAddresses?: number) => {
    const runId = randomUUID();
    let answer: Awaited<ReturnType<typeof save>> | undefined;
    await s.db.scope({ pipeline: "test", group: 1 }, async () => {
      expectOk(await s.raw.remove(type, id));
      answer = await s.paths.index(
        type,
        id,
        runId,
        undefined,
        undefined,
        breakAddresses === undefined ? {} : { breakAddresses },
      );
      return isErr(answer) ? "rollback" : "commit";
    });
    await s.paths.announce(runId);
    return answer!;
  };
  const mount = (page: string | null) => s.content.set("settings", { title: "Site", mounts: { posts: page } });
  const reachable = (type: string, id: string) => s.paths.pathsOf(type, id, "reachable");
  const stored = async () =>
    JSON.stringify([
      expectOk(await s.db.findMany("site_paths", {}, { sort: { id: "asc" } })).items,
      expectOk(await s.db.findMany("site_docs", {}, { sort: { id: "asc" } })).items,
    ]);
  const rebuild = async () => expectOk(await s.paths.applyRebuild(expectOk(await s.paths.planRebuild()), null));
  return { ...s, save, create, remove, mount, reachable, stored, rebuild };
}

const NONE = { de: null, en: null };

describe("the delete of a page others get their address from", () => {
  it("is refused without breakAddresses, and with fewer documents than lose their address", async () => {
    const s = await site();
    const top = await s.create("pages", "top");
    const child = await s.create("pages", "child", { parent: top });
    await s.create("pages", "grandchild", { parent: child });
    for (const agreed of [undefined, 1]) {
      const refused = expectErr(await s.remove("pages", top, agreed), "CONFLICT");
      expect(refused.details).toEqual({
        reason: "addressesLost",
        consent: "breakAddresses",
        total: 2,
        children: [{ type: "pages", id: child }],
        mounted: [],
      });
    }
    expect(s.reachable("pages", child)).toEqual({ de: "/top/child", en: "/en/top-en/child-en" });
  });

  it("withdraws every address below at once, raises the moves, and leaves what a rebuild gives", async () => {
    const s = await site();
    const top = await s.create("pages", "top");
    const child = await s.create("pages", "child", { parent: top });
    const grandchild = await s.create("pages", "grandchild", { parent: child });
    s.emitted.length = 0;
    expectOk(await s.remove("pages", top, 2));
    expect([s.reachable("pages", child), s.reachable("pages", grandchild)]).toEqual([NONE, NONE]);
    expect(
      s.emitted
        .flat()
        .filter(({ to }) => to === null)
        .map(({ from }) => from)
        .sort(),
    ).toEqual([
      "/en/top-en",
      "/en/top-en/child-en",
      "/en/top-en/child-en/grandchild-en",
      "/top",
      "/top/child",
      "/top/child/grandchild",
    ]);
    const after = await s.stored();
    await s.rebuild();
    expect(await s.stored()).toBe(after);
    expect(expectOk(await s.raw.get("pages", child))?.parent).toBe(top);
  });

  it("takes the entries of a collection mounted on it along, and asks also while the collection is empty", async () => {
    const s = await site();
    const blog = await s.create("pages", "blog");
    expectOk(await s.mount(blog));
    expect(expectErr(await s.remove("pages", blog), "CONFLICT").details).toMatchObject({
      total: 0,
      mounted: ["posts"],
    });
    const post = await s.create("posts", "post");
    expect(expectErr(await s.remove("pages", blog, 0), "CONFLICT").details).toMatchObject({
      total: 1,
      mounted: ["posts"],
    });
    expectOk(await s.remove("pages", blog, 1));
    expect(s.reachable("posts", post)).toEqual(NONE);
    const after = await s.stored();
    await s.rebuild();
    expect(await s.stored()).toBe(after);
  });

  it("stays within maxCascade", async () => {
    const s = await site({ maxCascade: 3 });
    const top = await s.create("pages", "top");
    await s.create("pages", "child", { parent: top });
    expect(expectErr(await s.remove("pages", top, 1), "VALIDATION").details).toMatchObject({
      fields: [{ reason: "cascadeTooLarge", cost: 4 }],
    });
  });

  it("says ahead how many documents lose their address", async () => {
    const s = await site();
    const blog = await s.create("pages", "blog");
    expectOk(await s.mount(blog));
    const [first] = [await s.create("posts", "one"), await s.create("posts", "two")];
    const answers = expectOk(await s.paths.blockersOf("pages", [blog, first]));
    expect(answers.get(blog)).toEqual({ children: [], mounted: ["posts"], losing: 2 });
    expect(answers.get(first)).toEqual({ children: [], mounted: [], losing: 0 });
  });
});

describe("a document whose page above is gone", () => {
  async function orphaned() {
    const s = await site();
    const top = await s.create("pages", "top");
    const child = await s.create("pages", "child", { parent: top });
    const grandchild = await s.create("pages", "grandchild", { parent: child });
    const other = await s.create("pages", "other");
    expectOk(await s.remove("pages", top, 2));
    return { ...s, top, child, grandchild, other };
  }

  it("can be saved, published and translated, and gets its address back from another parent", async () => {
    const s = await orphaned();
    expectOk(await s.content.update("pages", s.child, { title: "new title" }));
    expectOk(await s.content.update("pages", s.child, { status: "draft" }));
    expectOk(await s.content.update("pages", s.child, { status: "published", slug: "kind" }));
    expectOk(await s.content.update("pages", s.grandchild, { title: "too" }, { locale: "en" }));
    expect(s.reachable("pages", s.child)).toEqual(NONE);
    expectOk(await s.content.update("pages", s.child, { parent: s.other }));
    expect(s.reachable("pages", s.child).de).toBe("/other/kind");
    expect(s.reachable("pages", s.grandchild).de).toBe("/other/kind/grandchild");
  });

  it("is no parent another page may newly choose, and neither is the missing one", async () => {
    const s = await orphaned();
    for (const parent of [s.top, s.child]) {
      const refused = expectErr(await s.content.update("pages", s.other, { parent }), "VALIDATION");
      expect(refused.details).toMatchObject({ fields: [{ field: "parent", reason: "parentMissing" }] });
    }
    expect(s.reachable("pages", s.other).de).toBe("/other");
  });

  it("names the missing document above, also from further below, in the tree, beside its paths and in the preview", async () => {
    const s = await orphaned();
    const above = { type: "pages", id: s.top };
    expect(expectOk(await s.paths.tree("pages")).map(({ id, missingAbove }) => [id, missingAbove])).toEqual(
      expect.arrayContaining([
        [s.child, above],
        [s.grandchild, above],
        [s.other, null],
      ]),
    );
    expect(s.paths.missingAbove("pages", s.grandchild)).toEqual(above);
    expect(s.paths.missingAbove("pages", s.other)).toBeNull();
    expect(expectOk(await s.paths.preview("pages", { id: s.grandchild, slug: "grandchild" })).reasonDetail).toEqual({
      code: "parentMissing",
    });
  });

  it("holds for the entries of a collection whose page is gone, whose settings can be saved, and only a new page that is missing is refused", async () => {
    const s = await site();
    const blog = await s.create("pages", "blog");
    expectOk(await s.mount(blog));
    const post = await s.create("posts", "post");
    expectOk(await s.remove("pages", blog, 1));
    expectOk(await s.content.update("posts", post, { title: "still editable" }));
    const added = await s.create("posts", "added");
    expect(s.paths.missingAbove("posts", added)).toEqual({ type: "pages", id: blog });
    expectOk(await s.mount(blog));
    expect(expectErr(await s.mount(randomUUID()), "VALIDATION").details).toMatchObject({
      fields: [{ reason: "mountTargetMissing" }],
    });
    expectOk(await s.mount(null));
    expect(s.reachable("posts", post).de).toBe("/post");
  });
});

describe("the return of a page others get their address from", () => {
  async function gone() {
    const s = await site();
    const top = await s.create("pages", "top");
    const child = await s.create("pages", "child", { parent: top });
    const back = async (id: string, document: Record<string, unknown>) => {
      const row = expectOk(await s.raw.create("pages", { status: "published", ...document }));
      const stored = expectOk(await s.db.findOne("pages", { id: row.id }))!;
      expectOk(await s.db.deleteOne("pages", row.id));
      expectOk(await s.db.createOne("pages", { ...stored, id }));
      return s.save("pages", id, { mayHang: true });
    };
    expectOk(await s.remove("pages", top, 1));
    return { ...s, top, child, back };
  }

  it("gives every address below back", async () => {
    const s = await gone();
    expectOk(await s.back(s.top, { slug: "top", title: "top" }));
    expect(s.reachable("pages", s.child).de).toBe("/top/child");
  });

  it("names the address when another document has taken it, and gives none back then", async () => {
    const s = await gone();
    const taker = await s.create("pages", "top");
    const refused = expectErr(await s.back(s.top, { slug: "top", title: "top" }), "CONFLICT");
    expect(refused.details).toMatchObject({ conflicts: [{ path: "/top", locale: "de", type: "pages", id: taker }] });
    expect(s.reachable("pages", s.child)).toEqual(NONE);
  });

  it("lets a subpage return whose parent is gone, without an address", async () => {
    const s = await gone();
    expectOk(await s.remove("pages", s.child));
    expectOk(await s.back(s.child, { slug: "child", title: "child", parent: s.top }));
    expect(s.reachable("pages", s.child)).toEqual(NONE);
    expect(s.paths.missingAbove("pages", s.child)).toEqual({ type: "pages", id: s.top });
  });
});
