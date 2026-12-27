import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { longPathSite, type Json, type LongPathSite } from "./__fixtures__/longPathSite.ts";

const json = (value: unknown): Json => boundaryCast<Json>(value, "json");
const TOO_LONG = { ["k".repeat(17_000)]: Array.from({ length: 500 }, () => ({})) };

const card = (text: string): Json => ({
  type: "card",
  props: {
    headline: "A headline",
    text,
    image: { source: "/media/a.jpg", alternativeText: "", position: { horizontal: 50, vertical: 50 } },
    settings: { spacing: { top: "small", bottom: "small" }, align: "start" },
  },
});

describe("a write that corrects a text", { timeout: 60_000 }, () => {
  it("is stored with the place of the text named, on a page of many blocks whose check a raised maxNodes allows", async () => {
    const { kestrel, run } = await longPathSite(tempDir("kestrel-long-paths-"), { maxNodes: 300_000 });
    const blocks = Array.from({ length: 900 }, (_, i) => ({
      type: "section",
      props: { headline: "A section" },
      slots: {
        columns: [
          {
            type: "column",
            slots: { main: Array.from({ length: 14 }, (_, n) => card(i === 700 && n === 3 ? "a\ud800" : "a text")) },
          },
        ],
      },
    }));
    const page = await run("saveNote", { body: { title: "page", body: blocks } });
    expect([page.status, page.error]).toEqual([200, undefined]);
    expect(json(page.result)._corrected).toEqual({
      corrections: [
        {
          path: "/body/700/slots/columns/0/slots/main/3/props/text",
          written: "a",
          changes: ["control-characters"],
          removed: ["U+D800"],
        },
      ],
      total: 1,
    });
    await kestrel.stop();
  });

  it("is stored in a field without a schema whose paths are too long to be checked", async () => {
    const { kestrel, run } = await longPathSite(tempDir("kestrel-long-paths-"));
    const deep = await run("createUnchecked", { body: { title: "deep", seo: { ...TOO_LONG, last: "a\u0000" } } });
    expect([deep.status, deep.error]).toEqual([200, undefined]);
    expect(json(deep.result)._corrected).toEqual({
      corrections: [{ path: "/seo/last", written: "a", changes: ["control-characters"], removed: ["U+0000"] }],
      total: 1,
    });
    await kestrel.stop();
  });
});

describe("bringing back an entry whose paths are too long to be read", { timeout: 60_000 }, () => {
  let kestrel: LongPathSite["kestrel"];
  let run: LongPathSite["run"];
  let id = "";
  let revisionId = "";

  const answered = (result: RunResult): Json => {
    expect(result.status, `${result.error ?? ""} ${JSON.stringify(result.details ?? {})}`).toBe(200);
    return json(result.result);
  };
  const itemsOf = (result: RunResult): Json[] => boundaryCast<{ items: Json[] }>(answered(result), "json").items;
  const refusedByTheWalk = (result: RunResult): void => {
    expect(result.status).toBe(400);
    expect(result.error).toContain("notes.body: / the paths to its values are");
    expect(result.error).toContain("characters long together");
  };

  beforeAll(async () => {
    ({ kestrel, run } = await longPathSite(tempDir("kestrel-long-paths-")));
    id = String(answered(await run("createUnchecked", { body: { title: "long", body: TOO_LONG } })).id);
    revisionId = String(itemsOf(await run("listNoteRevisions", { params: { id } }))[0]?.id);
  });

  afterAll(async () => {
    await kestrel.stop();
  });

  it("refuses the revision restore at the check", async () => {
    refusedByTheWalk(await run("restoreNoteRevision", { params: { id, revisionId } }));
  });

  it("refuses the restore from the trash at the check, for one entry and in a bulk job", async () => {
    answered(await run("deleteNote", { params: { id } }));
    const entry = String(itemsOf(await run("listNotesTrash"))[0]?.id);
    refusedByTheWalk(await run("restoreNote", { params: { entry } }));
    const job = String(
      answered(
        await run("startRestoreNotes", {
          body: { requestKey: "restore", selection: { kind: "entries", entries: [{ id: entry }] } },
        }),
      ).id,
    );
    let read: Json = {};
    for (let round = 0; round < 100 && read.state !== "finished"; round++) {
      await kestrel.run("advanceBulkJobs", { trigger: { kind: "cron", name: "test" } });
      await new Promise((resolve) => setTimeout(resolve, 5));
      read = answered(await run("bulkJob", { params: { id: job } }));
    }
    expect(read).toMatchObject({ state: "finished", done: 0, failed: 1 });
    expect(JSON.stringify(read)).toContain("characters long together");
  });
});
