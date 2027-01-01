import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import type { MediaProvenance, MediaTextOrigin, MediaView, MediaViewItem } from "./media-view.ts";
import { expectErr, expectOk } from "./testing/result.ts";

/** What a provider may record about how a file or a text was made, and never answers. */
export interface MediaViewMaker {
  tool: string;
  model: string;
  /** In milliseconds since the epoch; only of a file. */
  at?: number;
}

/** A file the suite stores. */
export interface MediaViewFile {
  filename: string;
  contentType: string;
  data: Uint8Array;
  provenance?: MediaProvenance & Partial<MediaViewMaker>;
}

/** The texts the suite gives a file in one language, all from the same `origin`. */
export interface MediaViewTexts {
  alt?: string;
  title?: string;
  description?: string;
  origin?: MediaTextOrigin & MediaViewMaker;
}

/** How the suite stores files in the provider under test. */
export interface MediaViewSeed {
  /** Stores a file completely; returns its id. */
  add(file: MediaViewFile): Promise<string>;
  /** Writes the given texts of a file in `locale`. */
  describe(id: string, locale: string, texts: MediaViewTexts): Promise<void>;
  /** Stores a file without completing it, as an upload in flight; omitted by a provider without such a phase. */
  pending?(file: MediaViewFile): Promise<string>;
  /** Puts a file into the trash; omitted, with `restore`, by a provider without one. */
  trash?(id: string): Promise<void>;
  /** Takes a file out of the trash. */
  restore?(id: string): Promise<void>;
  /** Begins a removal and stops before any byte is removed; omitted by a provider whose removal is one step. */
  removing?(id: string): Promise<void>;
  /** Removes a file completely. */
  remove(id: string): Promise<void>;
}

/** A provider under test that knows exactly two languages, its seed, and optionally a second instance over the same store. */
export interface MediaViewUnderTest {
  view: MediaView;
  seed: MediaViewSeed;
  /** The two languages, the provider's default first. */
  locales: readonly [string, string];
  /** Opens another instance of the provider over the same store, as another process would. */
  reopen?(): Promise<MediaView>;
}

const file = (filename: string): MediaViewFile => ({ filename, contentType: "application/pdf", data: new Uint8Array([1, 2, 3]) });
const idsOf = (items: readonly MediaViewItem[]): string[] => items.map((item) => item.id);
const membersOf = (value: object | null | undefined): string[] => Object.keys(value ?? {}).sort();

export function mediaViewContractTests(make: () => Promise<MediaViewUnderTest>): void {
  describe("media-view@1", () => {
    it("answers a visible file with a path from the root of the site and without texts nobody wrote", async () => {
      const { view, seed } = await make();
      const id = await seed.add(file("a.pdf"));
      const [item, ...more] = expectOk(await view.viewsOf([id]));
      expect(more).toEqual([]);
      expect(item).toMatchObject({ id, alt: null, title: null, description: null, textOrigin: { alt: null, title: null, description: null } });
      expect(membersOf(item)).toEqual(["alt", "description", "id", "path", "provenance", "textOrigin", "title"]);
      expect(membersOf(item?.provenance)).toEqual(["origin"]);
      expect(item?.path).toMatch(/^\/[^/]/);
      expect(["human", "ai", "mixed", "unknown"]).toContain(item?.provenance.origin);
    });

    it("answers who made a file, a person, an AI or both, and never the tool, the model or the time", async () => {
      const { view, seed } = await make();
      const recorded: MediaProvenance[] = [{ origin: "human" }, { origin: "ai" }, { origin: "mixed" }, { origin: "unknown" }];
      const ids: string[] = [];
      for (const [n, provenance] of recorded.entries()) ids.push(await seed.add({ ...file(`${n}.pdf`), provenance: { ...provenance, tool: "painter", model: "painter-2", at: 1_700_000_000_000 } }));
      const items = expectOk(await view.viewsOf(ids));
      expect(items.map((item) => item.provenance)).toEqual(recorded);
      expect(JSON.stringify(items)).not.toMatch(/painter|1700000000000/);
    });

    it("answers the texts of the asked language with the kind of their origins, and never those of another language nor the tool or the model", async () => {
      const { view, seed, locales } = await make();
      const [first, second] = locales;
      const origin: MediaTextOrigin = { kind: "mixed" };
      const id = await seed.add(file("a.pdf"));
      await seed.describe(id, first, { alt: "A lake", title: "Lake" });
      await seed.describe(id, second, { alt: "Ein See", description: "Am Morgen", origin: { ...origin, tool: "captions", model: "captions-1" } });
      expect(expectOk(await view.viewsOf([id], { locale: first }))[0]).toMatchObject({ alt: "A lake", title: "Lake", description: null, textOrigin: { alt: null, title: null, description: null } });
      const item = expectOk(await view.viewsOf([id], { locale: second }))[0];
      expect(item).toMatchObject({ alt: "Ein See", title: null, description: "Am Morgen" });
      expect(item?.textOrigin).toEqual({ alt: origin, title: null, description: origin });
      expect(expectOk(await view.viewsOf([id]))).toEqual(expectOk(await view.viewsOf([id], { locale: first })));
    });

    it("refuses a language it does not know with VALIDATION, also without ids, and takes the ones it knows", async () => {
      const { view, seed, locales } = await make();
      const id = await seed.add(file("a.pdf"));
      const unknown = `${locales[0]}-${locales[1]}`;
      expectErr(await view.viewsOf([id], { locale: unknown }), "VALIDATION");
      expectErr(await view.viewsOf([], { locale: unknown }), "VALIDATION");
      for (const locale of locales) expect(expectOk(await view.viewsOf([], { locale }))).toEqual([]);
      expect(expectOk(await view.viewsOf([]))).toEqual([]);
    });

    it("answers each visible id once, in the order of its first occurrence, and leaves out an unknown one", async () => {
      const { view, seed } = await make();
      const a = await seed.add(file("a.pdf"));
      const b = await seed.add(file("b.pdf"));
      expect(idsOf(expectOk(await view.viewsOf([b, "unknown-id", a, b, a])))).toEqual([b, a]);
    });

    it("takes any number of ids", async () => {
      const { view, seed } = await make();
      const a = await seed.add(file("a.pdf"));
      const b = await seed.add(file("b.pdf"));
      const unknown = Array.from({ length: 450 }, (_, i) => `unknown-${i}`);
      expect(idsOf(expectOk(await view.viewsOf([b, ...unknown, a])))).toEqual([b, a]);
    });

    it("leaves out a file that is not stored completely", async ({ skip }) => {
      const { view, seed } = await make();
      if (seed.pending === undefined) return skip();
      const stored = await seed.add(file("a.pdf"));
      const pending = await seed.pending(file("b.pdf"));
      expect(idsOf(expectOk(await view.viewsOf([pending, stored])))).toEqual([stored]);
    });

    it("leaves out a file while it is in the trash", async ({ skip }) => {
      const { view, seed } = await make();
      if (seed.trash === undefined) return skip();
      const kept = await seed.add(file("a.pdf"));
      const trashed = await seed.add(file("b.pdf"));
      await seed.trash(trashed);
      expect(idsOf(expectOk(await view.viewsOf([trashed, kept])))).toEqual([kept]);
      await seed.restore?.(trashed);
      if (seed.restore !== undefined) expect(idsOf(expectOk(await view.viewsOf([trashed, kept])))).toEqual([trashed, kept]);
    });

    it("leaves out a file whose removal has begun", async ({ skip }) => {
      const { view, seed } = await make();
      if (seed.removing === undefined) return skip();
      const kept = await seed.add(file("a.pdf"));
      const leaving = await seed.add(file("b.pdf"));
      await seed.removing(leaving);
      expect(idsOf(expectOk(await view.viewsOf([leaving, kept])))).toEqual([kept]);
    });

    it("answers the checksum of the stored bytes of each visible id once, in the order of its first occurrence", async () => {
      const { view, seed } = await make();
      const a = await seed.add(file("a.pdf"));
      const b = await seed.add({ ...file("b.pdf"), data: new Uint8Array([4, 5]) });
      const unknown = Array.from({ length: 450 }, (_, i) => `unknown-${i}`);
      const answered = expectOk(await view.checksumsOf([b, ...unknown, a, b]));
      expect(answered.map(({ id, checksums }) => [id, checksums[0]])).toEqual([
        [b, createHash("sha256").update(new Uint8Array([4, 5])).digest("hex")],
        [a, createHash("sha256").update(file("a.pdf").data).digest("hex")],
      ]);
      expect(membersOf(answered[0])).toEqual(["checksums", "id", "replaced"]);
      expect(answered.map(({ replaced }) => replaced)).toEqual([false, false]);
      expect(expectOk(await view.checksumsOf([]))).toEqual([]);
    });

    it("leaves a file that visitors do not see out of the checksums", async () => {
      const { view, seed } = await make();
      const kept = await seed.add(file("a.pdf"));
      const gone = [await seed.pending?.(file("b.pdf"))];
      if (seed.trash !== undefined) {
        const trashed = await seed.add(file("c.pdf"));
        await seed.trash(trashed);
        gone.push(trashed);
      }
      if (seed.removing !== undefined) {
        const leaving = await seed.add(file("d.pdf"));
        await seed.removing(leaving);
        gone.push(leaving);
      }
      const removed = await seed.add(file("e.pdf"));
      await seed.remove(removed);
      const ids = [...gone.filter((id) => id !== undefined), removed, kept];
      expect(expectOk(await view.checksumsOf(ids)).map(({ id }) => id)).toEqual([kept]);
    });

    it("answers the same at every call while nothing changed, paths included, on this instance and another one", async () => {
      const under = await make();
      const { view, seed, locales } = under;
      const ids = [await seed.add(file("a.pdf")), await seed.add(file("b.pdf"))];
      await seed.describe(ids[0] ?? "", locales[0], { alt: "A lake" });
      const before = expectOk(await view.viewsOf(ids));
      expect(idsOf(before)).toEqual(ids);
      await new Promise((resolve) => setTimeout(resolve, 5));
      for (const instance of [view, ...(under.reopen === undefined ? [] : [await under.reopen()])]) expect(expectOk(await instance.viewsOf(ids))).toEqual(before);
    });

    it("answers every call from the store, on this instance and another one", async () => {
      const under = await make();
      const { view, seed, locales } = under;
      const instances = under.reopen === undefined ? [view] : [view, await under.reopen()];
      const id = await seed.add(file("a.pdf"));
      const leaving = await seed.add(file("b.pdf"));
      for (const instance of instances) expect(expectOk(await instance.viewsOf([id, leaving])).map((item) => item.alt)).toEqual([null, null]);
      await seed.describe(id, locales[0], { alt: "A lake" });
      await seed.remove(leaving);
      for (const instance of instances) expect(expectOk(await instance.viewsOf([id, leaving])).map((item) => [item.id, item.alt])).toEqual([[id, "A lake"]]);
    });
  });
}
