import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createPersistenceSqlite } from "../persistence-sqlite/impl.ts";
import { createCopies, type Copies } from "./copies.ts";
import { interrupted, isWrite, type Before } from "./interrupted.fixture.ts";

const PAGE = ["pages", "p1", "de"] as const;

describe("revisions/default: an account deleted while another process saves into the working copy", () => {
  async function shared() {
    const file = join(tempDir("kestrel-revisions-editors-"), "data.db");
    let clock = 100;
    let before: Before = async () => {};
    const open = (gated: boolean): Promise<Copies> => {
      const db = createPersistenceSqlite({ file });
      return createCopies(gated ? interrupted(db, (call, args) => before(call, args)) : db, 100_000, () => ++clock);
    };
    const held = await open(true);
    const other = await open(false);
    const save = (on: Copies, actorId: string, expectedUpdatedAt: number) =>
      on.save({
        collection: "pages",
        documentId: "p1",
        locale: "de",
        fields: { title: actorId },
        actorId,
        expectedUpdatedAt,
        documentUpdatedAt: 50,
        documentStillThere: async () => ok(true),
        headRevisionId: null,
        trackEditors: true,
      });
    const first = expectOk(await save(other, "leaving", 50));
    const saved = async (...who: string[]): Promise<boolean[]> =>
      Promise.all(who.map(async (id) => expectOk(await other.savedBy(...PAGE, id))));
    const atEditors = (run: () => Promise<unknown>): void => {
      before = async (call, args) => {
        const patch = args.at(-1);
        if (!isWrite(call) || typeof patch !== "object" || patch === null || !("editorIds" in patch)) return;
        before = async () => {};
        await run();
      };
    };
    return { held, other, save, first, saved, atEditors };
  }

  it.each([
    ["with nobody in its place", null, [false, true, false]],
    ["with a successor", { id: "carol", name: "Carol" }, [false, true, true]],
  ])("keeps an editor who saved meanwhile, %s", async (_name, to, expected) => {
    const { held, other, save, first, saved, atEditors } = await shared();
    atEditors(async () => expectOk(await save(other, "bob", first.updatedAt)));
    expectOk(await held.reassign("leaving", to));
    expect(await saved("leaving", "bob", "carol")).toEqual(expected);
  });

  it("does not bring the deleted account back, nor drop its successor, with a save that began before", async () => {
    const { held, other, save, first, saved, atEditors } = await shared();
    atEditors(async () => expectOk(await other.reassign("leaving", { id: "carol", name: "Carol" })));
    expectOk(await save(held, "bob", first.updatedAt));
    expect(await saved("leaving", "bob", "carol")).toEqual([false, true, true]);
  });

  it("removes both of two accounts deleted at the same time", async () => {
    const { held, other, save, first, saved, atEditors } = await shared();
    const second = expectOk(await save(other, "bob", first.updatedAt));
    expectOk(await save(other, "dora", second.updatedAt));
    atEditors(async () => expectOk(await other.reassign("bob", null)));
    expectOk(await held.reassign("leaving", null));
    expect(await saved("leaving", "bob", "dora")).toEqual([false, false, true]);
  });

  it("goes on when the copy is applied or discarded meanwhile", async () => {
    const { held, other, first, atEditors } = await shared();
    atEditors(async () => expectOk(await other.drop(...PAGE, first.updatedAt)));
    expectOk(await held.reassign("leaving", null));
    expect(expectOk(await other.read(...PAGE, null))).toBeNull();
  });
});
