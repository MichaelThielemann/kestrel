import { afterEach, describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { failure } from "@michaelthielemann/kestrel/errors";
import { GAP_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { localizedColumn } from "@michaelthielemann/kestrel-contracts/helpers/content-locale";
import { CORRECTIONS_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { configSchema } from "./config.ts";
import { createBulkDefault } from "./impl.ts";
import { gapsWith, replacedWith, undeclaredWith } from "./corrections.ts";
import { bootSite, ROUTES, server, stopSites, type Site, type SiteOptions } from "./__fixtures__/site.ts";
import { ENTRIES, JOBS } from "./store.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopSites();
});

const TITLES: Readonly<Record<string, string>> = { en: "First", de: "Erste", fr: "Premier" };

interface TrashItem {
  id: string;
  documentId: string;
  kind: string;
  locale: string | null;
  translations: Array<{ id: string; locale: string }>;
}

async function addNote(
  site: Site,
  locales: readonly string[] = ["en", "de", "fr"],
  fields: Record<string, unknown> = {},
): Promise<{ id: string; updatedAt: number }> {
  const [first = "en", ...others] = locales;
  const { id } = await site.answered("createNote", "owner", {
    body: { title: TITLES[first], status: "draft", ...fields, locale: first },
  });
  let { updatedAt } = await site.answered("updateNote", "owner", {
    params: { id: String(id) },
    body: { title: TITLES[first], locale: first },
  });
  for (const locale of others)
    ({ updatedAt } = await site.answered("updateNote", "owner", {
      params: { id: String(id) },
      body: { title: TITLES[locale], locale },
    }));
  return { id: String(id), updatedAt: Number(updatedAt) };
}

const trash = async (site: Site): Promise<TrashItem[]> =>
  (await site.answered<{ items: TrashItem[] }>("listNotesTrash", "owner")).items;
const entryOf = async (site: Site, documentId: string): Promise<TrashItem> => {
  const found = (await trash(site)).find((item) => item.documentId === documentId && item.kind === "document");
  if (found === undefined) throw new Error(`the trash has no document ${documentId}`);
  return found;
};

async function trashed(site: Site, ...notes: ReadonlyArray<{ id: string }>): Promise<TrashItem[]> {
  const entries: TrashItem[] = [];
  for (const { id } of notes) {
    await site.answered("deleteNote", "owner", { params: { id } });
    entries.push(await entryOf(site, id));
  }
  return entries;
}

async function titles(site: Site, id: string): Promise<Array<string | null>> {
  const found: Array<string | null> = [];
  for (const locale of ["en", "de", "fr"]) {
    const title = (await site.note(id, locale))?.title;
    found.push(typeof title === "string" ? title : null);
  }
  return found;
}

const raised = async (site: Site): Promise<string[]> =>
  (await site.audited()).filter((entry) => entry.startsWith("note.restored") || entry.startsWith("note.updated"));

function refuseRun(
  site: Site,
  which: number,
  code: "VALIDATION" | "TRANSIENT",
  moment: "before" | "after" = "before",
  times = 1,
): void {
  let run = 0;
  site.hooks[moment] = () => {
    run += 1;
    return run >= which && run < which + times ? failure(code, "the test refuses this run") : undefined;
  };
}

const undo = (site: Site, job: string) =>
  site.run("startRestoreNotes", "owner", { body: { requestKey: `undo ${job}`, selection: { kind: "job", job } } });
const undone = async (site: Site, job: string): Promise<string> => {
  const { status, result, error } = await undo(site, job);
  expect(status, error).toBe(200);
  return isRecord(result) ? String(result.id) : "";
};

describe.each(["direct", "queue"] as const)(
  "a bulk job that restores entries from the trash with events-%s",
  (delivery) => {
    it("brings each document and its translations back as the single action does", async () => {
      const site = await bootSite({ delivery });
      const single = await addNote(site);
      const [alone] = await trashed(site, single);
      const { updatedAt } = await site.answered("restoreNote", "owner", { params: { entry: alone?.id ?? "" } });
      let version = Number(updatedAt);
      for (const { id } of [...(alone?.translations ?? [])].sort((a, b) => a.locale.localeCompare(b.locale))) {
        version = Number(
          (
            await site.answered("restoreNoteTranslation", "owner", {
              params: { entry: id },
              query: { expectedUpdatedAt: String(version) },
            })
          ).updatedAt,
        );
      }
      await expect
        .poll(() => raised(site))
        .toEqual([`note.restored ${single.id}`, `note.updated ${single.id}`, `note.updated ${single.id}`]);

      const notes = [await addNote(site), await addNote(site, ["de"])];
      const entries = await trashed(site, ...notes);
      const since = (await raised(site)).length;
      const { id } = await site.start(
        "startRestoreNotes",
        "owner",
        entries.map((entry) => ({ id: entry.id })),
      );
      const job = await site.until("owner", id, "finished");
      expect(job).toMatchObject({ action: "restore", collection: "notes", total: 2, done: 2, failed: 0, open: 0 });
      expect(await titles(site, notes[0]?.id ?? "")).toEqual(await titles(site, single.id));
      expect(await titles(site, notes[1]?.id ?? "")).toEqual([null, "Erste", null]);
      expect(await trash(site)).toEqual([]);
      expect(job.restored).toEqual({
        items: entries.map((entry, index) => ({ id: entry.id, documentId: notes[index]?.id })),
        total: 2,
      });
      expect(
        await site.answered("bulkJob", "owner", { params: { id }, query: { limit: "1", offset: "1" } }),
      ).toMatchObject({ restored: { items: [{ documentId: notes[1]?.id }], total: 2 } });
      await expect
        .poll(async () => (await raised(site)).slice(since).sort())
        .toEqual(
          [
            `note.restored ${notes[0]?.id ?? ""}`,
            `note.restored ${notes[1]?.id ?? ""}`,
            `note.updated ${notes[0]?.id ?? ""}`,
            `note.updated ${notes[0]?.id ?? ""}`,
          ].sort(),
        );
    });

    it("names per entry each text it could not bring back as the trash held it, with the document, the ones of a translation with the language", async () => {
      const site = await bootSite({ delivery });
      const [cut, whole, many] = [
        await addNote(site, ["en", "de"]),
        await addNote(site, ["en"]),
        await addNote(site, ["en", "de"]),
      ];
      const store = async (id: string, blocks: Record<string, unknown>): Promise<void> => {
        const patch = Object.fromEntries(
          Object.entries(blocks).map(([locale, value]) => [localizedColumn("blocks", locale), value]),
        );
        expectOk(await site.kestrel.contracts.get(PERSISTENCE).updateOne("notes", id, patch));
      };
      await store(cut.id, { en: [{ text: "a\u0000b" }], de: [{ text: "ok" }, { text: "c\ud800d" }] });
      const long = Array.from({ length: CORRECTIONS_LIMIT }, () => "e\u0000");
      await store(many.id, { en: long, de: long });
      const [first, second, third] = await trashed(site, cut, whole, many);
      const { id } = await site.start(
        "startRestoreNotes",
        "owner",
        [first, second, third].map((entry) => ({ id: entry?.id ?? "" })),
      );
      const job = await site.until("owner", id, "finished");
      expect(job).toMatchObject({ done: 3, failed: 0 });
      expect(job.corrected.total).toBe(2);
      expect(job.corrected.items[0]).toEqual({
        id: first?.id,
        documentId: cut.id,
        _corrected: {
          corrections: [
            { path: "/blocks/0/text", changes: ["control-characters"], removed: ["U+0000"], locale: "en" },
            { path: "/blocks/1/text", changes: ["control-characters"], removed: ["U+D800"], locale: "de" },
          ],
          total: 2,
        },
      });
      expect((await site.note(cut.id, "de"))?.blocks).toEqual([{ text: "ok" }, { text: "cd" }]);
      const { id: of, documentId, _corrected } = job.corrected.items[1] ?? {};
      expect([of, documentId, _corrected?.corrections.length, _corrected?.total]).toEqual([
        third?.id,
        many.id,
        CORRECTIONS_LIMIT,
        2 * CORRECTIONS_LIMIT,
      ]);
      expect(
        await site.answered("bulkJob", "owner", { params: { id }, query: { limit: "1", offset: "1" } }),
      ).toMatchObject({ corrected: { items: [{ id: third?.id }], total: 2 } });
    });

    it("names per entry the empty required texts and the values no longer offered that came back, with the document, and nothing for a whole one", async () => {
      const judged: NonNullable<SiteOptions["saved"]> = (pipelines) =>
        pipelines.map((pipeline) =>
          pipeline.name.startsWith("restoreNote")
            ? {
                ...pipeline,
                steps: pipeline.steps.map((step) => {
                  if (typeof step === "string")
                    return step.startsWith("content.requireRestorable") ? `${step}&initial=draft` : step;
                  return {
                    atomic: step.atomic.flatMap((inner) =>
                      inner.includes("&origin=trash") || inner.includes("?origin=trash")
                        ? ["content.complete:notes?status=published&initial=draft&origin=trash", inner]
                        : [inner],
                    ),
                  };
                }),
              }
            : pipeline,
        );
      const site = await bootSite({ delivery, saved: judged });
      const [empty, outdated, whole, half] = [
        await addNote(site, ["en", "de"], { status: "published" }),
        await addNote(site, ["en"]),
        await addNote(site, ["en"]),
        await addNote(site, ["en", "de"], { status: "published" }),
      ];
      const store = async (id: string, patch: Record<string, unknown>): Promise<void> => {
        expectOk(await site.kestrel.contracts.get(PERSISTENCE).updateOne("notes", id, patch));
      };
      await store(empty.id, { [localizedColumn("title", "en")]: "", [localizedColumn("title", "de")]: "" });
      await store(outdated.id, { status: "gone" });
      await store(half.id, { [localizedColumn("title", "de")]: "" });
      const [first, second, third, fourth] = await trashed(site, empty, outdated, whole, half);
      const started = await site.answered("startRestoreNotes", "owner", {
        body: {
          requestKey: "judged",
          selection: {
            kind: "entries",
            entries: [first, second, third, fourth].map((entry) => ({ id: entry?.id ?? "" })),
          },
          query: { confirmed: "true" },
        },
      });
      const id = String(started.id);
      const job = await site.until("owner", id, "finished");
      expect(job.failures.items).toEqual([]);
      expect(job.incomplete).toEqual({
        items: [
          {
            id: first?.id,
            documentId: empty.id,
            _incomplete: { gaps: [{ locale: "en", paths: ["/title"], total: 1 }], total: 1 },
          },
          {
            id: fourth?.id,
            documentId: half.id,
            _incomplete: { gaps: [{ locale: "de", paths: ["/title"], total: 1 }], total: 1 },
          },
        ],
        total: 2,
      });
      expect(job.unoffered).toEqual({
        items: [
          {
            id: second?.id,
            documentId: outdated.id,
            _unoffered: { gaps: [{ locale: "en", paths: ["/status"], total: 1 }], total: 1 },
          },
        ],
        total: 1,
      });

      const clean = await addNote(site, ["en"]);
      const [entry] = await trashed(site, clean);
      const { id: again } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
      const restored = await site.until("owner", again, "finished");
      expect(restored).not.toHaveProperty("incomplete");
      expect(restored).not.toHaveProperty("unoffered");

      await store(clean.id, { status: "published", [localizedColumn("title", "en")]: "" });
      const stored = await site.note(clean.id, "en");
      const deleted = await site.start("startDeleteNotes", "owner", [
        { id: clean.id, updatedAt: Number(stored?.updatedAt) },
      ]);
      await site.until("owner", deleted.id, "finished");
      const back = await site.answered("startRestoreNotes", "owner", {
        body: { requestKey: "back", selection: { kind: "job", job: deleted.id }, query: { confirmed: "true" } },
      });
      expect((await site.until("owner", String(back.id), "finished")).incomplete).toMatchObject({
        items: [{ documentId: clean.id, _incomplete: { total: 1 } }],
        total: 1,
      });
    });

    it("brings nothing back twice when the process ends, whichever run is under way", async () => {
      for (const [run, moment] of [
        [1, "before"],
        [1, "after"],
        [2, "before"],
        [2, "after"],
        [3, "after"],
      ] as const) {
        const boot = server({ delivery });
        const first = await boot();
        const note = await addNote(first);
        const [entry] = await trashed(first, note);
        let seen = 0;
        const ended = new Promise<void>((resolve) => {
          first.hooks[moment] = () => {
            seen += 1;
            if (seen !== run) return;
            first.kill();
            resolve();
          };
        });
        const { id } = await first.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
        await ended;
        await first.stop();
        const second = await boot();
        await second.age();
        const job = await second.until("owner", id, "finished");
        const unsure = {
          reason: "written-before-lost-outcome",
          steps: [run === 1 ? "events.emit:note.restored" : "events.emit:note.updated"],
        };
        const lost =
          moment === "before"
            ? []
            : [
                run === 1
                  ? expect.objectContaining({ id: entry?.id, details: unsure, written: true, retryable: false })
                  : expect.objectContaining({
                      id: entry?.id,
                      details: { reason: "translations-failed", locales: [run === 2 ? "de" : "fr"] },
                      translations: [
                        expect.objectContaining({
                          locale: run === 2 ? "de" : "fr",
                          details: unsure,
                          written: true,
                          retryable: false,
                        }),
                      ],
                    }),
              ];
        expect(job.failures.items, `${run} ${moment}`).toEqual(lost);
        expect(await titles(second, note.id)).toEqual(["First", "Erste", "Premier"]);
        expect(await trash(second)).toEqual([]);
        await expect
          .poll(async () => (await raised(second)).length, { message: `${run} ${moment}` })
          .toBe(moment === "before" ? 3 : 2);
        await second.stop();
      }
    });

    it("brings documents that refer to each other back whatever order they were selected in", async () => {
      const site = await bootSite({ delivery });
      const family = [await addNote(site)];
      for (const locales of [["en", "de"], ["en"], ["de", "fr"]])
        family.unshift(await addNote(site, locales, { parent: family[0]?.id }));
      const entries = (await trashed(site, ...family)).map(({ id }) => ({ id }));
      const { id } = await site.start("startRestoreNotes", "owner", entries);
      const job = await site.until("owner", id, "finished");
      expect(job.failures.items).toEqual([]);
      expect(job.done).toBe(4);
      expect(await trash(site)).toEqual([]);
    });

    it("restores what a bulk delete deleted, parents before what refers to them, and nothing that was in the trash before", async () => {
      const site = await bootSite({ delivery });
      const old = await addNote(site, ["en"]);
      await trashed(site, old);
      const parent = await addNote(site, ["en", "de"]);
      const child = await addNote(site, ["en"], { parent: parent.id });
      const grandchild = await addNote(site, ["en", "fr"], { parent: child.id });
      const held = await addNote(site, ["en"]);
      await addNote(site, ["en"], { parent: held.id });
      const deleted = await site.start("startDeleteNotes", "owner", [parent, child, grandchild, held]);
      expect(await site.until("owner", deleted.id, "finished")).toMatchObject({ done: 3, failed: 1 });
      const id = await undone(site, deleted.id);
      const job = await site.until("owner", id, "finished");
      expect(job.failures.items).toEqual([]);
      expect(job).toMatchObject({ action: "restore", collection: "notes", total: 3, done: 3 });
      expect(await titles(site, parent.id)).toEqual(["First", "Erste", null]);
      expect((await site.note(grandchild.id, "fr"))?.parent).toBe(child.id);
      expect((await trash(site)).map(({ documentId }) => documentId)).toEqual([old.id]);
    });
  },
);

describe("a restore that does not bring every translation back", () => {
  it("names the translations that stayed in the trash, and brings the others back", async () => {
    const site = await bootSite();
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    refuseRun(site, 2, "VALIDATION");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    const job = await site.until("owner", id, "finished");
    const german = entry?.translations.find(({ locale }) => locale === "de")?.id;
    expect(job).toMatchObject({ done: 0, failed: 1, retryable: 0 });
    expect(job.failures.items).toEqual([
      {
        id: entry?.id,
        code: "CONFLICT",
        message: "the document is back, and a translation of it failed (de)",
        details: { reason: "translations-failed", locales: ["de"] },
        fix: expect.any(String) as unknown,
        written: true,
        retryable: false,
        translations: [
          {
            id: german,
            locale: "de",
            code: "VALIDATION",
            message: "the test refuses this run",
            step: "test.hook:before",
            retryable: false,
          },
        ],
      },
    ]);
    expect(await titles(site, note.id)).toEqual(["First", null, "Premier"]);
    expect(await trash(site)).toMatchObject([{ id: german, kind: "translation" }]);
  });

  it("names the document as restored also when the last translation is the one that fails", async () => {
    const site = await bootSite();
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    refuseRun(site, 3, "VALIDATION");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 0, failed: 1 });
    expect(job.restored).toEqual({ items: [{ id: entry?.id, documentId: note.id }], total: 1 });
  });

  it("goes on with those alone when it is tried again", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 1 } });
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    refuseRun(site, 2, "TRANSIENT");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    expect(await site.until("owner", id, "finished")).toMatchObject({
      failed: 1,
      retryable: 1,
      failures: { items: [{ retryable: true, translations: [{ locale: "de", retryable: true }] }] },
    });
    const known = (await raised(site)).length;
    await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
    await expect.poll(async () => (await raised(site)).slice(known)).toEqual([`note.updated ${note.id}`]);
  });

  it.each([
    ["between the runs of the document and the translation", "after", "translation-exists"],
    ["during the run of the translation", "before", "stale"],
  ] as const)(
    "leaves a text alone that somebody wrote in the language %s, and brings the others back",
    async (_label, moment, reason) => {
      const site = await bootSite();
      const note = await addNote(site);
      const [entry] = await trashed(site, note);
      let runs = 0;
      site.hooks[moment] = async () => {
        runs += 1;
        if (runs === (moment === "after" ? 1 : 2))
          await site.answered("updateNote", "owner", { params: { id: note.id }, body: { title: "Neu", locale: "de" } });
      };
      const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
      const german = entry?.translations.find(({ locale }) => locale === "de")?.id;
      expect((await site.until("owner", id, "finished")).failures.items).toMatchObject([
        {
          id: entry?.id,
          details: { reason: "translations-failed", locales: ["de"] },
          written: true,
          retryable: false,
          translations: [{ id: german, locale: "de", code: "CONFLICT", details: { reason }, retryable: false }],
        },
      ]);
      expect(await titles(site, note.id)).toEqual(["First", "Neu", "Premier"]);
      expect(await trash(site)).toMatchObject([{ id: german, kind: "translation" }]);
    },
  );

  it("leaves a text alone that somebody wrote in the language before the job was tried again", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 1 } });
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    refuseRun(site, 2, "TRANSIENT");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    expect(await site.until("owner", id, "finished")).toMatchObject({ failed: 1, retryable: 1 });
    await site.answered("updateNote", "owner", { params: { id: note.id }, body: { title: "Neu", locale: "de" } });
    await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(await site.until("owner", id, "finished")).toMatchObject({
      failed: 1,
      retryable: 0,
      failures: {
        items: [
          {
            translations: [
              { locale: "de", details: { reason: "translation-exists", documentId: note.id, locale: "de" } },
            ],
          },
        ],
      },
    });
    expect(await titles(site, note.id)).toEqual(["First", "Neu", "Premier"]);
    expect(await trash(site)).toMatchObject([{ kind: "translation", locale: "de" }]);
  });

  it("leaves the translations in the trash with a document that was refused", async () => {
    const site = await bootSite();
    const note = await addNote(site, ["en", "de"], { slug: "first" });
    const [entry] = await trashed(site, note);
    const holder = await addNote(site, ["en"], { slug: "first" });
    const other = await addNote(site, ["en"]);
    const [second] = await trashed(site, other);
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }, { id: second?.id ?? "" }]);
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 1, failed: 1 });
    expect(job.failures.items).toEqual([
      expect.objectContaining({
        id: entry?.id,
        code: "CONFLICT",
        step: "content.requireRestorable:notes?liveField=status&live=published",
        details: expect.objectContaining({ reason: "unique", existingId: holder.id }) as unknown,
        retryable: false,
      }),
    ]);
    expect(job.failures.items[0]).not.toHaveProperty("written");
    expect(await trash(site)).toMatchObject([{ id: entry?.id, translations: [{ locale: "de" }] }]);
  });

  it("goes on with the translations behind a document whose event failed", async () => {
    const site = await bootSite();
    const note = await addNote(site, ["en", "de"]);
    const [entry] = await trashed(site, note);
    refuseRun(site, 1, "TRANSIENT", "after");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    const job = await site.until("owner", id, "finished");
    expect(job.failures.items).toEqual([
      expect.objectContaining({
        id: entry?.id,
        code: "TRANSIENT",
        step: "test.hook:after",
        written: true,
        retryable: false,
      }),
    ]);
    expect(job.failures.items[0]).not.toHaveProperty("translations");
    expect(await titles(site, note.id)).toEqual(["First", "Erste", null]);
  });

  it("gives a translation up whose every run was lost, and goes on with the next one", async () => {
    const boot = server({ bulk: { maxAttempts: 1 } });
    const first = await boot();
    const note = await addNote(first);
    const [entry] = await trashed(first, note);
    let run = 0;
    const ended = new Promise<void>((resolve) => {
      first.hooks.before = () => {
        run += 1;
        if (run !== 2) return;
        first.kill();
        resolve();
      };
    });
    const { id } = await first.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    await ended;
    await first.stop();
    const second = await boot();
    await second.age();
    const job = await second.until("owner", id, "finished");
    expect(job.failures.items).toMatchObject([
      {
        id: entry?.id,
        details: { reason: "translations-failed", locales: ["de"] },
        retryable: true,
        translations: [{ locale: "de", details: { reason: "run-lost" }, retryable: true }],
      },
    ]);
    expect(job.failures.items[0]?.translations?.[0]).not.toHaveProperty("written");
    expect(await titles(second, note.id)).toEqual(["First", null, "Premier"]);
  });

  it("stops with a right withdrawn behind the document, and goes on with the translations once it is back", async () => {
    const site = await bootSite();
    const ada = await site.addUser("ada", ["editor"]);
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    let runs = 0;
    site.hooks.after = async () => {
      runs += 1;
      if (runs === 1) await site.answered("updateUser", "owner", { params: { id: ada }, body: { roles: ["reader"] } });
    };
    const { id } = await site.start("startRestoreNotes", "ada", [{ id: entry?.id ?? "" }]);
    expect(await site.until("ada", id, "stopped")).toMatchObject({
      failed: 0,
      open: 1,
      stop: { code: "right-withdrawn" },
    });
    await site.answered("updateUser", "owner", { params: { id: ada }, body: { roles: ["editor"] } });
    await site.answered("retryBulkJob", "ada", { params: { id } });
    expect(await site.until("ada", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
    expect(runs).toBe(3);
  });

  it("leaves the translations in the trash as entries of their own when the route names no way for them, and stops a job that was to bring them back", async () => {
    const boot = server();
    const routes = ROUTES.filter(({ kind }) => kind !== "restoreTranslation").map((route) => ({
      ...route,
      translations: undefined,
    }));
    const first = await boot();
    const [one, two] = [await addNote(first), await addNote(first, ["en", "de"])];
    const entries = (await trashed(first, one, two)).map(({ id }) => ({ id }));
    refuseRun(first, 2, "TRANSIENT", "before", 9);
    const { id } = await first.start("startRestoreNotes", "owner", entries.slice(0, 1));
    await expect.poll(async () => (await first.entryRows(id))[0]?.state).toBe("retrying");
    await first.stop();
    const second = await boot({ routes });
    expect(await second.until("owner", id, "stopped")).toMatchObject({ open: 1, stop: { code: "action-gone" } });
    const without = await second.start("startRestoreNotes", "owner", entries.slice(1));
    expect(await second.until("owner", without.id, "finished")).toMatchObject({ done: 1 });
    expect(await titles(second, two.id)).toEqual(["First", null, null]);
    expect((await trash(second)).filter(({ documentId }) => documentId === two.id)).toMatchObject([
      { kind: "translation", locale: "de" },
    ]);
  });

  it("keeps an entry that is not through open when the job is cancelled, and goes on with it later", async () => {
    const site = await bootSite();
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    let cancelled = false;
    let tell: (id: string) => void = () => undefined;
    const started = new Promise<string>((resolve) => {
      tell = resolve;
    });
    site.hooks.after = async () => {
      if (cancelled) return;
      cancelled = true;
      await site.answered("cancelBulkJob", "owner", { params: { id: await started } });
    };
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    tell(id);
    expect(await site.until("owner", id, "cancelled")).toMatchObject({
      done: 0,
      open: 1,
      left: { items: [entry?.id] },
    });
    expect(await titles(site, note.id)).toEqual(["First", null, null]);
    await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
  });
});

describe("restoring a translation somebody took out of a stored document", () => {
  async function withoutGerman(site: Site, added?: { id: string; updatedAt: number }) {
    const note = added ?? (await addNote(site));
    await site.answered("deleteNoteTranslation", "owner", { params: { id: note.id, locale: "de" } });
    const entry = (await trash(site)).find((item) => item.documentId === note.id && item.kind === "translation");
    if (entry === undefined) throw new Error("the trash has no translation");
    return { note, entry };
  }

  it("writes it onto the document as it is by then", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    await site.answered("updateNote", "owner", { params: { id: note.id }, body: { title: "Changed", locale: "en" } });
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry.id, translationOf: note.id }]);
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["Changed", "Erste", "Premier"]);
  });

  it("names what it corrected with the document the translation is part of again", async () => {
    const site = await bootSite();
    const note = await addNote(site);
    expectOk(
      await site.kestrel.contracts
        .get(PERSISTENCE)
        .updateOne("notes", note.id, { [localizedColumn("blocks", "de")]: [{ text: "a\u0000b" }] }),
    );
    const { entry } = await withoutGerman(site, note);
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry.id, translationOf: note.id }]);
    expect((await site.until("owner", id, "finished")).corrected).toEqual({
      items: [
        {
          id: entry.id,
          documentId: note.id,
          _corrected: {
            corrections: [
              { path: "/blocks/0/text", changes: ["control-characters"], removed: ["U+0000"], locale: "de" },
            ],
            total: 1,
          },
        },
      ],
      total: 1,
    });
  });

  const rewrite = (site: Site, id: string) =>
    site.answered("updateNote", "owner", { params: { id }, body: { title: "Neu", locale: "de" } });

  it("leaves a text alone that somebody wrote in the language meanwhile, and the translation in the trash", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    await rewrite(site, note.id);
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry.id, translationOf: note.id }], {
      query: { confirmed: "true" },
    });
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ done: 0, failed: 1, retryable: 0 });
    expect(job.failures.items).toEqual([
      {
        id: entry.id,
        code: "CONFLICT",
        message: expect.stringContaining('"de"') as unknown,
        step: "bulk.expectUntranslated",
        details: { reason: "translation-exists", documentId: note.id, locale: "de" },
        fix: expect.any(String) as unknown,
        retryable: false,
      },
    ]);
    expect(await titles(site, note.id)).toEqual(["First", "Neu", "Premier"]);
    expect(await trash(site)).toMatchObject([{ id: entry.id }]);
  });

  it("leaves a language alone that somebody stored without a text meanwhile", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    await site.answered("updateNote", "owner", { params: { id: note.id }, body: { title: null, locale: "de" } });
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry.id, translationOf: note.id }], {
      query: { confirmed: "true" },
    });
    expect((await site.until("owner", id, "finished")).failures.items).toMatchObject([
      { id: entry.id, code: "CONFLICT", details: { reason: "translation-exists", documentId: note.id, locale: "de" } },
    ]);
    expect(await titles(site, note.id)).toEqual(["First", null, "Premier"]);
  });

  it("compares the version it is sent, as the single action does", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    const read = Number((await site.note(note.id, "en"))?.updatedAt);
    await site.answered("updateNote", "owner", { params: { id: note.id }, body: { title: "Changed", locale: "en" } });
    const single = await site.run("restoreNoteTranslation", "owner", {
      params: { entry: entry.id },
      query: { expectedUpdatedAt: String(read) },
    });
    expect(single).toMatchObject({ status: 409, details: { reason: "stale" } });
    const stale = await site.start("startRestoreNotes", "owner", [
      { id: entry.id, translationOf: note.id, updatedAt: read },
    ]);
    const { failures } = await site.until("owner", stale.id, "finished");
    expect(failures.items).toEqual([
      expect.objectContaining({ id: entry.id, code: "CONFLICT", details: single.details, retryable: false }),
    ]);
    expect(await titles(site, note.id)).toEqual(["Changed", null, "Premier"]);
    const current = await site.start("startRestoreNotes", "owner", [
      { id: entry.id, translationOf: note.id, updatedAt: Number((await site.note(note.id, "en"))?.updatedAt) },
    ]);
    expect(await site.until("owner", current.id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["Changed", "Erste", "Premier"]);
  });

  it.each([
    ["every entry", [true, true]],
    ["the second entry alone", [false, true]],
  ])(
    "brings two translations of one document back with the version it was read in at %s, and refuses the second behind a change of somebody else",
    async (_label, sent) => {
      const site = await bootSite();
      const removed = async () => {
        const { note, entry } = await withoutGerman(site);
        await site.answered("deleteNoteTranslation", "owner", { params: { id: note.id, locale: "fr" } });
        const french = (await trash(site)).find((item) => item.documentId === note.id && item.locale === "fr");
        const updatedAt = Number((await site.note(note.id, "en"))?.updatedAt);
        return {
          note,
          entries: [entry.id, french?.id ?? ""].map((id, index) => ({
            id,
            translationOf: note.id,
            ...(sent[index] === true ? { updatedAt } : {}),
          })),
        };
      };
      const alone = await removed();
      const { id } = await site.start("startRestoreNotes", "owner", alone.entries);
      expect(await site.until("owner", id, "finished")).toMatchObject({ done: 2, failed: 0 });
      expect(await titles(site, alone.note.id)).toEqual(["First", "Erste", "Premier"]);
      const shared = await removed();
      let runs = 0;
      site.hooks.after = async () => {
        runs += 1;
        if (runs === 1)
          await site.answered("updateNote", "owner", {
            params: { id: shared.note.id },
            body: { title: "Changed", locale: "en" },
          });
      };
      const other = await site.start("startRestoreNotes", "owner", shared.entries);
      expect((await site.until("owner", other.id, "finished")).failures.items).toMatchObject([
        { id: shared.entries[1]?.id, details: { reason: "stale" } },
      ]);
      expect(await titles(site, shared.note.id)).toEqual(["Changed", "Erste", null]);
    },
  );

  it("fails for a document that is gone, and brings it back behind one the same job restores", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    const [document] = await trashed(site, note);
    const translation = { id: entry.id, translationOf: note.id };
    const alone = await site.start("startRestoreNotes", "owner", [translation]);
    expect((await site.until("owner", alone.id, "finished")).failures.items).toEqual([
      {
        id: entry.id,
        code: "NOT_FOUND",
        message: expect.stringContaining(note.id) as unknown,
        details: { reason: "document-gone", documentId: note.id },
        fix: expect.any(String) as unknown,
        retryable: true,
      },
    ]);
    const both = await site.start("startRestoreNotes", "owner", [translation, { id: document?.id ?? "" }]);
    expect(await site.until("owner", both.id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
  });

  it("fails as the single action does when it is refused", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    refuseRun(site, 1, "VALIDATION");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry.id, translationOf: note.id }]);
    expect((await site.until("owner", id, "finished")).failures.items).toEqual([
      {
        id: entry.id,
        code: "VALIDATION",
        message: "the test refuses this run",
        step: "test.hook:before",
        retryable: false,
      },
    ]);
  });

  it("is not booted without a module that knows the documents", async () => {
    const config = configSchema.parse({
      routes: ROUTES.filter(({ kind }) => kind === "restore" || kind === "restoreTranslation"),
    });
    const events = { emit: async () => undefined, on: () => () => undefined };
    await expect(createBulkDefault(config, { db: createFakePersistence(), events })).rejects.toThrow(
      /the route bulkRestoreNoteTranslation .*no content@1 provider/,
    );
  });

  it("is refused by an action that restores no translations", async () => {
    const site = await bootSite();
    const { note } = await withoutGerman(site);
    expect(
      await site.run("startDeleteNotes", "owner", {
        body: { requestKey: "key", selection: { kind: "entries", entries: [{ ...note, translationOf: note.id }] } },
      }),
    ).toMatchObject({ status: 400, details: { reason: "translation-not-taken", id: note.id } });
  });
});

describe("a live document in the trash", () => {
  it("comes back only when the request says it may come back live", async () => {
    const site = await bootSite();
    const note = await addNote(site, ["en", "de"], { status: "published" });
    const [entry] = await trashed(site, note);
    const entries = [{ id: entry?.id ?? "" }];
    const refused = await site.start("startRestoreNotes", "owner", entries);
    expect((await site.until("owner", refused.id, "finished")).failures.items).toMatchObject([
      { code: "CONFLICT", details: { reason: "confirm" }, retryable: false },
    ]);
    const confirmed = await site.start("startRestoreNotes", "owner", entries, { query: { confirmed: "true" } });
    expect(await site.until("owner", confirmed.id, "finished")).toMatchObject({ done: 1 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", null]);
  });
});

describe("taking a bulk delete back", () => {
  it("names a document by its own id when it cannot come back, such as one that left the trash", async () => {
    const site = await bootSite();
    const notes = [await addNote(site, ["en"]), await addNote(site, ["en"])];
    const deleted = await site.start("startDeleteNotes", "owner", notes);
    await site.until("owner", deleted.id, "finished");
    await site.answered("restoreNote", "owner", { params: { entry: (await entryOf(site, notes[0]?.id ?? "")).id } });
    const id = await undone(site, deleted.id);
    expect((await site.until("owner", id, "finished")).failures.items).toMatchObject([
      { id: notes[0]?.id, code: "NOT_FOUND", step: "content.loadTrash:notes?kind=document", retryable: false },
    ]);
    expect(await titles(site, notes[1]?.id ?? "")).toEqual(["First", null, null]);
  });

  it("answers the same job to a repeated request, also when the delete is gone by then", async () => {
    const site = await bootSite();
    const deleted = await site.start("startDeleteNotes", "owner", [await addNote(site, ["en"])]);
    await site.until("owner", deleted.id, "finished");
    const id = await undone(site, deleted.id);
    await site.answered("removeBulkJob", "owner", { params: { id: deleted.id } });
    expect(await undo(site, deleted.id)).toMatchObject({ status: 200, result: { id } });
  });

  it("works as long as the delete job is kept, and says that it is gone once it expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const site = await bootSite({ bulk: { retentionDays: 1 } });
    const notes = [await addNote(site, ["en", "de"]), await addNote(site, ["en"])];
    const jobs: string[] = [];
    for (const note of notes) {
      const { id } = await site.start("startDeleteNotes", "owner", [note]);
      jobs.push((await site.until("owner", id, "finished")).id);
    }
    const [first = "", second = ""] = jobs;
    vi.setSystemTime(Date.now() + 86_300_000);
    await site.advance();
    expect(await site.until("owner", await undone(site, first), "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, notes[0]?.id ?? "")).toEqual(["First", "Erste", null]);
    vi.setSystemTime(Date.now() + 200_000);
    await site.advance();
    expect((await site.jobRows()).map(({ id }) => id)).not.toContain(second);
    expect(await undo(site, second)).toMatchObject({ status: 400, details: { reason: "job-gone" } });
    expect((await trash(site)).map(({ documentId }) => documentId)).toEqual([notes[1]?.id]);
  });

  it("says that the delete job is gone when it is removed while it is read", async () => {
    const db = createFakePersistence();
    const routes = [
      { pipeline: "bulkDeletePage", source: "deletePage", kind: "delete" as const, collection: "pages" },
      { pipeline: "bulkRestorePage", source: "restorePage", kind: "restore" as const, collection: "pages" },
    ];
    const { control } = await createBulkDefault(configSchema.parse({ routes }), {
      db,
      events: { emit: async () => undefined, on: () => () => undefined },
      localStart: true,
    });
    const { id } = expectOk(
      await control.start(
        "ada",
        { pipeline: "bulkDeletePage", action: "delete", set: {} },
        { requestKey: "delete", selection: { kind: "entries", entries: [{ id: "one", updatedAt: 1 }] } },
      ),
    );
    expectOk(await db.updateMany(JOBS, { id }, { phase: "finished", slot: null }));
    expectOk(await db.updateMany(ENTRIES, { jobId: id }, { state: "done", written: true }));
    const findOne = db.findOne.bind(db);
    db.findOne = async (collection, filter) => {
      const found = await findOne(collection, filter);
      db.findOne = findOne;
      expectOk(await control.remove(id, "ada"));
      return boundaryCast(found, "host");
    };
    const undo = await control.start(
      "ada",
      { pipeline: "bulkRestorePage", action: "restore", set: {} },
      { requestKey: "undo", selection: { kind: "job", job: id } },
    );
    expect(undo).toMatchObject({ ok: false, error: { details: { reason: "job-gone" } } });
  });

  it("is refused with entries named beside the job, or a job beside the entries", async () => {
    const site = await bootSite();
    const notes = [await addNote(site, ["en"]), await addNote(site, ["en"])];
    const deleted = await site.start("startDeleteNotes", "owner", notes);
    await site.until("owner", deleted.id, "finished");
    const entries = [{ id: (await entryOf(site, notes[0]?.id ?? "")).id }];
    for (const selection of [
      { kind: "job", job: deleted.id, entries },
      { kind: "job", job: deleted.id, entries: [] },
      { kind: "entries", job: deleted.id, entries },
    ]) {
      expect(await site.run("startRestoreNotes", "owner", { body: { requestKey: "both", selection } })).toMatchObject({
        status: 400,
        details: { reason: "selection-mixed" },
      });
    }
    expect(await trash(site)).toHaveLength(2);
  });

  it("is refused for a job it cannot take back, with a reason for each cause", async () => {
    const site = await bootSite();
    await site.addUser("ada", ["admin"]);
    const refusal = async (job: string | undefined) => {
      const { status, details } = await site.run("startRestoreNotes", "owner", {
        body: { requestKey: `refused ${job ?? ""}`, selection: { kind: "job", ...(job === undefined ? {} : { job }) } },
      });
      return [status, details?.reason];
    };
    const page = await site.start("startDeletePages", "owner", await site.addPages(["One"]));
    await site.until("owner", page.id, "finished");
    const foreign = await site.start("startDeleteNotes", "ada", [await addNote(site, ["en"])]);
    await site.until("ada", foreign.id, "finished");
    const parent = await addNote(site, ["en"]);
    await addNote(site, ["en"], { parent: parent.id });
    const nothing = await site.start("startDeleteNotes", "owner", [parent]);
    await site.until("owner", nothing.id, "finished");
    expect(await refusal(undefined)).toEqual([400, "job-gone"]);
    expect(await refusal("unknown")).toEqual([400, "job-gone"]);
    expect(await refusal(foreign.id)).toEqual([400, "job-gone"]);
    expect(await refusal(page.id)).toEqual([400, "job-not-reversible"]);
    expect(await refusal(nothing.id)).toEqual([400, "no-entries"]);
    const resting = await bootSite({ localStart: true });
    const waiting = await resting.start("startDeleteNotes", "owner", [await addNote(resting, ["en"])]);
    expect(await undo(resting, waiting.id)).toMatchObject({
      status: 409,
      details: { reason: "under-way", state: "running" },
    });
    expect(
      await site.run("startDeleteNotes", "owner", {
        body: { requestKey: "wrong way", selection: { kind: "job", job: nothing.id } },
      }),
    ).toMatchObject({ status: 400, details: { reason: "selection-kind", kind: "job" } });
  });
});

describe("the places the runs of one entry answered", () => {
  const answered = (locale: string, count: number) => ({
    locale,
    gaps: [{ locale, paths: Array.from({ length: count }, (_, n) => `/blocks/${n}`), total: count }],
    total: count,
  });

  it("are kept per language, as many paths as a corrected value has places, and all of them counted", () => {
    const merged = gapsWith(gapsWith(null, answered("en", CORRECTIONS_LIMIT - 1)), answered("de", 3));
    expect(merged?.gaps.map(({ locale, paths, total }) => [locale, paths.length, total])).toEqual([
      ["en", CORRECTIONS_LIMIT - 1, CORRECTIONS_LIMIT - 1],
      ["de", 1, 3],
    ]);
    expect(merged?.total).toBe(CORRECTIONS_LIMIT + 2);
  });

  it("stay as they are for a run that answered none", () => {
    expect(gapsWith(null, undefined)).toBeNull();
    expect(gapsWith(gapsWith(null, answered("en", 1)), undefined)?.total).toBe(1);
  });
});

describe("the undeclared parts the runs of one entry answered", () => {
  const answered = (locale: string, count: number) => ({
    locale,
    places: Array.from({ length: count }, (_, n) => ({ path: `/blocks/${n}`, kind: "type", name: "gone" })),
    total: count,
  });

  it("are kept with the language of each, as many as one restore names, and all of them counted", () => {
    const merged = undeclaredWith(undeclaredWith(null, answered("en", GAP_LIMIT - 1)), answered("de", 3));
    expect(merged?.places).toHaveLength(GAP_LIMIT);
    expect(merged?.places.at(-1)).toEqual({ locale: "de", path: "/blocks/0", kind: "type", name: "gone" });
    expect(merged?.total).toBe(GAP_LIMIT + 2);
  });

  it("stay as they are for a run that answered none, and carry no language where the collection has none", () => {
    expect(undeclaredWith(null, undefined)).toBeNull();
    expect(undeclaredWith(undeclaredWith(null, answered("en", 1)), undefined)?.total).toBe(1);
    expect(
      undeclaredWith(null, { places: [{ path: "/a", kind: "member", name: "a" }, { path: 1 }], total: 1 }),
    ).toEqual({ places: [{ path: "/a", kind: "member", name: "a" }], total: 1 });
  });
});

it("the choices the runs of one entry answered as replaced are kept with the language of each, and stay for a run that answered none", () => {
  const choice = (locale: string) => ({ locale, path: "/status", value: "finished", written: "draft" });
  expect(replacedWith(null, undefined)).toBeNull();
  expect(
    replacedWith(replacedWith(replacedWith(null, [choice("en")]), undefined), [choice("de"), { path: "/status" }]),
  ).toEqual([choice("en"), choice("de")]);
});
