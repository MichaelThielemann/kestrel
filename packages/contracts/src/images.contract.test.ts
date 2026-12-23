import { describe, it, expect } from "vitest";
import type { ImageRect, ImageVariants, ImageView } from "./images.ts";
import { expectOk } from "./testing/result.ts";

/** How the suite stores pictures in the provider under test. */
export interface ImagesSeed {
  /** Stores a picture that is displayed `width` by `height` pixels, with every size rendered; returns its id. A `turned` one is stored lying on its side, `height` by `width` pixels, with an orientation that puts it upright. */
  add(picture: { width: number; height: number; turned?: boolean }): Promise<string>;
  /** Stores a file the provider renders no sizes of. */
  other(): Promise<string>;
  /** Stores a file of a picture's type whose bytes no picture can be read from, and has the provider take it in as it does an upload. */
  unreadable(): Promise<string>;
  /** Stores a picture without bytes at the path of any size; omitted by a provider without such a phase. */
  unplaced?(): Promise<string>;
  /** Chooses the area every cut size keeps in view, `null` for none. */
  focus(id: string, focus: ImageRect | null): Promise<void>;
  /** Renders every size of a picture that waits for a render. */
  render(id: string): Promise<void>;
  /** Hides a picture, as while its file is in the trash; omitted, with `show`, by a provider that hides none. */
  hide?(id: string): Promise<void>;
  /** Shows a hidden picture again. */
  show?(id: string): Promise<void>;
  /** Removes a picture with its file and its sizes. */
  remove(id: string): Promise<void>;
}

/** A provider under test with at least two sizes, one of them cut to 16:9 and one that keeps the whole picture, its seed, and optionally a second instance over the same store. */
export interface ImagesUnderTest {
  images: ImageVariants;
  seed: ImagesSeed;
  /** Whether the provider answers a picture at `path`, given as it lists it. */
  answers(path: string): Promise<boolean>;
  /** Opens another instance of the provider over the same store, as another process would. */
  reopen?(): Promise<ImageVariants>;
}

const LANDSCAPE = { width: 300, height: 200 };
const idsOf = (pictures: readonly ImageView[]): string[] => pictures.map((picture) => picture.id);
const membersOf = (value: object | null | undefined): string[] => Object.keys(value ?? {}).sort();

export function imagesContractTests(make: () => Promise<ImagesUnderTest>): void {
  describe("images@1", () => {
    it("answers a picture with its displayed dimensions and sizes whose paths answer", async () => {
      const under = await make();
      const { images, seed } = under;
      const id = await seed.add(LANDSCAPE);
      const [picture, ...more] = expectOk(await images.picturesOf([id]));
      expect(more).toEqual([]);
      expect(picture).toMatchObject({ id, focus: null, framing: LANDSCAPE });
      expect(membersOf(picture)).toEqual(["focus", "framing", "id", "variants"]);
      expect(membersOf(picture?.framing)).toEqual(["height", "width"]);
      const variants = picture?.variants ?? [];
      expect(variants.length).toBeGreaterThan(1);
      expect(new Set(variants.map((variant) => variant.size)).size).toBe(variants.length);
      for (const variant of variants) {
        expect(membersOf(variant)).toEqual(["crop", "format", "height", "path", "size", "width"]);
        expect(Number.isInteger(variant.width) && variant.width > 0, `the width of ${variant.size}`).toBe(true);
        expect(Number.isInteger(variant.height) && variant.height > 0, `the height of ${variant.size}`).toBe(true);
        expect(variant.format, `the format of ${variant.size}`).toMatch(/^[a-z0-9.+-]+$/);
        expect(variant.path, `the path of ${variant.size}`).toMatch(/^\/[^/]/);
        expect(await under.answers(variant.path), `a picture at ${variant.path}`).toBe(true);
        expect(variant.crop, `the crop of ${variant.size}`).toBeNull();
      }
    });

    it("answers the chosen focus in fractions of the displayed original, and none once it is taken back", async () => {
      const { images, seed } = await make();
      const id = await seed.add(LANDSCAPE);
      const focus = { x: 0.125, y: 0.25, w: 0.5, h: 0.25 };
      await seed.focus(id, focus);
      expect(expectOk(await images.picturesOf([id]))[0]?.focus).toStrictEqual(focus);
      await seed.focus(id, null);
      expect(expectOk(await images.picturesOf([id]))[0]?.focus).toBeNull();
    });

    it("answers a picture with an orientation as it is displayed", async () => {
      const { images, seed } = await make();
      const upright = { width: LANDSCAPE.height, height: LANDSCAPE.width };
      const id = await seed.add({ ...upright, turned: true });
      const picture = expectOk(await images.picturesOf([id]))[0];
      expect(picture?.framing).toEqual(upright);
      const whole = picture?.variants.filter(({ width, height }) => Math.abs(width / height - upright.width / upright.height) < 0.05) ?? [];
      expect(whole.length, "a size that keeps the whole picture upright").toBeGreaterThan(0);
    });

    it("answers the part a cut size shows once it is rendered around another area, at a path no earlier bytes had", async () => {
      const under = await make();
      const { images, seed } = under;
      const id = await seed.add(LANDSCAPE);
      const before = new Map(expectOk(await images.picturesOf([id]))[0]?.variants.map((variant) => [variant.size, variant.path]));
      await seed.focus(id, { x: 0, y: 0, w: 0.1, h: 0.1 });
      await seed.render(id);
      const cut = expectOk(await images.picturesOf([id]))[0]?.variants.filter((variant) => variant.crop !== null) ?? [];
      expect(cut.length).toBeGreaterThan(0);
      for (const { size, width, height, path, crop } of cut) {
        expect(membersOf(crop)).toEqual(["height", "left", "top", "width"]);
        const part = crop ?? { left: -1, top: -1, width: 0, height: 0 };
        expect(Object.values(part).every(Number.isInteger), `whole pixels of ${size}`).toBe(true);
        expect(part, size).toMatchObject({ left: 0, top: 0 });
        expect(part.width <= LANDSCAPE.width && part.height <= LANDSCAPE.height && part.width * part.height < LANDSCAPE.width * LANDSCAPE.height, `a part of the picture in ${size}`).toBe(true);
        expect(Math.abs(part.width / part.height - width / height), `the ratio of ${size}`).toBeLessThan(0.05);
        expect(path, size).not.toBe(before.get(size));
        expect(await under.answers(path), `a picture at ${path}`).toBe(true);
      }
    });

    it("leaves out an unknown id and a file without sizes", async () => {
      const { images, seed } = await make();
      const picture = await seed.add(LANDSCAPE);
      const other = await seed.other();
      expect(idsOf(expectOk(await images.picturesOf([other, "unknown-id", picture])))).toEqual([picture]);
    });

    it("leaves out a picture that cannot be read, whose sizes have no dimensions", async () => {
      const { images, seed } = await make();
      const readable = await seed.add(LANDSCAPE);
      const unreadable = await seed.unreadable();
      expect(idsOf(expectOk(await images.picturesOf([unreadable, readable])))).toEqual([readable]);
    });

    it("leaves out a picture without bytes at the path of any size", async ({ skip }) => {
      const { images, seed } = await make();
      if (seed.unplaced === undefined) return skip();
      const placed = await seed.add(LANDSCAPE);
      const unplaced = await seed.unplaced();
      expect(idsOf(expectOk(await images.picturesOf([unplaced, placed])))).toEqual([placed]);
    });

    it("leaves out a picture while it is hidden", async ({ skip }) => {
      const { images, seed } = await make();
      if (seed.hide === undefined) return skip();
      const kept = await seed.add(LANDSCAPE);
      const hidden = await seed.add(LANDSCAPE);
      await seed.hide(hidden);
      expect(idsOf(expectOk(await images.picturesOf([hidden, kept])))).toEqual([kept]);
      await seed.show?.(hidden);
      if (seed.show !== undefined) expect(idsOf(expectOk(await images.picturesOf([hidden, kept])))).toEqual([hidden, kept]);
    });

    it("answers each picture once, in the order of its first occurrence", async () => {
      const { images, seed } = await make();
      const a = await seed.add(LANDSCAPE);
      const b = await seed.add(LANDSCAPE);
      expect(idsOf(expectOk(await images.picturesOf([b, a, b, a])))).toEqual([b, a]);
      expect(expectOk(await images.picturesOf([]))).toEqual([]);
    });

    it("takes any number of ids", async () => {
      const { images, seed } = await make();
      const a = await seed.add(LANDSCAPE);
      const b = await seed.add(LANDSCAPE);
      const unknown = Array.from({ length: 450 }, (_, i) => `unknown-${i}`);
      expect(idsOf(expectOk(await images.picturesOf([b, ...unknown, a])))).toEqual([b, a]);
    });

    it("answers the same at every call while nothing changed, and from the store once something did, on this instance and another one", async () => {
      const under = await make();
      const { images, seed } = under;
      const instances = under.reopen === undefined ? [images, images] : [images, await under.reopen()];
      const ids = [await seed.add(LANDSCAPE), await seed.add({ width: 200, height: 300 }), await seed.add(LANDSCAPE)];
      const before = expectOk(await images.picturesOf(ids));
      expect(idsOf(before)).toEqual(ids);
      for (const instance of instances) expect(expectOk(await instance.picturesOf(ids))).toEqual(before);
      await seed.remove(ids[1] ?? "");
      for (const instance of instances) expect(expectOk(await instance.picturesOf(ids))).toEqual([before[0], before[2]]);
    });
  });
}
