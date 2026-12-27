import { afterEach, describe, expect, it } from "vitest";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { declaredIndexName, probePlans, type PlanProbe } from "../../test-fixtures/queryPlan.ts";
import { createRevisionsDefault, ENTRIES, type RevisionsDefault } from "./impl.ts";

const HISTORY_INDEX = declaredIndexName(ENTRIES, ["collection", "documentId", "locale", "createdAt"]);
const AUTHOR = { id: "u1", name: "alice" };

let probe: PlanProbe;
afterEach(() => probe.stop());

async function filledHistory(): Promise<RevisionsDefault> {
  probe = probePlans();
  const revisions = await createRevisionsDefault(
    {
      keep: 2,
      maxSnapshotBytes: 1048576,
      pruneOnWrite: false,
      statusField: "status",
      liveStatuses: ["published"],
      maxLimit: 100,
      workingCopies: [],
    },
    { db: probe.db, logger: silentLogger },
  );
  for (const title of ["a", "b", "c", "d"]) {
    expectOk(
      await revisions.record({
        collection: "pages",
        documentId: "p1",
        locale: "de",
        author: AUTHOR,
        kind: "save",
        fields: { title, status: "draft" },
      }),
    );
  }
  return revisions;
}

describe("revisions/default indexes", () => {
  it("lists the history of one document through the history index", async () => {
    const revisions = await filledHistory();
    expectOk(await revisions.list("pages", "p1", "de"));
    for (const statement of probe.serving(ENTRIES, '"collection" = ?', '"documentId" = ?', '"locale" = ?', "ORDER BY"))
      expect(statement.indexes).toContain(HISTORY_INDEX);
  });

  it("walks the history of one document through the history index when pruning", async () => {
    const revisions = await filledHistory();
    expectOk(await revisions.prune({ collection: "pages", documentId: "p1", locale: "de" }));
    for (const statement of probe.serving(
      ENTRIES,
      '"collection" = ?',
      '"documentId" = ?',
      '"locale" = ?',
      'ORDER BY "createdAt" DESC',
    ))
      expect(statement.indexes).toContain(HISTORY_INDEX);
  });
});
