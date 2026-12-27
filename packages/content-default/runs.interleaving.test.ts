import { describe, expect, it } from "vitest";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { createContentDefault } from "./impl.ts";
import { TRASH_COLLECTION } from "./trash.ts";

const MODEL: ContentModel = {
  locales: ["en"],
  defaultLocale: "en",
  types: { notes: { kind: "multi", fields: { name: { type: "text", required: true } } } },
};

describe("content/default: selecting the whole trash while entries are purged", () => {
  it.each(["selectAll", "selectExpired"] as const)(
    "%s names every entry that is still there, the latest deletion first",
    async (select) => {
      const store = changedMeanwhile(createFakePersistence(), TRASH_COLLECTION);
      const content = await createContentDefault(MODEL, store.db, Date.now, { trashRetentionDays: 30 });
      const ids: string[] = [];
      for (let n = 0; n < 510; n++) ids.push(expectOk(await content.create("notes", { name: `Note ${n}` })).id);
      for (const id of ids) expectOk(await content.trash!.trash("notes", id, { id: null, name: null }));
      expectOk(await store.db.updateMany(TRASH_COLLECTION, {}, { expiresAt: 0 }));
      store.start();
      const selected = expectOk(await content.trash![select]("notes")).entries;
      expect(store.gone).toHaveLength(2);
      const rows = expectOk(
        await store.db.findMany<{ id: string; deletedAt: number }>(
          TRASH_COLLECTION,
          {},
          { sort: { deletedAt: "desc", id: "asc" } },
        ),
      ).items;
      expect(rows).toHaveLength(508);
      expect(selected.map(({ id }) => id).filter((id) => !store.gone.includes(id))).toEqual(rows.map(({ id }) => id));
    },
  );
});
