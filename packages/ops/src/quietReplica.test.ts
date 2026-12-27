import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unstamp } from "./layout.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import {
  copyFixtureDatabase,
  FiveEightApp,
  fixtureProject,
  loadFixtureBlobs,
  snapshotOnlyGeneration,
} from "./upgradeFixture.fixture.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

const FIXTURE_GENERATION_AT = unstamp("20261114T145051Z");
const DAY_LATER = 60_000;

describe("a 5.8.1 replica whose newest generations hold only a snapshot", () => {
  let bucket: MemoryBucket;
  let app: FiveEightApp;
  let project: ReturnType<typeof fixtureProject>;
  let work: string;

  const database = (name: string, change?: string): string => {
    const file = join(work, `${name}.db`);
    copyFixtureDatabase(file);
    if (change !== undefined) {
      const db = new DatabaseSync(file);
      db.exec(change);
      db.close();
    }
    return file;
  };

  const quietDays = async (change?: string): Promise<string[]> => {
    const store = memoryStore(bucket);
    const names: string[] = [];
    for (let day = 1; day <= 3; day++)
      names.push(
        await snapshotOnlyGeneration(
          store,
          FIXTURE_GENERATION_AT + day * DAY_LATER,
          database(`day-${day}`, day === 3 ? change : undefined),
        ),
      );
    return names;
  };

  beforeEach(() => {
    bucket = new MemoryBucket("quiet-5.8.1");
    loadFixtureBlobs(bucket);
    app = new FiveEightApp(memoryStore(bucket));
    project = fixtureProject(bucket, () => app);
    work = tempDir("kestrel-ops-quiet-");
  });
  afterEach(() => {
    project.dispose();
    app.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  it("are no unfinished placement in status", async () => {
    const names = await quietDays();
    const report = await project.run(["status", "--json"]);
    expect(report.json.replica).toMatchObject({ newest: names.at(-1) });
    expect(JSON.stringify(report.json.problems)).not.toContain("unfinished placement");
    expect(report.stderr).not.toContain("unfinished placement");
  });
});
