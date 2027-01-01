import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "../packages/core/src/cast.ts";
import type { Kestrel } from "../packages/core/src/index.ts";
import { isErr } from "../packages/core/src/result.ts";
import { CONTENT } from "../packages/contracts/src/content.ts";
import type { CloudFoundryRun } from "../packages/ops/src/update/cloudFoundryRun.fixture.ts";
import { UPDATE_EXIT } from "../packages/ops/src/update/types.ts";
import { AFTER_MIGRATIONS, CHECK_BUILD, renderPages, type Beside } from "./exampleRelease.ts";
import { promotedDatabase, startHop, type Hop } from "./updateHop.ts";
import { query, readManifest, trigger } from "./upgradeFixtureCopy.ts";

const HOME = "c1389ce8-5290-4ed1-a234-ec09a1db926d";
const GALLERY = "646f6978-4c8f-4c09-8bf1-c3805f82bce9";

const EMPTIED = [
  { table: "news", column: "body__de", after: null },
  { table: "news", column: "body__en", after: "" },
  { table: "settings", column: "description__de", after: null },
];

const hops: CloudFoundryRun[] = [];
afterEach(async () => {
  for (const run of hops.splice(0)) await run.dispose();
});

async function hop(
  beside: Beside = "nothing",
  whileVerifying: (kestrel: Kestrel) => Promise<unknown> = async () => undefined,
  ready: "ready" | "not-ready" = "not-ready",
): Promise<Hop> {
  const started = await startHop({ beside, whileVerifying, ready });
  hops.push(started.run);
  for (const { table, column } of EMPTIED) started.run.app?.run(`UPDATE ${table} SET "${column}" = ''`);
  await started.run.app?.sync();
  return started;
}

const saveNews = async (kestrel: Kestrel): Promise<void> => {
  const saved = await kestrel.contracts
    .get(CONTENT)
    .create("news", { title: "Saved meanwhile", status: "draft" }, { locale: "de" });
  if (isErr(saved)) throw new Error(saved.error.message);
};

const signIn = async (kestrel: Kestrel): Promise<void> => {
  const login = await kestrel.run("login", {
    trigger,
    payload: { username: "admin", password: readManifest("6.1.0").password.admin },
  });
  if (login.status !== 200) throw new Error(JSON.stringify(login.result));
};

async function pagesWithoutTheirFiles(
  run: CloudFoundryRun,
  rows: readonly Record<string, unknown>[],
): Promise<string[]> {
  const keys = rows
    .filter(({ state }) => state === "live")
    .flatMap(({ writtenKeys }) =>
      Object.values(boundaryCast<Record<string, string>>(JSON.parse(String(writtenKeys)), "json")),
    );
  expect(keys).not.toEqual([]);
  const stored = await Promise.all(keys.map(async (key) => ((await run.store.head(key)) === null ? [key] : [])));
  return stored.flat();
}

describe("a hop from 6.1.0 whose new release passes its verification", { timeout: 120_000 }, () => {
  it("runs on what the release converted on the copy, and counts no page as delivered that this start rendered beside the store of the app", async () => {
    const { run, options } = await hop("nothing", (kestrel) => renderPages(kestrel, [HOME]), "ready");
    for (const { key } of await run.store.list("site/gallery/")) await run.store.delete(key);
    run.app?.run(`DELETE FROM delivery_publish_status WHERE "docId" = '${GALLERY}'`);
    await run.app?.sync();
    const savedAt = query(run.app?.file ?? "", "SELECT updatedAt FROM news ORDER BY id");
    const local = options("converts", 60, [HOME, GALLERY]);
    expect((await run.update(["prepare"], local)).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], local);
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.done);
    expect(run.current().version).toBe("7.0.0");
    for (const database of [await promotedDatabase(run), run.instance?.file ?? ""]) {
      expect(query(database, "SELECT text FROM notices")).toEqual([{ text: "converted" }]);
      for (const { table, column, after } of EMPTIED)
        expect(query(database, `SELECT DISTINCT "${column}" AS text FROM ${table}`), column).toEqual([{ text: after }]);
      expect(query(database, "SELECT updatedAt FROM news ORDER BY id")).toEqual(savedAt);
      expect(await pagesWithoutTheirFiles(run, query(database, "SELECT * FROM delivery_publish_status"))).toEqual([]);
    }
  });
});

describe("a hop from 6.1.0 whose new release fails its readiness check", { timeout: 120_000 }, () => {
  it("goes back on its own when nobody saved, though the release filled tables of its own and the project names none of them", async () => {
    const { run, options } = await hop();
    const prepared = await run.update(["prepare"], { ...options(), json: false });
    expect(prepared.code).toBe(UPDATE_EXIT.done);
    expect(`${prepared.stdout}${prepared.stderr}`).toMatch(
      /the release was ready on the copy after \d+\.\d s, with everything it changes in the stored data at its first start/,
    );
    const before = run.liveRows();
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
    expect(update.json.message).toContain("; it discarded nothing but login sessions and ");
    expect(update.json.message).toContain("content_model (4 added)");
    expect(update.json.message).toMatch(/\bdelivery_state \(/);
    expect(run.current().version).toBe("6.1.0");
    expect(run.liveRows()).toEqual(before);
  });

  it("goes back on its own when the release converts stored content beside its running server", async () => {
    const { run, options } = await hop("converts");
    const before = run.liveRows();
    expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
    expect(update.json.message).not.toMatch(/news|notices/);
    expect(run.liveRows()).toEqual(before);
  });

  it.each([
    ["keeps events in memory", false],
    ["stores events", true],
  ])(
    "is held when the release, which %s, raised the event of a content migration, and the update after the rollback raises it once more",
    async (_what, queue) => {
      const raised: string[][] = [];
      const { run, options } = await startHop({
        migrates: true,
        queue,
        booted: (kestrel) => {
          const listeners: string[] = [];
          raised.push(listeners);
          kestrel.observe({
            runStart: ({ trigger: by, pipeline }) => {
              if (by.kind === "event" && by.name === "migrations.applied") listeners.push(pipeline);
            },
          });
        },
        whileVerifying: (kestrel) => kestrel.run(CHECK_BUILD, { trigger, payload: { build: "7.0.0" } }),
      });
      hops.push(run);
      await run.app?.sync();
      const before = run.liveRows();
      for (const nth of [1, 2]) {
        expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
        const update = await run.update(["deploy"], options());
        expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.refused);
        expect(update.json.message).toContain("the new release wrote since its start: content_migrations (1 changed)");
        expect(raised).toHaveLength(nth);
        expect([...(raised.at(-1) ?? [])].sort()).toEqual(AFTER_MIGRATIONS);
        const back = await run.update(["rollback"], { ...options(), answers: { "rollback-accepted": "prod" } });
        expect(back.code, String(back.json.message)).toBe(UPDATE_EXIT.done);
        expect(run.current().version).toBe("6.1.0");
        expect(run.liveRows()).toEqual(before);
      }
    },
    240_000,
  );

  it("goes back on its own when somebody only signed in", async () => {
    const { run, options } = await hop("converts", signIn);
    expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
    expect(update.json.message).toContain("login sessions");
  });

  it("is held when somebody saved before the first sync of the release, and names only the table of what was saved", async () => {
    const { run, options } = await hop("converts", saveNews);
    expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
    const update = await run.update(["deploy"], options());
    expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.refused);
    expect(update.json).toMatchObject({ state: "halted" });
    expect(update.json.message).toContain(
      "but the new release wrote since its start: news (1 added); nothing was rolled back automatically",
    );
    expect(run.current().version).toBe("7.0.0");
  });

  it.each([
    ["fails", "notices/beside", "the text of an entry could not be converted", undefined],
    ["hangs", "notices/beside", "update.localBoot.timeoutSeconds", 12],
  ] as const)(
    "never starts the new release when its work on the copy %s, and says which module, why and what to do",
    async (what, module, cause, timeoutSeconds) => {
      const { run, options } = await hop("nothing");
      expect((await run.update(["prepare"], options())).code).toBe(UPDATE_EXIT.done);
      const update = await run.update(["deploy"], options(what, timeoutSeconds));
      expect(update.code, String(update.json.message)).toBe(UPDATE_EXIT.rolledBack);
      expect(update.json.message).toContain(module);
      expect(update.json.message).toContain(cause);
      expect(update.stderr).toContain("hint: ");
      expect(run.starts.map(({ version }) => version)).toEqual(["6.1.0", "6.1.0"]);
      const refused = await run.update(["prepare"], options(what, timeoutSeconds));
      expect(refused.code).toBe(UPDATE_EXIT.refused);
      expect(`${refused.stderr}${refused.stdout}`).toContain(cause);
    },
  );
});
