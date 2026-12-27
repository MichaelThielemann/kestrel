import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { configSchema } from "./config.ts";
import { createControl } from "./control.ts";
import { createExporter, type ExportRequest } from "./exports.ts";
import { ENTRIES, ENTRIES_SCHEMA, JOBS, JOBS_SCHEMA, type EntryRow, type JobRow } from "./store.ts";

const CHUNK = 10;
const COUNT = 35;
const MODEL: ContentModel = {
  locales: ["de", "en"],
  defaultLocale: "de",
  types: {
    notes: { kind: "multi", fields: { title: { type: "text", required: true, localized: true }, hidden: "boolean" } },
  },
};
const config = configSchema.parse({
  exports: [
    { pipeline: "exportNotes", read: "listNotes", area: "content", collection: "notes" },
    { pipeline: "exportMedia", read: "listMedia", area: "media" },
    { pipeline: "exportUsers", read: "listUsers", area: "users" },
  ],
  stuckAfterSeconds: 60,
});

type Page = { items: Record<string, unknown>[]; total: number };
type Read = (query: { limit: number; offset: number; locale: string | undefined }) => Promise<Page> | Page;

async function exporting(request: ExportRequest, chunk = CHUNK) {
  const db = createFakePersistence();
  expectOk(await db.ensureCollection(JOBS, JOBS_SCHEMA));
  expectOk(await db.ensureCollection(ENTRIES, ENTRIES_SCHEMA));
  const content = await createContentDefault(MODEL, createFakePersistence());
  const media = createFakeMedia();
  const raised: Array<{ name: string; data: Record<string, unknown> }> = [];
  const events: Events = {
    emit: async (name, data) => void (name.endsWith(".scheduled") && raised.push({ name, data })),
    on: () => () => undefined,
  };
  const warned: Array<Record<string, unknown>> = [];
  const logger: Logger = { step() {}, info() {}, error() {}, warn: (_message, data) => void warned.push(data ?? {}) };
  const exporter = createExporter(
    config,
    { db, blobs: createFakeBlobstore(), events, content, media, logger, now: Date.now },
    { chunkOf: () => chunk, kestrelVersion: () => "0.0.0" },
  );

  const run = async (read: Read, change: (reads: number) => unknown = () => undefined) => {
    const { id } = expectOk(await exporter.start("u", request));
    let reads = 0;
    for (; reads < 200; reads += 1) {
      await exporter.idle();
      expectOk(await exporter.advance());
      const event = raised.shift();
      if (event === undefined) break;
      const loaded = expectOk(
        await exporter.load(
          event.name.split(".")[1] ?? "",
          { kind: "event", name: event.name },
          event.data,
          `run-${reads}`,
        ),
      );
      if ("skipped" in loaded) throw new Error(`the chunk was skipped: ${loaded.skipped}`);
      const { limit, offset, locale } = loaded.query;
      expectOk(
        await exporter.append(`run-${reads}`, await read({ limit: Number(limit), offset: Number(offset), locale })),
      );
      await change(reads + 1);
    }
    const job = expectOk(await db.findOne<JobRow>(JOBS, { id }));
    const members = job?.phase === "finished" ? unzipSync(expectOk(await exporter.download(id, "u", 0)).data) : {};
    const failed = async () =>
      expectOk(
        await db.findMany<EntryRow>(ENTRIES, { jobId: id, outcome: "failed" }, { sort: { n: "asc" } }),
      ).items.map(({ area, sourceId, failure }) => ({ area, sourceId, failure }));
    const entries = (member: string) =>
      strFromU8(members[member] ?? new Uint8Array())
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => boundaryCast<{ id: string; locales?: Record<string, unknown> }>(JSON.parse(line), "json"));
    const missing = (member: string, wanted: readonly string[]): string[] => {
      const ids = entries(member).map((entry) => entry.id);
      expect(new Set(ids).size).toBe(ids.length);
      return wanted.filter((wantedId) => !ids.includes(wantedId));
    };
    return { job, reads, entries, missing, failed: await failed() };
  };
  return { db, content, media, run, warned };
}

const titleOf = (n: number): string => `m-${String(n).padStart(3, "0")}`;

type Sort = Record<string, "asc" | "desc">;

async function notes(
  sort: Sort = { title: "asc" },
  isShown: (note: Record<string, unknown>) => boolean = () => true,
  locales = ["de"],
) {
  const on = await exporting({ content: ["notes"], locales });
  const { content } = on;
  const create = async (title: string): Promise<string> =>
    expectOk(await content.create("notes", { title }, { locale: "de" })).id;
  const ids: string[] = [];
  for (let n = 0; n < COUNT; n++) ids.push(await create(titleOf(n)));
  const read: Read = async ({ limit, offset, locale }) => {
    const page = expectOk(
      await content.list("notes", {}, { limit, offset, sort, ...(locale === undefined ? {} : { locale }) }),
    );
    return { items: page.items.filter(isShown), total: page.total };
  };
  const rename = async (id: string | undefined, title: string) =>
    expectOk(await content.update("notes", id ?? "", { title }, { locale: "de" }));
  const remove = async (id: string | undefined) => expectOk(await content.remove("notes", id ?? ""));
  const stored = async (): Promise<string[]> =>
    expectOk(await content.list("notes"))
      .items.filter(isShown)
      .map(({ id }) => id);
  return { ...on, ids, create, read, rename, remove, stored };
}

const once = (at: number, change: () => Promise<unknown>) => async (reads: number) =>
  reads === at ? change() : undefined;
const NOTES = "content/notes.jsonl";
const QUIETER = "export again when fewer entries are being created, changed or deleted";
const past = () => new Promise((resolve) => setTimeout(resolve, 2));

describe("transfer/default: an export of entries that change while it reads them", () => {
  it("reads entries nobody changes once", async () => {
    const on = await notes();
    await past();
    const { job, reads, missing } = await on.run(on.read);
    expect(job).toMatchObject({ phase: "finished", failure: null });
    expect(missing(NOTES, on.ids)).toEqual([]);
    expect(reads).toBe(4);
  });

  it("reads media nobody changes once", async () => {
    const on = await exporting({ media: true, locales: ["de"] });
    const files = Array.from({ length: COUNT }, (_, n) =>
      on.media.add({ filename: `${n}.txt`, contentType: "text/plain", data: new Uint8Array([n]) }),
    );
    const { job, reads, missing } = await on.run(({ limit, offset }) => ({
      items: files.slice(offset, offset + limit).map((file) => ({ ...file, provenance: null })),
      total: files.length,
    }));
    expect(job).toMatchObject({ phase: "finished", failure: null });
    expect(
      missing(
        "media.jsonl",
        files.map(({ id }) => id),
      ),
    ).toEqual([]);
    expect(reads).toBe(4);
  });

  it("reads what fits into one chunk once", async () => {
    const on = await exporting({ users: true });
    const users = [{ id: "00000001-0000-4000-8000-000000000000", username: "user-1", roles: [], active: true }];
    const { job, reads } = await on.run(
      () => ({ items: users, total: 1 }),
      () => void users.pop(),
    );
    expect(job).toMatchObject({ phase: "finished" });
    expect(reads).toBe(1);
  });

  it("reads a member again whose first chunks were read without noting what the store held", async () => {
    const on = await notes();
    await past();
    const { job, reads, missing } = await on.run(
      on.read,
      once(3, async () => {
        const running = expectOk(await on.db.findOne<JobRow>(JOBS, { phase: "exporting" }));
        expectOk(await on.db.updateMany(JOBS, { id: running?.id ?? "" }, { plan: { ...running?.plan, round: null } }));
      }),
    );
    expect(job).toMatchObject({ phase: "finished" });
    expect(missing(NOTES, on.ids)).toEqual([]);
    expect(reads).toBe(8);
  });

  it("holds every medium when one that was read is removed and another becomes ready", async () => {
    const on = await exporting({ media: true, locales: ["de"] });
    const files = Array.from({ length: COUNT }, (_, n) =>
      on.media.add({ filename: `${n}.txt`, contentType: "text/plain", data: new Uint8Array([n]) }),
    );
    const read: Read = ({ limit, offset }) => ({
      items: files.slice(offset, offset + limit).map((file) => ({ ...file, provenance: null })),
      total: files.length,
    });
    const { job, missing } = await on.run(
      read,
      once(1, async () => {
        for (const { id } of files.splice(0, 1)) on.media.remove(id);
        files.push(on.media.add({ filename: "late.txt", contentType: "text/plain", data: new Uint8Array([99]) }));
      }),
    );
    expect(job).toMatchObject({ phase: "finished" });
    expect(
      missing(
        "media.jsonl",
        files.map(({ id }) => id),
      ),
    ).toEqual([]);
  });

  it("holds every medium out of more than a thousand", async () => {
    const on = await exporting({ media: true, locales: ["de"] }, 500);
    const files = Array.from({ length: 1100 }, (_, n) =>
      on.media.add({
        id: `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
        filename: `${n}.txt`,
        contentType: "text/plain",
        data: new Uint8Array([1]),
      }),
    );
    const { job, reads, missing } = await on.run(
      ({ limit, offset }) => ({
        items: files.slice(offset, offset + limit).map((file) => ({ ...file, provenance: null })),
        total: files.length,
      }),
      once(1, async () => {
        for (const { id } of files.splice(0, 1)) on.media.remove(id);
      }),
    );
    expect(job).toMatchObject({ phase: "finished" });
    expect(
      missing(
        "media.jsonl",
        files.map(({ id }) => id),
      ),
    ).toEqual([]);
    expect(reads).toBe(6);
  });

  it.each([3, COUNT])(
    "reads a medium again that was not there for a moment when its file was to be read, out of %i",
    async (count) => {
      const on = await exporting({ media: true, locales: ["de"] });
      const files = Array.from({ length: count }, (_, n) =>
        on.media.add({ filename: `${n}.txt`, contentType: "text/plain", data: new Uint8Array([n]) }),
      );
      const load = on.media.load.bind(on.media);
      const file = on.media.file.bind(on.media);
      const away = files[1]?.id;
      on.media.load = async (id) => (id === away ? ok(null) : load(id));
      on.media.file = async (id) => (id === away ? ok(null) : file(id));
      const { job, missing } = await on.run(
        ({ limit, offset }) => ({
          items: files.slice(offset, offset + limit).map((item) => ({ ...item, provenance: null })),
          total: files.length,
        }),
        once(1, async () => Object.assign(on.media, { load, file })),
      );
      expect(job).toMatchObject({ phase: "finished" });
      expect(
        missing(
          "media.jsonl",
          files.map(({ id }) => id),
        ),
      ).toEqual([]);
    },
  );

  it("holds every user when one who was read is deleted and another is created", async () => {
    const on = await exporting({ users: true });
    const userOf = (n: number) => ({
      id: `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`,
      username: `user-${n}`,
      roles: [],
      active: true,
    });
    const users = Array.from({ length: COUNT }, (_, n) => userOf(n));
    const { job, missing } = await on.run(
      ({ limit, offset }) => ({ items: users.slice(offset, offset + limit), total: users.length }),
      once(1, async () => {
        users.splice(0, 1);
        users.push(userOf(COUNT));
      }),
    );
    expect(job).toMatchObject({ phase: "finished" });
    expect(
      missing(
        "users.jsonl",
        users.map(({ id }) => id),
      ),
    ).toEqual([]);
  });

  type Notes = Awaited<ReturnType<typeof notes>>;
  it.each<[string, Sort, number, (on: Notes) => Promise<unknown>]>([
    [
      "two that were read are deleted",
      { title: "asc" },
      1,
      async (on) => [await on.remove(on.ids[0]), await on.remove(on.ids[1])],
    ],
    [
      "one that was read is deleted and another created at the end",
      { title: "asc" },
      1,
      async (on) => [await on.remove(on.ids[0]), await on.create("z")],
    ],
    ["one that was not read yet gets a title in front", { title: "asc" }, 2, async (on) => on.rename(on.ids[30], "a")],
    ["one that was read gets a title at the end", { title: "asc" }, 1, async (on) => on.rename(on.ids[0], "z")],
    [
      "one that was not read yet is edited and the latest edit comes first",
      { updatedAt: "desc" },
      2,
      async (on) => on.rename(on.ids[1], "edited"),
    ],
    ["all but a few are deleted", { title: "asc" }, 2, async (on) => Promise.all(on.ids.slice(0, 19).map(on.remove))],
  ])("holds every entry when %s", async (_what, sort, at, change) => {
    const on = await notes(sort);
    await past();
    const { job, missing } = await on.run(
      on.read,
      once(at, () => change(on)),
    );
    expect(job).toMatchObject({ phase: "finished", failure: null });
    expect(missing(NOTES, await on.stored())).toEqual([]);
  });

  it("holds every entry when one is created in front and deleted again between two reads", async () => {
    const on = await notes();
    await past();
    let extra: string | undefined;
    const { job, missing } = await on.run(on.read, async (reads) => {
      if (reads === 1) extra = await on.create("a");
      if (reads === 2) await on.remove(extra);
    });
    expect(job).toMatchObject({ phase: "finished" });
    expect(missing(NOTES, on.ids)).toEqual([]);
  });

  it("holds every entry the read pipeline shows, also behind a page of which it shows none and when hidden ones are deleted", async () => {
    const isShown = ({ title }: Record<string, unknown>) => !/^m-(00[0-9]|01[0-5]|02[0-9])$/.test(String(title));
    const quiet = await notes({ title: "asc" }, isShown);
    const all = await quiet.run(quiet.read);
    expect(all.job).toMatchObject({ phase: "finished" });
    expect(all.missing(NOTES, await quiet.stored())).toEqual([]);
    expect(await quiet.stored()).toHaveLength(9);
    const on = await notes({ title: "asc" }, isShown);
    const { job, missing } = await on.run(
      on.read,
      once(3, async () => [await on.remove(on.ids[0]), await on.remove(on.ids[1])]),
    );
    expect(job).toMatchObject({ phase: "finished" });
    expect(missing(NOTES, await on.stored())).toEqual([]);
  });

  it("holds an entry that comes or goes between the reads of two languages with both or not at all", async () => {
    const on = await notes({ title: "asc" }, () => true, ["de", "en"]);
    for (const id of on.ids) expectOk(await on.content.update("notes", id, { title: "in English" }, { locale: "en" }));
    let late = "";
    const { job, reads, entries, missing } = await on.run(on.read, async (count) => {
      if (count !== 4) return;
      late = await on.create("a");
      expectOk(await on.content.update("notes", late, { title: "a in English" }, { locale: "en" }));
      await on.remove(on.ids[34]);
    });
    expect(job).toMatchObject({ phase: "finished", counts: { content: { notes: 34 } } });
    expect(reads).toBe(8);
    expect(entries(NOTES).filter(({ locales }) => Object.keys(locales ?? {}).length !== 2)).toEqual([]);
    expect(missing(NOTES, [...on.ids, late])).toEqual([on.ids[34], late]);
  });

  it("reads once when entries are edited all the time and none changes its place", async () => {
    const on = await notes();
    const { job, reads, missing } = await on.run(on.read, async () => on.rename(on.ids[3], titleOf(3)));
    expect(job).toMatchObject({ phase: "finished" });
    expect(missing(NOTES, on.ids)).toEqual([]);
    expect(reads).toBe(4);
  });

  it.each([
    ["one language", ["de"], 4],
    ["two languages", ["de", "en"], 9],
  ] as const)("reads once in %s although an entry is created in front of every chunk", async (_what, locales, once) => {
    const on = await notes({ title: "asc" }, () => true, [...locales]);
    let left = 6;
    const { job, reads, missing } = await on.run(on.read, async (count) =>
      left-- > 0 ? on.create(`a-${count}`) : undefined,
    );
    expect(job).toMatchObject({ phase: "finished", failure: null });
    expect(missing(NOTES, on.ids)).toEqual([]);
    expect(reads).toBe(once);
  });

  it("goes on as soon as the entries a round missed were read in a later one or are gone", async () => {
    const on = await notes();
    const { job, reads, missing } = await on.run(on.read, async (count) => {
      if (count > 4) expect(expectOk(await on.db.count(ENTRIES, { area: "ids", sourceId: "held" }))).toBe(1);
      if (count === 1) for (const id of on.ids.slice(0, 2)) await on.remove(id);
      if (count === 3) await on.remove(on.ids[10]);
      await on.create(`z-${count}`);
    });
    expect(job).toMatchObject({ phase: "finished" });
    const survivors = on.ids.filter((_id, n) => ![0, 1, 10].includes(n));
    expect(missing(NOTES, survivors)).toEqual([]);
    expect(reads).toBeGreaterThan(5);
    expect(reads).toBeLessThanOrEqual(12);
  });

  it("holds an entry that was deleted and is restored under its id behind the reader", async () => {
    const on = await notes();
    const away = on.ids[15] ?? "";
    const { job, reads, missing } = await on.run(on.read, async (count) => {
      if (count === 1) await on.remove(away);
      if (count === 2)
        expectOk(await on.content.imports.createWithId("notes", away, { title: titleOf(15) }, { locale: "de" }));
      await on.create(`z-${count}`);
    });
    expect(job).toMatchObject({ phase: "finished" });
    expect(missing(NOTES, on.ids)).toEqual([]);
    expect(reads).toBeGreaterThan(4);
  });

  it("fails without a file when the read pipeline hides an entry and others come and go during every round, and says why and what to do", async () => {
    const on = await notes({ title: "asc" }, ({ title }) => title !== titleOf(20));
    const { job, reads } = await on.run(
      on.read,
      async (count) => (await on.create(`a-${count}`), on.remove(on.ids[count])),
    );
    expect(job).toMatchObject({ phase: "failed", parts: [], failure: { reason: "kept-changing", member: NOTES } });
    expect(job?.failure?.message).toBe(
      `${NOTES} was read 5 times, and entries were created, changed or deleted during each of them, so no file was made; ${QUIETER}`,
    );
    expect(on.warned).toEqual([expect.objectContaining({ reason: "kept-changing", hint: QUIETER })]);
    expect(reads).toBe(20);
    expect(expectOk(await on.db.count(ENTRIES, {}))).toBe(0);
  });

  it("keeps the ids it notes out of the report", async () => {
    const on = await notes();
    const seen: unknown[] = [];
    await on.run(on.read, async (count) => {
      const running = expectOk(await on.db.findOne<JobRow>(JOBS, { phase: "exporting" }));
      if (count !== 2) return;
      const control = createControl(config, {
        db: on.db,
        now: Date.now,
        removeParts: async () => null,
        failWithoutFiles: async () => null,
      });
      for (const outcome of [undefined, "failed"])
        seen.push(expectOk(await control.report(running?.id ?? "", 100, 0, outcome)).items.map(({ area }) => area));
    });
    expect(seen).toEqual([Array.from({ length: 20 }, () => "content"), []]);
  });

  it("never lacks an entry or a language in silence, whatever changes between two reads", async () => {
    const outcomes: Record<string, number> = {};
    for (let seed = 1; seed <= 120; seed++) {
      let state = seed;
      const random = (below: number): number => {
        state = (state * 48_271) % 2_147_483_647;
        return state % below;
      };
      const sorts: Sort[] = [{ title: "asc" }, { title: "desc" }, { updatedAt: "desc" }, { updatedAt: "asc" }];
      const hides = seed % 3 === 0;
      const locales = seed % 2 === 0 ? ["de"] : ["de", "en"];
      const on = await notes(
        sorts[random(sorts.length)],
        hides ? ({ title }) => String(title).charCodeAt(4) % 3 !== 0 : () => true,
        locales,
      );
      const translate = async (id: string) =>
        expectOk(await on.content.update("notes", id, { title: `${id} in English` }, { locale: "en" }));
      for (const id of on.ids) await translate(id);
      const left = random(3) === 0 ? Infinity : 2 + random(8);
      let always = await on.stored();
      let atEnd = always;
      const away: string[] = [];
      const { job, entries, missing } = await on.run(on.read, async (reads) => {
        atEnd = await on.stored();
        if (reads > left) return;
        for (let n = random(3); n > 0; n--) {
          const now = expectOk(await on.content.list("notes")).items.map(({ id }) => id);
          const any = now[random(now.length)] ?? "";
          const title = `${["a", "m", "z"][random(3)]}-${String(random(1000)).padStart(3, "0")}`;
          const what = random(4);
          if (what === 0) {
            await on.remove(any);
            away.push(any);
          } else if (what === 1) await on.rename(any, title);
          else if (what === 2) await translate(await on.create(title));
          else if (away.length > 0) {
            const back = away.splice(random(away.length), 1)[0] ?? "";
            expectOk(await on.content.imports.createWithId("notes", back, { title }, { locale: "de" }));
            await translate(back);
          }
          const shown = await on.stored();
          always = always.filter((id) => shown.includes(id));
        }
      });
      const phase = `${hides ? "hiding " : ""}${String(job?.phase)}`;
      outcomes[phase] = (outcomes[phase] ?? 0) + 1;
      if (job?.phase === "finished") {
        expect(
          missing(NOTES, hides ? always.filter((id) => atEnd.includes(id)) : on.ids.filter((id) => atEnd.includes(id))),
          `seed ${seed}`,
        ).toEqual([]);
        if (!hides)
          expect(
            entries(NOTES).filter((entry) => Object.keys(entry.locales ?? {}).length !== locales.length),
            `seed ${seed}`,
          ).toEqual([]);
      } else expect(job?.failure, `seed ${seed}`).toMatchObject({ reason: "kept-changing" });
    }
    expect(outcomes.finished).toBeGreaterThan(70);
  });
});

describe("transfer/default: an export of media whose files the store has lost", () => {
  const FIX = "replace the file of each of these media items or delete the item, then export again";

  async function library(count: number) {
    const on = await exporting({ media: true, locales: ["de"] });
    const files = Array.from({ length: count }, (_, n) => ({
      ...on.media.add({ filename: `${n}.txt`, contentType: "text/plain", data: new Uint8Array([n]) }),
      provenance: null,
    }));
    const read: Read = ({ limit, offset }) => ({
      items: files.slice(offset, offset + limit).map((file) => ({ ...file })),
      total: files.length,
    });
    const idOf = (n: number): string => files[n]?.id ?? "";
    return { ...on, files, read, idOf };
  }

  const lost = (id: string, n: number) => ({
    area: "media",
    sourceId: id,
    failure: {
      code: "VALIDATION",
      reason: "media-file-missing",
      message: `file: ${n}.txt is missing in the store`,
      fields: [{ field: "file", message: `${n}.txt is missing in the store`, reason: "media-file-missing" }],
    },
  });

  it("fails, and names each of them in the message and in the report", async () => {
    const on = await library(COUNT);
    for (const n of [3, 27]) on.media.loseBytes(on.idOf(n));
    const { job, failed } = await on.run(on.read);
    const named = [3, 27]
      .map((n) => ({ id: on.idOf(n), text: `media.jsonl ${on.idOf(n)}: file: ${n}.txt is missing in the store` }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const message = `2 entries have lost their file: ${named.map(({ text }) => text).join("; ")}; ${FIX}`;
    expect(job).toMatchObject({
      phase: "failed",
      parts: [],
      failure: { reason: "media-file-missing", member: "media.jsonl", message },
    });
    expect(failed).toEqual([lost(on.idOf(3), 3), lost(on.idOf(27), 27)]);
    expect(on.warned).toEqual([expect.objectContaining({ reason: "media-file-missing", hint: FIX })]);
  });

  it("names a single one in a sentence of its own, and exports once it is deleted", async () => {
    const on = await library(3);
    on.media.loseBytes(on.idOf(1));
    const { job } = await on.run(on.read);
    expect(job?.failure?.message).toBe(
      `media.jsonl: the entry ${on.idOf(1)} has lost its file: file: 1.txt is missing in the store; ${FIX}`,
    );
    on.media.remove(on.idOf(1));
    on.files.splice(1, 1);
    const again = await on.run(on.read);
    expect(again.job).toMatchObject({ phase: "finished" });
    expect(
      again.missing(
        "media.jsonl",
        on.files.map(({ id }) => id),
      ),
    ).toEqual([]);
  });

  it("names it beside entries it stops at for another reason, and every cause of an entry that has two", async () => {
    const on = await library(3);
    on.media.loseBytes(on.idOf(0));
    on.media.loseBytes(on.idOf(1));
    for (const n of [1, 2]) Object.assign(on.files[n] ?? {}, { folder: "f".repeat(1025) });
    const { job, failed } = await on.run(on.read);
    expect(job?.failure).toMatchObject({ reason: "invalid-entry" });
    const message = String(job?.failure?.message);
    expect(message).toMatch(/^3 entries would not be read back: /);
    expect(message).toContain(`${on.idOf(0)}: file: 0.txt is missing in the store`);
    expect(message).toMatch(new RegExp(`${on.idOf(1)}: file: 1\\.txt is missing in the store; folder: `));
    expect(message).toMatch(new RegExp(`${on.idOf(2)}: folder: `));
    const told = failed.map(({ failure }) => ({
      reason: failure?.reason,
      fields: boundaryCast<Array<{ field: string; reason?: string }>>(failure?.fields, "json").map(
        ({ field, reason }) => [field, reason],
      ),
    }));
    expect(told).toEqual([
      { reason: "media-file-missing", fields: [["file", "media-file-missing"]] },
      {
        reason: "invalid-entry",
        fields: [
          ["file", "media-file-missing"],
          ["folder", undefined],
        ],
      },
      { reason: "invalid-entry", fields: [["folder", undefined]] },
    ]);
  });

  it("goes on when a medium is deleted between the list and the read of its file", async () => {
    const on = await library(3);
    const { job, missing } = await on.run((query) => {
      const page = on.read(query);
      on.media.remove(on.idOf(1));
      return page;
    });
    expect(job).toMatchObject({ phase: "finished" });
    expect(
      missing(
        "media.jsonl",
        on.files.map(({ id }) => id),
      ),
    ).toEqual([on.idOf(1)]);
  });
});
