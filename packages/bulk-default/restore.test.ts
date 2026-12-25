import { afterEach, describe, expect, it } from "vitest";
import { failure } from "@michaelthielemann/kestrel/errors";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { configSchema } from "./config.ts";
import { createBulkDefault } from "./impl.ts";
import { bootSite, ROUTES, server, stopSites, type Site } from "./__fixtures__/site.ts";

afterEach(stopSites);

const TITLES: Readonly<Record<string, string>> = { en: "First", de: "Erste", fr: "Premier" };

interface TrashItem {
  id: string;
  documentId: string;
  kind: string;
  locale: string | null;
  translations: Array<{ id: string; locale: string }>;
}

async function addNote(site: Site, locales: readonly string[] = ["en", "de", "fr"], fields: Record<string, unknown> = {}): Promise<{ id: string; updatedAt: number }> {
  const [first = "en", ...others] = locales;
  const { id } = await site.answered("createNote", "owner", { body: { title: TITLES[first], status: "draft", ...fields, locale: first } });
  let { updatedAt } = await site.answered("updateNote", "owner", { params: { id: String(id) }, body: { title: TITLES[first], locale: first } });
  for (const locale of others) ({ updatedAt } = await site.answered("updateNote", "owner", { params: { id: String(id) }, body: { title: TITLES[locale], locale } }));
  return { id: String(id), updatedAt: Number(updatedAt) };
}

const trash = async (site: Site): Promise<TrashItem[]> => (await site.answered<{ items: TrashItem[] }>("listNotesTrash", "owner")).items;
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

const raised = async (site: Site): Promise<string[]> => (await site.audited()).filter((entry) => entry.startsWith("note.restored") || entry.startsWith("note.updated"));

function refuseRun(site: Site, which: number, code: "VALIDATION" | "TRANSIENT", moment: "before" | "after" = "before", times = 1): void {
  let run = 0;
  site.hooks[moment] = () => {
    run += 1;
    return run >= which && run < which + times ? failure(code, "the test refuses this run") : undefined;
  };
}

const undo = (site: Site, job: string) => site.run("startRestoreNotes", "owner", { body: { requestKey: `undo ${job}`, selection: { kind: "job", job } } });
const undone = async (site: Site, job: string): Promise<string> => {
  const { status, result, error } = await undo(site, job);
  expect(status, error).toBe(200);
  return isRecord(result) ? String(result.id) : "";
};

describe.each(["direct", "queue"] as const)("a bulk job that restores entries from the trash with events-%s", (delivery) => {
  it("brings each document and its translations back as the single action does", async () => {
    const site = await bootSite({ delivery });
    const single = await addNote(site);
    const [alone] = await trashed(site, single);
    const { updatedAt } = await site.answered("restoreNote", "owner", { params: { entry: alone?.id ?? "" } });
    let version = Number(updatedAt);
    for (const { id } of [...(alone?.translations ?? [])].sort((a, b) => a.locale.localeCompare(b.locale))) {
      version = Number((await site.answered("restoreNoteTranslation", "owner", { params: { entry: id }, query: { expectedUpdatedAt: String(version) } })).updatedAt);
    }
    await expect.poll(() => raised(site)).toEqual([`note.restored ${single.id}`, `note.updated ${single.id}`, `note.updated ${single.id}`]);

    const notes = [await addNote(site), await addNote(site, ["de"])];
    const entries = await trashed(site, ...notes);
    const since = (await raised(site)).length;
    const { id } = await site.start("startRestoreNotes", "owner", entries.map((entry) => ({ id: entry.id })));
    const job = await site.until("owner", id, "finished");
    expect(job).toMatchObject({ action: "restore", collection: "notes", total: 2, done: 2, failed: 0, open: 0 });
    expect(await titles(site, notes[0]?.id ?? "")).toEqual(await titles(site, single.id));
    expect(await titles(site, notes[1]?.id ?? "")).toEqual([null, "Erste", null]);
    expect(await trash(site)).toEqual([]);
    await expect.poll(async () => (await raised(site)).slice(since).sort()).toEqual([`note.restored ${notes[0]?.id ?? ""}`, `note.restored ${notes[1]?.id ?? ""}`, `note.updated ${notes[0]?.id ?? ""}`, `note.updated ${notes[0]?.id ?? ""}`].sort());
  });

  it("brings nothing back twice when the process ends, whichever run is under way", async () => {
    for (const [run, moment] of [[1, "before"], [1, "after"], [2, "before"], [2, "after"], [3, "after"]] as const) {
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
      const unsure = { reason: "written-before-lost-outcome", steps: [run === 1 ? "events.emit:note.restored" : "events.emit:note.updated"] };
      const lost = moment === "before" ? [] : [run === 1 ? expect.objectContaining({ id: entry?.id, details: unsure, written: true, retryable: false }) : expect.objectContaining({ id: entry?.id, details: { reason: "translations-failed", locales: [run === 2 ? "de" : "fr"] }, translations: [expect.objectContaining({ locale: run === 2 ? "de" : "fr", details: unsure, written: true, retryable: false })] })];
      expect(job.failures.items, `${run} ${moment}`).toEqual(lost);
      expect(await titles(second, note.id)).toEqual(["First", "Erste", "Premier"]);
      expect(await trash(second)).toEqual([]);
      await expect.poll(async () => (await raised(second)).length, { message: `${run} ${moment}` }).toBe(moment === "before" ? 3 : 2);
      await second.stop();
    }
  });

  it("brings documents that refer to each other back whatever order they were selected in", async () => {
    const site = await bootSite({ delivery });
    const family = [await addNote(site)];
    for (const locales of [["en", "de"], ["en"], ["de", "fr"]]) family.unshift(await addNote(site, locales, { parent: family[0]?.id }));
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
});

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
        translations: [{ id: german, locale: "de", code: "VALIDATION", message: "the test refuses this run", step: "test.hook:before", retryable: false }],
      },
    ]);
    expect(await titles(site, note.id)).toEqual(["First", null, "Premier"]);
    expect(await trash(site)).toMatchObject([{ id: german, kind: "translation" }]);
  });

  it("goes on with those alone when it is tried again", async () => {
    const site = await bootSite({ bulk: { maxAttempts: 1 } });
    const note = await addNote(site);
    const [entry] = await trashed(site, note);
    refuseRun(site, 2, "TRANSIENT");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry?.id ?? "" }]);
    expect(await site.until("owner", id, "finished")).toMatchObject({ failed: 1, retryable: 1, failures: { items: [{ retryable: true, translations: [{ locale: "de", retryable: true }] }] } });
    const known = (await raised(site)).length;
    await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
    await expect.poll(async () => (await raised(site)).slice(known)).toEqual([`note.updated ${note.id}`]);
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
    expect(job.failures.items).toEqual([expect.objectContaining({ id: entry?.id, code: "CONFLICT", step: "content.requireRestorable:notes?liveField=status&live=published", details: expect.objectContaining({ reason: "unique", existingId: holder.id }) as unknown, retryable: false })]);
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
    expect(job.failures.items).toEqual([expect.objectContaining({ id: entry?.id, code: "TRANSIENT", step: "test.hook:after", written: true, retryable: false })]);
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
    expect(job.failures.items).toMatchObject([{ id: entry?.id, details: { reason: "translations-failed", locales: ["de"] }, retryable: true, translations: [{ locale: "de", details: { reason: "run-lost" }, retryable: true }] }]);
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
    expect(await site.until("ada", id, "stopped")).toMatchObject({ failed: 0, open: 1, stop: { code: "right-withdrawn" } });
    await site.answered("updateUser", "owner", { params: { id: ada }, body: { roles: ["editor"] } });
    await site.answered("retryBulkJob", "ada", { params: { id } });
    expect(await site.until("ada", id, "finished")).toMatchObject({ done: 1, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
    expect(runs).toBe(3);
  });

  it("leaves the translations in the trash as entries of their own when the route names no way for them, and stops a job that was to bring them back", async () => {
    const boot = server();
    const routes = ROUTES.filter(({ kind }) => kind !== "restoreTranslation").map((route) => ({ ...route, translations: undefined }));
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
    expect((await trash(second)).filter(({ documentId }) => documentId === two.id)).toMatchObject([{ kind: "translation", locale: "de" }]);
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
    expect(await site.until("owner", id, "cancelled")).toMatchObject({ done: 0, open: 1, left: { items: [entry?.id] } });
    expect(await titles(site, note.id)).toEqual(["First", null, null]);
    await site.answered("retryBulkJob", "owner", { params: { id } });
    expect(await site.until("owner", id, "finished")).toMatchObject({ done: 1 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
  });
});

describe("restoring a translation somebody took out of a stored document", () => {
  async function withoutGerman(site: Site) {
    const note = await addNote(site);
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

  it("fails for a document that is gone, and brings it back behind one the same job restores", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    const [document] = await trashed(site, note);
    const translation = { id: entry.id, translationOf: note.id };
    const alone = await site.start("startRestoreNotes", "owner", [translation]);
    expect((await site.until("owner", alone.id, "finished")).failures.items).toEqual([{ id: entry.id, code: "NOT_FOUND", message: expect.stringContaining(note.id) as unknown, details: { reason: "document-gone", documentId: note.id }, fix: expect.any(String) as unknown, retryable: true }]);
    const both = await site.start("startRestoreNotes", "owner", [translation, { id: document?.id ?? "" }]);
    expect(await site.until("owner", both.id, "finished")).toMatchObject({ done: 2, failed: 0 });
    expect(await titles(site, note.id)).toEqual(["First", "Erste", "Premier"]);
  });

  it("fails as the single action does when it is refused", async () => {
    const site = await bootSite();
    const { note, entry } = await withoutGerman(site);
    refuseRun(site, 1, "VALIDATION");
    const { id } = await site.start("startRestoreNotes", "owner", [{ id: entry.id, translationOf: note.id }]);
    expect((await site.until("owner", id, "finished")).failures.items).toEqual([{ id: entry.id, code: "VALIDATION", message: "the test refuses this run", step: "test.hook:before", retryable: false }]);
  });

  it("is not booted without a module that knows the documents", async () => {
    const config = configSchema.parse({ routes: ROUTES.filter(({ kind }) => kind === "restore" || kind === "restoreTranslation") });
    const events = { emit: async () => undefined, on: () => () => undefined };
    await expect(createBulkDefault(config, { db: createFakePersistence(), events })).rejects.toThrow(/the route bulkRestoreNoteTranslation .*no content@1 provider/);
  });

  it("is refused by an action that restores no translations", async () => {
    const site = await bootSite();
    const { note } = await withoutGerman(site);
    expect(await site.run("startDeleteNotes", "owner", { body: { requestKey: "key", selection: { kind: "entries", entries: [{ ...note, translationOf: note.id }] } } })).toMatchObject({ status: 400, details: { reason: "translation-not-taken", id: note.id } });
  });
});

describe("a live document in the trash", () => {
  it("comes back only when the request says it may come back live", async () => {
    const site = await bootSite();
    const note = await addNote(site, ["en", "de"], { status: "published" });
    const [entry] = await trashed(site, note);
    const entries = [{ id: entry?.id ?? "" }];
    const refused = await site.start("startRestoreNotes", "owner", entries);
    expect((await site.until("owner", refused.id, "finished")).failures.items).toMatchObject([{ code: "CONFLICT", details: { reason: "confirm" }, retryable: false }]);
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
    expect((await site.until("owner", id, "finished")).failures.items).toMatchObject([{ id: notes[0]?.id, code: "NOT_FOUND", step: "content.loadTrash:notes?kind=document", retryable: false }]);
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

  it("is refused for a job it cannot take back, with a reason for each cause", async () => {
    const site = await bootSite();
    await site.addUser("ada", ["admin"]);
    const refusal = async (job: string | undefined) => {
      const { status, details } = await site.run("startRestoreNotes", "owner", { body: { requestKey: `refused ${job ?? ""}`, selection: { kind: "job", ...(job === undefined ? {} : { job }) } } });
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
    expect(await undo(resting, waiting.id)).toMatchObject({ status: 409, details: { reason: "under-way", state: "running" } });
    expect(await site.run("startDeleteNotes", "owner", { body: { requestKey: "wrong way", selection: { kind: "job", job: nothing.id } } })).toMatchObject({ status: 400, details: { reason: "selection-kind", kind: "job" } });
  });
});
