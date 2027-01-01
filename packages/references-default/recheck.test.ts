import { describe, expect, it } from "vitest";
import type { Filter, FindManyOptions, Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createReferencesDefault, INDEX, type IndexEntry } from "./impl.ts";
import { site } from "./site.fixture.ts";

const targets = { pages: { content: "pages" }, media: { collection: "files" } };

async function indexed(count: number) {
  const pages = site();
  const db = createFakePersistence();
  await db.ensureCollection("files", { name: "string" });
  expectOk(await db.createOne("files", { id: "m1", name: "a.png" }));
  const ids = Array.from({ length: count }, (_, i) => pages.add({ id: `page-${String(i).padStart(3, "0")}` }));
  const referencesOn = (store: Persistence) => createReferencesDefault({ targets }, pages.content, store, () => 1);
  const refs = referencesOn(db);
  for (const id of ids) expectOk(await refs.index("pages", id));
  const marks = async () => expectOk(await db.findMany<IndexEntry>(INDEX, {})).items.map(({ broken }) => broken);
  return { db, refs, referencesOn, marks };
}

function hookedOnce(
  db: Persistence,
  due: (collection: string, filter: Filter) => boolean,
  when: "before" | "after",
  change: () => Promise<void>,
): Persistence {
  let done = false;
  const findMany = async (name: string, filter: Filter, options?: FindManyOptions) => {
    const hit = !done && due(name, filter);
    done ||= hit;
    if (hit && when === "before") await change();
    const found = await db.findMany(name, filter, options);
    if (hit && when === "after") await change();
    return found;
  };
  return { ...db, findMany: boundaryCast<Persistence["findMany"]>(findMany, "host") };
}

const afterFirstLookUp = (db: Persistence, change: () => Promise<void>): Persistence =>
  hookedOnce(db, (name) => name === "files", "after", change);

const beforeSecondPage = (db: Persistence, change: () => Promise<void>): Persistence =>
  hookedOnce(db, (name, filter) => name === INDEX && "id" in filter, "before", change);

describe("references/default: a mark never keeps an answer older than a later recheck", () => {
  it("scan keeps the mark of a recheck that ran between two of its pages", async () => {
    const { db, referencesOn, marks } = await indexed(101);
    const other = referencesOn(db);
    expectOk(await other.scan());
    const trash = async () => {
      expectOk(await db.deleteOne("files", "m1"));
      expectOk(await other.recheck("media", ["m1"]));
    };
    const refs = referencesOn(beforeSecondPage(db, trash));
    expectOk(await refs.scan());
    expect(new Set(await marks())).toEqual(new Set([true]));
  });

  it("scan does not store what it was told before a recheck that ran before its write", async () => {
    const { db, referencesOn, marks } = await indexed(1);
    const other = referencesOn(db);
    const trash = async () => {
      expectOk(await db.deleteOne("files", "m1"));
      expectOk(await other.recheck("media", ["m1"]));
    };
    const refs = referencesOn(afterFirstLookUp(db, trash));
    expect(expectOk(await refs.scan())).toEqual({ checked: 1, broken: 1 });
    expect(await marks()).toEqual([true]);
  });

  it("a recheck that saw the file keeps a later one that found it gone", async () => {
    const { db, referencesOn, marks } = await indexed(1);
    const other = referencesOn(db);
    const trash = async () => {
      expectOk(await db.deleteOne("files", "m1"));
      expectOk(await other.recheck("media", ["m1"]));
    };
    const refs = referencesOn(afterFirstLookUp(db, trash));
    expectOk(await refs.recheck("media", ["m1"]));
    expect(await marks()).toEqual([true]);
  });

  it("a recheck that saw no file keeps a later one that found it back", async () => {
    const { db, referencesOn, marks } = await indexed(1);
    const other = referencesOn(db);
    expectOk(await db.deleteOne("files", "m1"));
    const restore = async () => {
      expectOk(await db.createOne("files", { id: "m1", name: "a.png" }));
      expectOk(await other.recheck("media", ["m1"]));
    };
    const refs = referencesOn(afterFirstLookUp(db, restore));
    expectOk(await refs.recheck("media", ["m1"]));
    expect(await marks()).toEqual([false]);
  });

  it("stop ends a scan whose target changes under every answer", async () => {
    const { db, referencesOn } = await indexed(1);
    let lookUps = 0;
    let stopping: Promise<void> | undefined;
    const findMany = async (name: string, filter: Filter, options?: FindManyOptions) => {
      if (name === "files") {
        lookUps += 1;
        const there = lookUps > 2 && lookUps < 50 && lookUps % 2 === 1;
        await db.deleteMany("files", {});
        if (there) expectOk(await db.createOne("files", { id: "m1", name: "a.png" }));
        if (lookUps === 3) stopping = refs.stop();
      }
      return db.findMany(name, filter, options);
    };
    const refs = referencesOn({ ...db, findMany: boundaryCast<Persistence["findMany"]>(findMany, "host") });
    expect(await refs.scan()).toMatchObject({ ok: false, error: { code: "TRANSIENT" } });
    await stopping;
    expect(lookUps).toBeLessThan(10);
  });
});
