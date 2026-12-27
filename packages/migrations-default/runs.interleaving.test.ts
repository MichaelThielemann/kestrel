import { describe, expect, it } from "vitest";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { Migration } from "@michaelthielemann/kestrel-contracts/migrations";
import { MIGRATIONS_TEST_MODEL } from "@michaelthielemann/kestrel-contracts/migrations.contract.test";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { changedMeanwhile } from "../../test-fixtures/changedMeanwhile.ts";
import { createMigrations, LEDGER } from "./impl.ts";

describe("migrations/default: the ledger while another process changes it", () => {
  it("lists every migration as applied that still has its row", async () => {
    const store = changedMeanwhile(createFakePersistence(), LEDGER);
    const migrations = Array.from({ length: 510 }, (_, n): Migration => ({
      id: `m-${String(n).padStart(3, "0")}`,
      collection: "pages",
      up: () => null,
    }));
    const content = await createContentDefault(MIGRATIONS_TEST_MODEL, store.db);
    const events = { emit: async () => undefined, on: () => () => undefined };
    const ledger = await createMigrations(
      { migrations, chunk: 50 },
      { content, db: store.db, events, logger: silentLogger },
    );
    for (const { id } of migrations)
      expectOk(await store.db.createOne(LEDGER, { id, appliedAt: 1, documents: 0, durationMs: 0 }));
    store.start();
    const listed = JSON.stringify(expectOk(await ledger.list()));
    expect(store.gone).toEqual(["m-000", "m-001"]);
    expect(migrations.filter(({ id }) => !listed.includes(`{"id":"${id}","appliedAt":1`)).map(({ id }) => id)).toEqual(
      [],
    );
  });
});
