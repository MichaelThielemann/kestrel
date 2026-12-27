import { afterEach, describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { STATE } from "./constants.ts";
import { createDeliveryStatic, STATUS, type Delivery, type StatusRow } from "./impl.ts";
import { configSchema } from "./module.ts";

const COUNT = 230;
const fields: ContentModel["types"][string]["fields"] = {
  slug: { type: "slug", required: true },
  title: "text",
  status: { type: "enum", options: ["draft", "published"] },
};
const model: ContentModel = { types: { pages: { kind: "multi", fields }, posts: { kind: "multi", fields } } };
const renderer: Renderer = {
  formats: () => ["html"],
  render: async () => ok({ kind: "rendered", data: "<main></main>", contentType: "text/html", extension: "html" }),
};

const instances: Delivery[] = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close();
});

const configOf = (types: string[]) =>
  configSchema.parse({
    types: Object.fromEntries(types.map((type) => [type, {}])),
    prefix: "site/",
    dependencies: { render: "events" },
    orphanScanSeconds: null,
  });

async function setUp(created = 1) {
  const create = async (n: number): Promise<string> =>
    expectOk(await content.create("pages", { slug: `page-${n}`, title: `Page ${n}`, status: "published" })).id;
  const store = changedMeanwhile(createFakePersistence(), "pages", async () => {
    for (let n = 0; n < created; n++) await create(COUNT + n);
  });
  const content = await createContentDefault(model, store.db);
  const ids: string[] = [];
  for (let n = 0; n < COUNT; n++) ids.push(await create(n));
  const blobs = createFakeBlobstore();
  const deliver = async (types: string[], db: Persistence = store.db): Promise<Delivery> => {
    const delivery = await createDeliveryStatic(configOf(types), {
      content,
      site: createSiteDefault(content),
      renderer,
      blobs,
      db,
      logger: silentLogger,
      events: { emit: async () => undefined, on: () => () => undefined },
    });
    instances.push(delivery);
    return delivery;
  };
  const rows = async (filter: Record<string, unknown>): Promise<Set<string>> =>
    new Set(
      expectOk(await store.db.findMany<StatusRow>(STATUS, { type: "pages", ...filter })).items.map((row) => row.docId),
    );
  return { store, content, ids, deliver, rows, left: () => ids.filter((id) => !store.gone.includes(id)) };
}

describe("delivery/static: a run over every document while others are deleted and created", () => {
  it("publishAll publishes every document that is still there, and counts each once", async () => {
    const { store, deliver, rows, left } = await setUp();
    const delivery = await deliver(["pages"]);
    store.start();
    const published = expectOk(await delivery.publishAll("pages"));
    expect(store.gone).toHaveLength(2);
    const live = await rows({ state: "live" });
    expect(left().filter((id) => !live.has(id))).toEqual([]);
    expect(published).toMatchObject({ live: live.size, errors: 0 });
  });

  it("markAll marks every document that is still there", async () => {
    const { store, deliver, rows, left } = await setUp();
    const delivery = await deliver(["pages"]);
    store.start();
    expectOk(await delivery.markAll("pages"));
    expect(store.gone).toHaveLength(2);
    const marked = await rows({ staleToken: { ne: null } });
    expect(left().filter((id) => !marked.has(id))).toEqual([]);
  });

  it("keeps the files of a type that is no longer delivered while a published document has no output yet", async () => {
    const { store, content, ids, deliver } = await setUp(0);
    const [first = "", second = ""] = ids;
    let deletes = false;
    const count: Persistence["count"] = async (collection, filter) => {
      const counted = await store.db.count(collection, filter);
      if (deletes && collection === STATUS && "docId" in filter) {
        deletes = false;
        for (const id of [first, second]) expectOk(await store.db.deleteOne("pages", id));
      }
      return counted;
    };
    const before = await deliver(["pages", "posts"]);
    const post = expectOk(await content.create("posts", { slug: "post", title: "Post", status: "published" })).id;
    expectOk(await before.publish("posts", post));
    for (const id of ids) if (id !== ids[100]) expectOk(await before.publish("pages", id));
    expect(expectOk(await before.resumeStale()).undelivered).toEqual([]);
    const after = await deliver(["pages"], { ...store.db, count });
    deletes = true;
    expect(expectOk(await after.resumeStale()).undelivered).toEqual([]);
    expect(deletes).toBe(false);
    expect(expectOk(await store.db.findOne<StatusRow>(STATUS, { type: "posts", docId: post }))?.state).toBe("live");
  });

  it("a recovery pass settles every note a render left, although another process settles two of them meanwhile", async () => {
    const store = changedMeanwhile(createFakePersistence(), STATE);
    const blobs = createFakeBlobstore();
    const content = await createContentDefault(model, store.db);
    const start = async (): Promise<Delivery> => {
      const delivery = await createDeliveryStatic(configOf(["pages"]), {
        content,
        site: createSiteDefault(content),
        renderer,
        blobs,
        db: store.db,
        logger: silentLogger,
        events: { emit: async () => undefined, on: () => () => undefined },
      });
      instances.push(delivery);
      return delivery;
    };
    await start();
    const note = async (id: string, path: string, more: object = {}): Promise<string> => {
      const key = `site${path}/index.html`;
      expectOk(
        await store.db.createOne(STATE, {
          id: `lost-render:${id}`,
          value: JSON.stringify({ path, keys: [key], ...more }),
          seq: null,
          updatedAt: Date.now() - 1000,
        }),
      );
      return key;
    };
    const unwritten = (path: string) => ({
      hashes: { [`site${path}/index.html`]: "0".repeat(64) },
      output: { type: "pages", docId: "gone", locale: "" },
    });
    for (let n = 0; n < 500; n++) await note(`a-${String(n).padStart(3, "0")}`, `/a-${n}`, unwritten(`/a-${n}`));
    const left = [await note("b-1", "/b-1"), await note("b-2", "/b-2"), await note("b-3", "/b-3")];
    for (const key of left)
      expectOk(await blobs.put(key, new TextEncoder().encode("<main></main>"), { contentType: "text/html" }));

    const next = await start();
    store.start();
    expectOk(await next.resumeStale());
    expect(store.gone).toHaveLength(2);
    expect(expectOk(await blobs.list("site/b-")).map(({ key }) => key)).toEqual([]);
  });
});
