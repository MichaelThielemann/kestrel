import { describe, expect, it } from "vitest";
import type { ContentModel, FieldDefinition } from "@michaelthielemann/kestrel-contracts/content";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { routedSite } from "./__fixtures__/routed.ts";
import { routeWith } from "./routes.ts";

const PAGE_FIELDS: Record<string, FieldDefinition> = {
  slug: { type: "slug", required: true, localized: true },
  title: { type: "text", required: true, localized: true },
  status: { type: "enum", options: ["draft", "published"], localized: true },
};

const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    pages: { kind: "multi", fields: { ...PAGE_FIELDS, parent: { type: "ref", to: "pages" } } },
    posts: { kind: "multi", fields: PAGE_FIELDS },
    events: { kind: "multi", fields: PAGE_FIELDS },
    settings: { kind: "single", fields: { title: { type: "text" }, mounts: { type: "json" } } },
  },
};

const ROUTES = {
  pages: routeWith({ home: "home", liveWhen: { status: "published" }, parentField: "parent" }),
  posts: routeWith({ liveWhen: { status: "published" }, mount: true }),
  events: routeWith({ liveWhen: { status: "published" }, mount: true }),
};

type Seed = (
  create: (slug: string, parent?: string) => Promise<string>,
  mount: (mounts: Record<string, string>) => Promise<void>,
) => Promise<void>;

async function seeded(seed: Seed = async () => {}, maxDepth = 3) {
  const db = createFakePersistence();
  const raw = await createContentDefault(MODEL, db);
  await seed(
    async (slug, parent) =>
      expectOk(
        await raw.create("pages", {
          slug,
          title: slug,
          status: "published",
          ...(parent === undefined ? {} : { parent }),
        }),
      ).id,
    async (mounts) => void expectOk(await raw.set("settings", { title: "Site", mounts })),
  );
  const routed = await routedSite({
    model: MODEL,
    routes: ROUTES,
    db,
    config: { maxDepth, mounts: { type: "settings", field: "mounts" } },
  });
  const { content } = routed;
  const create = async (slug: string, parent?: string) =>
    content.create("pages", { slug, title: slug, status: "published", ...(parent === undefined ? {} : { parent }) });
  const page = async (slug: string, parent?: string): Promise<string> => expectOk(await create(slug, parent)).id;
  const save = (id: string, patch: Record<string, unknown>) => content.update("pages", id, patch);
  const saved = async (id: string, patch: Record<string, unknown>): Promise<void> =>
    void expectOk(await save(id, patch));
  const refused = async (result: ReturnType<typeof save>) => expectErr(await result, "VALIDATION").details?.fields;
  const mount = (mounts: Record<string, string | null>, title = "Site") => content.set("settings", { title, mounts });
  return { ...routed, create, page, save, saved, refused, mount };
}

const tooDeep = (count: number) => [
  { field: "parent", message: expect.any(String) as unknown, reason: "tooDeep", maxDepth: 3, count },
];
const homeHasSubpages = (count: number) => [
  { field: "slug", message: expect.any(String) as unknown, reason: "homeHasSubpages", count },
];
const homeHoldsMount = (field: string, collection: string) => [
  {
    field,
    message: `${collection}: the home page cannot hold a mounted collection`,
    reason: "homeHoldsMount",
    collection,
  },
];

describe("site/default tree rules: a save that would break the tree is refused", () => {
  it("refuses the home slug for a page with subpages and counts the pages directly below", async () => {
    const s = await seeded();
    const start = await s.page("start");
    const first = await s.page("a", start);
    await s.page("b", start);
    await s.page("c", first);
    expect(await s.refused(s.save(start, { slug: "home" }))).toEqual(homeHasSubpages(2));
    expect(expectOk(await s.content.get("pages", start))?.slug).toBe("start");
    expect(s.paths.pathsOf("pages", start, "valid").de).toBe("/start");
  });

  it("refuses the home slug for a page that holds a mounted collection and names the collection", async () => {
    const s = await seeded();
    const blog = await s.page("blog");
    expectOk(await s.mount({ posts: blog }));
    expect(await s.refused(s.save(blog, { slug: "home" }))).toEqual(homeHoldsMount("slug", "posts"));
    expect(expectOk(await s.content.get("pages", blog))?.slug).toBe("blog");
  });

  it("refuses a move that leaves only subpages too deep and counts them", async () => {
    const s = await seeded();
    const target = await s.page("target");
    const root = await s.page("root");
    const child = await s.page("child", root);
    await s.page("grandchild", child);
    await s.page("other", child);
    expect(await s.refused(s.save(root, { parent: target }))).toEqual(tooDeep(2));
    expect(expectOk(await s.content.get("pages", root))?.parent).toBeNull();
    const deeper = await s.page("deeper", target);
    expect(await s.refused(s.save(child, { parent: deeper }))).toEqual(tooDeep(2));
  });

  it("counts no page when only the saved one would be too deep", async () => {
    const s = await seeded();
    const a = await s.page("a");
    const b = await s.page("b", a);
    const c = await s.page("c", b);
    expect(await s.refused(s.create("d", c))).toEqual(tooDeep(0));
    const loose = await s.page("loose");
    expect(await s.refused(s.save(loose, { parent: c }))).toEqual(tooDeep(0));
  });
});

describe("site/default tree rules: a home page that already has subpages", () => {
  async function broken() {
    let home = "";
    let first = "";
    let second = "";
    const s = await seeded(async (create) => {
      home = await create("home");
      first = await create("first", home);
      second = await create("second", home);
    });
    return { ...s, home, first, second };
  }

  it("saves the home page and its subpages while the tree stays as it is", async () => {
    const s = await broken();
    await s.saved(s.home, { title: "Home 2" });
    await s.saved(s.first, { title: "First 2" });
    await s.saved(s.first, { slug: "renamed" });
    await s.saved(s.first, { status: "draft" });
    expectOk(
      await s.content.update("pages", s.first, { slug: "first-en", title: "First", status: "draft" }, { locale: "en" }),
    );
    expectOk(await s.content.removeTranslation("pages", s.first, "en"));
  });

  it("is repaired by moving the subpages away one by one", async () => {
    const s = await broken();
    await s.saved(s.first, { parent: null });
    await s.saved(s.second, { parent: s.first });
    expect(await s.refused(s.create("third", s.home))).toEqual([
      expect.objectContaining({ field: "parent", reason: "homeHasNoChildren" }),
    ]);
    expect(await s.refused(s.save(s.first, { parent: s.home }))).toEqual([
      expect.objectContaining({ reason: "homeHasNoChildren" }),
    ]);
  });

  it("is repaired by renaming the home page first, after which it cannot take the home slug back", async () => {
    const s = await broken();
    await s.saved(s.home, { slug: "start" });
    await s.saved(s.first, { title: "First 2" });
    expect(await s.refused(s.save(s.home, { slug: "home" }))).toEqual(homeHasSubpages(2));
  });
});

describe("site/default tree rules: a home page that already holds a mounted collection", () => {
  async function broken() {
    let home = "";
    const s = await seeded(async (create, mount) => {
      home = await create("home");
      await mount({ posts: home });
    });
    return { ...s, home };
  }

  it("saves the home page and the settings while the assignment stays", async () => {
    const s = await broken();
    await s.saved(s.home, { title: "Home 2" });
    expectOk(await s.mount({ posts: s.home }, "Another title"));
    const blog = await s.page("blog");
    expectOk(await s.mount({ posts: s.home, events: blog }));
  });

  it("refuses a further collection for the home page", async () => {
    const s = await broken();
    expectOk(await s.mount({ posts: s.home }));
    const fields = await s.refused(s.mount({ events: s.home }));
    expect(fields).toEqual(homeHoldsMount("mounts", "events"));
  });

  it("lets the collection move away and does not let it come back", async () => {
    const s = await broken();
    const blog = await s.page("blog");
    expectOk(await s.mount({ posts: blog }));
    expect(await s.refused(s.mount({ posts: s.home }))).toEqual(homeHoldsMount("mounts", "posts"));
  });

  it("is repaired by renaming the home page", async () => {
    const s = await broken();
    await s.saved(s.home, { slug: "start" });
    expectOk(await s.mount({ posts: s.home }, "Still mounted"));
  });
});

describe("site/default tree rules: a tree deeper than a lowered maxDepth", () => {
  async function broken() {
    const ids: string[] = [];
    let shallow = "";
    let sibling = "";
    const s = await seeded(async (create) => {
      for (const slug of ["l1", "l2", "l3", "l4", "l5"]) ids.push(await create(slug, ids.at(-1)));
      sibling = await create("sibling", ids[2]);
      shallow = await create("shallow");
    });
    const [l1, l2, l3, l4, l5] = ids;
    return { ...s, l1: l1!, l2: l2!, l3: l3!, l4: l4!, l5: l5!, shallow, sibling };
  }

  it("saves every level while nothing moves deeper, and removes a translation there", async () => {
    const s = await broken();
    for (const id of [s.l1, s.l2, s.l3, s.l4, s.l5]) await s.saved(id, { title: "Changed" });
    await s.saved(s.l4, { slug: "l4-renamed" });
    await s.saved(s.l5, { status: "draft" });
    expectOk(await s.content.update("pages", s.l5, { slug: "l5-en", title: "L5", status: "draft" }, { locale: "en" }));
    expect(expectOk(await s.paths.translationBlockers("pages", s.l5, "en")).parent).toBeNull();
    expectOk(await s.content.removeTranslation("pages", s.l5, "en"));
  });

  it("accepts a move to the same depth and a move up that still leaves pages too deep", async () => {
    const s = await broken();
    await s.saved(s.l5, { parent: s.sibling });
    await s.saved(s.l5, { parent: s.l4 });
    await s.saved(s.l5, { parent: s.l3 });
    await s.saved(s.l3, { parent: s.shallow });
    await s.saved(s.l3, { parent: null });
    await s.saved(s.l4, { parent: s.l1 });
  });

  it("refuses a move further down and counts the subpages that would be too deep", async () => {
    const s = await broken();
    const elsewhere = await s.page("elsewhere", s.shallow);
    const lower = await s.page("lower", elsewhere);
    expect(await s.refused(s.save(s.l2, { parent: lower }))).toEqual(tooDeep(4));
  });

  it("refuses a new page below a page that is at the limit already", async () => {
    const s = await broken();
    expect(await s.refused(s.create("new", s.l3))).toEqual(tooDeep(0));
  });
});

describe("site/default tree rules: a home page that already has a parent", () => {
  async function broken() {
    let above = "";
    let other = "";
    let home = "";
    const s = await seeded(async (create) => {
      above = await create("above");
      other = await create("other");
      home = await create("home", above);
    });
    return { ...s, above, other, home };
  }

  it("saves the page, moves it below another parent and lets it leave the state either way", async () => {
    const s = await broken();
    await s.saved(s.home, { title: "Home 2" });
    await s.saved(s.home, { parent: s.other });
    await s.saved(s.home, { slug: "start" });
    expect(await s.refused(s.save(s.home, { slug: "home" }))).toEqual([
      expect.objectContaining({ field: "parent", reason: "homeHasNoParent" }),
    ]);
  });

  it("can be moved to the top level", async () => {
    const s = await broken();
    await s.saved(s.home, { parent: null });
    expect(s.paths.pathsOf("pages", s.home, "valid").de).toBe("/");
  });
});
