import { rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Content, ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import { MEDIA, type MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakeMedia, type FakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import {
  ACCEPT_KEYWORD,
  createReferencesDefault,
  MEDIA_TYPE_NOT_ACCEPTED,
  readSchemaFile,
  REF_KEYWORD,
  type Config,
  type References,
} from "./impl.ts";
import module, { configSchema } from "./module.ts";
import { tempDir } from "../../test-fixtures/tempDir.ts";

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        title: "text",
        hero: { type: "ref", to: "media" },
        clip: { type: "ref", to: "media" },
        parent: { type: "ref", to: "pages" },
        body: "json",
      },
    },
  },
};

const bodySchema: Record<string, unknown> = {
  type: "array",
  items: { $ref: "#/$defs/block" },
  $defs: {
    mediaId: { type: "string", [REF_KEYWORD]: "media" },
    block: {
      type: "object",
      properties: {
        type: { type: "string" },
        props: {
          type: "object",
          properties: {
            video: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: ["video/*"] },
            poster: { $ref: "#/$defs/mediaId", [ACCEPT_KEYWORD]: ["image/png", "image/webp"] },
            gallery: {
              type: "array",
              items: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: ["image/*"] },
            },
            file: { $ref: "#/$defs/mediaId" },
          },
        },
      },
    },
  },
};

const FILES: Record<string, string> = {
  v1: "video/mp4",
  v2: "video/webm",
  i1: "image/png",
  i2: "image/jpeg",
  s1: "image/svg+xml",
  a1: "audio/mpeg",
  p1: "application/pdf",
};

function fakeContent(): Content {
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    get: async () => ok(null),
    list: async () => ok({ items: [], total: 0 }),
    create: notImplemented,
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

function filledMedia(): FakeMedia {
  const media = createFakeMedia();
  for (const [id, contentType] of Object.entries(FILES)) media.add({ id, contentType, data: new Uint8Array([1]) });
  return media;
}

const TARGETS: Config["targets"] = { media: { media: true }, pages: { content: "pages" } };

function setup(config: Partial<Config> = {}, media: MediaFiles | null = filledMedia()): References {
  return createReferencesDefault(
    { targets: TARGETS, schemas: { "pages.body": { schema: bodySchema } }, ...config },
    fakeContent(),
    createFakePersistence(),
    Date.now,
    media ?? undefined,
  );
}

const block = (props: Record<string, unknown>) => [{ type: "media", props }];

describe("references/default: the media types a field accepts", () => {
  it("names the field, the cause and the fix for a value too many lists and objects stand inside each other in to be read", async () => {
    const picture = { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: ["image/*"] };
    const refs = setup({
      schemas: {
        "pages.body": {
          schema: {
            $ref: "#/$defs/tree",
            $defs: { tree: { anyOf: [{ type: "array", items: { $ref: "#/$defs/tree" } }, picture] } },
          },
        },
      },
    });
    const nested = (levels: number): unknown => JSON.parse(`${"[".repeat(levels)}"v1"${"]".repeat(levels)}`);
    expect(expectOk(await refs.refused("pages", { body: nested(512) }))).toMatchObject([{ field: "body", id: "v1" }]);
    expect(expectErr(await refs.refused("pages", { body: nested(20_000) }), "VALIDATION")).toMatchObject({
      details: { reason: "value-too-deep", field: "body", limit: 512 },
      message: expect.stringContaining(
        "references/default: the value of pages.body was not stored: more than 512",
      ) as unknown,
    });
  });

  it("passes a top-level ref field whose file has an accepted type and refuses one whose file has another", async () => {
    const refs = setup({ accept: { "pages.hero": ["video/*"] } });
    expect(expectOk(await refs.refused("pages", { hero: "v1" }))).toEqual([]);
    expect(expectOk(await refs.refused("pages", { hero: "i1" }))).toEqual([
      { field: "hero", path: [], to: "media", id: "i1", contentType: "image/png", accept: ["video/*"] },
    ]);
    expect(expectOk(await refs.refused("pages", { clip: "i1" }))).toEqual([]);
  });

  it("matches wildcard patterns: type/*, *, */* and type/*+suffix", async () => {
    const cases: Array<[string[], string, boolean]> = [
      [["video/*"], "v2", true],
      [["video/*"], "a1", false],
      [["*"], "p1", true],
      [["*/*"], "a1", true],
      [["image/*+xml"], "s1", true],
      [["image/*+xml"], "i1", false],
      [["audio/*", "video/*"], "a1", true],
    ];
    for (const [accept, id, passes] of cases) {
      const refs = setup({ accept: { "pages.hero": accept } });
      expect(expectOk(await refs.refused("pages", { hero: id })).length, `${accept.join(",")} with ${FILES[id]}`).toBe(
        passes ? 0 : 1,
      );
    }
  });

  it("matches an exact subtype only that one type, in any case", async () => {
    const cases: Array<[string[], string, boolean]> = [
      [["video/mp4"], "v1", true],
      [["video/mp4"], "v2", false],
      [["Video/MP4"], "v1", true],
      [["video/mp4", "video/webm"], "v2", true],
      [["image/png"], "i2", false],
    ];
    for (const [accept, id, passes] of cases) {
      const refs = setup({ accept: { "pages.hero": accept } });
      expect(expectOk(await refs.refused("pages", { hero: id })).length, `${accept.join(",")} with ${FILES[id]}`).toBe(
        passes ? 0 : 1,
      );
    }
  });

  it("checks block props at the positions a json field's schema marks, next to the marker or next to a $ref", async () => {
    const refs = setup();
    expect(
      expectOk(
        await refs.refused("pages", { body: block({ video: "v1", poster: "i1", gallery: ["i1", "i2"], file: "p1" }) }),
      ),
    ).toEqual([]);
    expect(
      expectOk(
        await refs.refused("pages", { body: block({ video: "i1", poster: "i2", gallery: ["i1", "v1"], file: "a1" }) }),
      ),
    ).toEqual([
      {
        field: "body",
        path: [0, "props", "video"],
        to: "media",
        id: "i1",
        contentType: "image/png",
        accept: ["video/*"],
      },
      {
        field: "body",
        path: [0, "props", "poster"],
        to: "media",
        id: "i2",
        contentType: "image/jpeg",
        accept: ["image/png", "image/webp"],
      },
      {
        field: "body",
        path: [0, "props", "gallery", 1],
        to: "media",
        id: "v1",
        contentType: "video/mp4",
        accept: ["image/*"],
      },
    ]);
  });

  it("checks top-level fields and block props of one document together", async () => {
    const refs = setup({ accept: { "pages.hero": ["image/*"] } });
    const refused = expectOk(
      await refs.refused("pages", { hero: "v1", parent: "some-page", body: block({ video: "v2", poster: "a1" }) }),
    );
    expect(refused.map((r) => `${r.field}:${r.path.join(".")}:${r.id}`)).toEqual([
      "hero::v1",
      "body:0.props.poster:a1",
    ]);
  });

  it("leaves a file that is not ready to the existence check, which works as before", async () => {
    const media = filledMedia();
    const pending = media.addPending({ contentType: "image/png", data: new Uint8Array([1]) });
    const refs = setup({ accept: { "pages.hero": ["video/*"] } }, media);
    for (const id of ["gone", pending]) {
      expect(expectOk(await refs.refused("pages", { hero: id, body: block({ video: id }) }))).toEqual([]);
      expect(expectOk(await refs.missing("pages", { hero: id, body: block({ video: id }) }))).toEqual([
        { field: "hero", to: "media", id },
      ]);
    }
  });

  it("asks media@1 once with the distinct ids, and not at all when nothing in the entry has patterns", async () => {
    const media = filledMedia();
    const refs = setup({ accept: { "pages.hero": ["video/*"] } }, media);
    expectOk(await refs.refused("pages", { hero: "i1", body: block({ video: "i1", poster: "i2", file: "p1" }) }));
    expect(media.calls).toEqual([{ method: "files", args: [["i1", "i2"]] }]);
    expectOk(await refs.refused("pages", { title: "t", clip: "i1", parent: "p", body: block({ file: "p1" }) }));
    expectOk(await refs.refused("pages", { hero: "", body: null }));
    expect(media.calls).toHaveLength(1);
  });

  it("does not walk a json field whose schema has no x-kestrel-accept", async () => {
    let reads = 0;
    const counted = (): Record<string, unknown> => ({
      get blocks() {
        reads += 1;
        return [{ file: "i1" }];
      },
    });
    const plain = {
      type: "object",
      properties: {
        blocks: {
          type: "array",
          items: { type: "object", properties: { file: { type: "string", [REF_KEYWORD]: "media" } } },
        },
      },
    };
    expect(
      expectOk(await setup({ schemas: { "pages.body": { schema: plain } } }).refused("pages", { body: counted() })),
    ).toEqual([]);
    expect(
      expectOk(
        await setup({ schemas: { "pages.body": { schema: plain } }, accept: { "pages.hero": ["video/*"] } }).refused(
          "pages",
          { hero: "v1", body: counted() },
        ),
      ),
    ).toEqual([]);
    expect(reads).toBe(0);
    const accepting = structuredClone(plain);
    Object.assign(accepting.properties.blocks.items.properties.file, { [ACCEPT_KEYWORD]: ["video/*"] });
    expect(
      expectOk(await setup({ schemas: { "pages.body": { schema: accepting } } }).refused("pages", { body: counted() })),
    ).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it("holds a file to the types of its own branch when any member with a const tells the branches apart", async () => {
    const part = (kind: string, accept: string) => ({
      type: "object",
      required: ["kind"],
      properties: {
        kind: { const: kind },
        file: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: [accept] },
      },
    });
    const refs = setup({
      schemas: {
        "pages.body": {
          schema: { type: "array", items: { oneOf: [part("clip", "video/*"), part("picture", "image/*")] } },
        },
      },
    });
    expect(
      expectOk(
        await refs.refused("pages", {
          body: [
            { kind: "clip", file: "v1" },
            { kind: "picture", file: "i1" },
          ],
        }),
      ),
    ).toEqual([]);
    expect(expectOk(await refs.refused("pages", { body: [{ kind: "clip", file: "i1" }] }))).toEqual([
      expect.objectContaining({ id: "i1", accept: ["video/*"] }),
    ]);
  });

  it("ignores x-kestrel-accept next to a marker whose target is not configured, as it ignores the marked id", async () => {
    const schema = {
      type: "object",
      properties: { tag: { type: "string", [REF_KEYWORD]: "tags", [ACCEPT_KEYWORD]: ["video/*"] } },
    };
    const refs = setup({ schemas: { "pages.body": { schema } } });
    expect(expectOk(await refs.refused("pages", { body: { tag: "i1" } }))).toEqual([]);
  });
});

describe("references/default: without media@1", () => {
  it("fails setup for an accepted media field, since its media target needs media@1", () => {
    expect(() => setup({ accept: { "pages.hero": ["video/*"] } }, null)).toThrow(
      'references/default: target "media" reads media@1, but no module provides it',
    );
  });

  it("checks nothing without a media target: a marked id with patterns is ignored like any id of an unconfigured target", async () => {
    const pagesOnly: ContentModel = { types: { pages: { kind: "multi", fields: { title: "text", body: "json" } } } };
    const content: Content = { ...fakeContent(), model: () => pagesOnly };
    const refs = createReferencesDefault(
      { targets: { pages: { content: "pages" } }, schemas: { "pages.body": { schema: bodySchema } } },
      content,
      createFakePersistence(),
    );
    expect(expectOk(await refs.refused("pages", { body: block({ video: "i1", poster: "a1" }) }))).toEqual([]);
  });
});

describe("references/default: setup checks the accepted types it is given", () => {
  it("refuses an accept config that names no ref field to a media target, or lists no usable pattern", () => {
    expect(() => setup({ accept: { "pages.title": ["video/*"] } })).toThrow(
      'accept "pages.title" must name a ref field of the content model',
    );
    expect(() => setup({ accept: { "pages.nope": ["video/*"] } })).toThrow(
      'accept "pages.nope" must name a ref field of the content model',
    );
    expect(() => setup({ accept: { "pages.parent": ["video/*"] } })).toThrow(
      'accept "pages.parent" needs a ref field to a media target, and "pages" is not one',
    );
    expect(() => setup({ accept: { "pages.hero": ["video", "video/*"] } })).toThrow(
      'accept "pages.hero" must list media type patterns such as "video/*" or "video/mp4", not "video"',
    );
    expect(() => setup({ accept: { "pages.hero": [] } })).toThrow('accept "pages.hero" must list media type patterns');
  });

  it("refuses a pattern with parameters, which matching would ignore, and keeps case free", () => {
    for (const pattern of ["video/mp4; codecs=avc1", "*/*; q=1", "image/*;"]) {
      expect(() => setup({ accept: { "pages.hero": [pattern] } }), pattern).toThrow(`not ${JSON.stringify(pattern)}`);
      const schema = {
        type: "object",
        properties: { clip: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: [pattern] } },
      };
      expect(() => setup({ schemas: { "pages.body": { schema } } }), pattern).toThrow(
        "x-kestrel-accept at #/properties/clip must be a non-empty list of media type patterns",
      );
    }
    expect(() => setup({ accept: { "pages.hero": [" Video/MP4 ", " * "] } })).not.toThrow();
  });

  it("finds an x-kestrel-accept behind a local $ref to any location, also along a chain of $refs", async () => {
    const behindRef = (accept: unknown): Record<string, unknown> => ({
      type: "object",
      components: {
        clip: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: accept },
        poster: { $ref: "#/components/mediaId", [ACCEPT_KEYWORD]: accept },
        mediaId: { type: "string", [REF_KEYWORD]: "media" },
        posterLink: { $ref: "#/components/poster" },
      },
      properties: { clip: { $ref: "#/components/clip" }, poster: { $ref: "#/components/posterLink" } },
    });
    expect(() => setup({ schemas: { "pages.body": { schema: behindRef(["*/png"]) } } })).toThrow(
      'references/default: schema "pages.body": x-kestrel-accept at #/components/clip must be a non-empty list of media type patterns such as "video/*" or "video/mp4"; x-kestrel-accept at #/components/poster must be a non-empty list',
    );
    const refs = setup({ schemas: { "pages.body": { schema: behindRef(["video/*"]) } } });
    expect(expectOk(await refs.refused("pages", { body: { clip: "v1", poster: "v2" } }))).toEqual([]);
    expect(expectOk(await refs.refused("pages", { body: { clip: "i1", poster: "a1" } }))).toEqual([
      { field: "body", path: ["clip"], to: "media", id: "i1", contentType: "image/png", accept: ["video/*"] },
      { field: "body", path: ["poster"], to: "media", id: "a1", contentType: "audio/mpeg", accept: ["video/*"] },
    ]);
  });

  it("refuses a pattern with a * that mediaTypeMatches would read as a literal character", () => {
    for (const pattern of ["*/png", "video/*mp4", "video/*+"]) {
      expect(() => setup({ accept: { "pages.hero": [pattern] } }), pattern).toThrow(`not ${JSON.stringify(pattern)}`);
      const schema = {
        type: "object",
        properties: { clip: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: [pattern] } },
      };
      expect(() => setup({ schemas: { "pages.body": { schema } } }), pattern).toThrow(
        "x-kestrel-accept at #/properties/clip must be a non-empty list of media type patterns",
      );
    }
  });

  it("refuses a schema whose x-kestrel-accept is no list of patterns, has no marker next to it, or sits next to a target that is not media", () => {
    const withProps = (props: Record<string, unknown>) => ({
      schemas: { "pages.body": { schema: { type: "object", properties: props } } },
    });
    expect(() =>
      setup(withProps({ a: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: "video/*" } })),
    ).toThrow(
      'references/default: schema "pages.body": x-kestrel-accept at #/properties/a must be a non-empty list of media type patterns such as "video/*" or "video/mp4"',
    );
    expect(() =>
      setup(withProps({ a: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: ["video"] } })),
    ).toThrow("x-kestrel-accept at #/properties/a must be a non-empty list");
    expect(() =>
      setup(withProps({ list: { type: "array", items: { type: "string", [ACCEPT_KEYWORD]: ["video/*"] } } })),
    ).toThrow("x-kestrel-accept at #/properties/list/items needs x-kestrel-ref next to it");
    expect(() =>
      setup(withProps({ page: { type: "string", [REF_KEYWORD]: "pages", [ACCEPT_KEYWORD]: ["video/*"] } })),
    ).toThrow('x-kestrel-accept at #/properties/page sits next to x-kestrel-ref "pages", which is not a media target');
  });

  describe("with watch", () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    it("keeps the last good schema when a changed file has an x-kestrel-accept setup would refuse", async () => {
      const dir = tempDir("references-accept-");
      dirs.push(dir);
      const file = join(dir, "body.json");
      const rewrite = (schema: unknown): void => {
        writeFileSync(file, JSON.stringify(schema));
        const later = new Date(Date.now() + 5000 + Math.random() * 1000);
        utimesSync(file, later, later);
      };
      const videoOnly = (accept: unknown) => ({
        type: "object",
        properties: { clip: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: accept } },
      });
      writeFileSync(file, JSON.stringify(videoOnly(["video/*"])));
      const refs = setup({ schemas: { "pages.body": await readSchemaFile("pages.body", file) }, watch: true });
      expect(expectOk(await refs.refused("pages", { body: { clip: "i1" } }))).toHaveLength(1);
      rewrite(videoOnly(["image/*"]));
      expect(expectOk(await refs.refused("pages", { body: { clip: "i1" } }))).toEqual([]);
      rewrite(videoOnly("video/*"));
      expect(expectOk(await refs.refused("pages", { body: { clip: "i1" } }))).toEqual([]);
      expect(expectOk(await refs.refused("pages", { body: { clip: "v1" } }))).toHaveLength(1);
    });

    it("warns once about a refused file and reads it again only after its modification time changes", async () => {
      const dir = tempDir("references-accept-");
      dirs.push(dir);
      const file = join(dir, "body.json");
      const accepting = (accept: unknown) => ({
        type: "object",
        properties: { clip: { type: "string", [REF_KEYWORD]: "media", [ACCEPT_KEYWORD]: accept } },
      });
      const base = Math.floor(Date.now() / 1000) * 1000;
      const writeAt = (schema: unknown, seconds: number): void => {
        writeFileSync(file, JSON.stringify(schema));
        const at = new Date(base + seconds * 1000);
        utimesSync(file, at, at);
      };
      writeFileSync(file, JSON.stringify(accepting(["video/*"])));
      const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
      const refs = createReferencesDefault(
        { targets: TARGETS, schemas: { "pages.body": await readSchemaFile("pages.body", file) }, watch: true },
        fakeContent(),
        createFakePersistence(),
        Date.now,
        filledMedia(),
        (message, data) => warnings.push({ message, ...(data === undefined ? {} : { data }) }),
      );
      writeAt(accepting(["*/png"]), 10);
      for (let save = 0; save < 3; save++)
        expect(expectOk(await refs.refused("pages", { body: { clip: "i1" } }))).toHaveLength(1);
      expect(warnings).toEqual([
        {
          message:
            'references/default: schema "pages.body" keeps its last good version: x-kestrel-accept at #/properties/clip must be a non-empty list of media type patterns such as "video/*" or "video/mp4"',
          data: { schema: "pages.body", path: file },
        },
      ]);
      writeAt(accepting(["image/*"]), 10);
      expect(expectOk(await refs.refused("pages", { body: { clip: "i1" } }))).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      writeAt(accepting(["image/*"]), 20);
      expect(expectOk(await refs.refused("pages", { body: { clip: "i1" } }))).toEqual([]);
      writeAt(accepting("image/*"), 30);
      expectOk(await refs.refused("pages", { body: { clip: "i1" } }));
      expect(warnings).toHaveLength(2);
    });
  });
});

describe("references/default module: the accept config", () => {
  function deps(media: MediaFiles): Deps {
    const providers = new Map<string, unknown>([
      [CONTENT.name, fakeContent()],
      [PERSISTENCE.name, createFakePersistence()],
      [MEDIA.name, media],
    ]);
    return {
      get<T>(contract: Contract<T>): T {
        if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
        return boundaryCast<T>(providers.get(contract.name), "host");
      },
      find: <T>(contract: Contract<T>): T | undefined =>
        boundaryCast<T | undefined>(providers.get(contract.name), "host"),
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    };
  }

  async function check(payload: Record<string, unknown>) {
    const config = configSchema.parse({
      targets: TARGETS,
      schemas: { "pages.body": bodySchema },
      accept: { "pages.hero": ["video/mp4", "video/webm"] },
    });
    const instance = await module.setup(config, deps(filledMedia()));
    return runPipeline(
      definePipeline({ name: "test", steps: ["references.check:pages"] }),
      { body: payload },
      { modules: [{ module, instance }] },
    );
  }

  it("validates the accept config: a list of at least one non-empty pattern per field", () => {
    expect(configSchema.safeParse({ targets: TARGETS, accept: { "pages.hero": ["video/*"] } }).success).toBe(true);
    expect(configSchema.safeParse({ targets: TARGETS, accept: { "pages.hero": [] } }).success).toBe(false);
    expect(configSchema.safeParse({ targets: TARGETS, accept: { "pages.hero": [""] } }).success).toBe(false);
    expect(configSchema.safeParse({ targets: TARGETS, accept: { "pages.hero": "video/*" } }).success).toBe(false);
  });

  it("passes a save whose media files have accepted types", async () => {
    const res = await check({ hero: "v2", body: block({ video: "v1", gallery: ["i1"] }) });
    expect(res.status).toBe(200);
  });

  it("refuses a save with MEDIA_TYPE_NOT_ACCEPTED, giving a reason that names the field and the accepted types and no id", async () => {
    const res = await check({ hero: "i1", body: block({ video: "a1" }) });
    expect(res.status).toBe(400);
    expect(res.code).toBe(MEDIA_TYPE_NOT_ACCEPTED);
    expect(res.retryable).toBe(false);
    expect(res.error).toBe(
      "pages: hero accepts only video/mp4, video/webm; the chosen file is image/png; body 0.props.video accepts only video/*; the chosen file is audio/mpeg",
    );
    expect(res.details?.fields).toEqual([
      { field: "hero", message: "accepts only video/mp4, video/webm; the chosen file is image/png" },
      { field: "body", message: "0.props.video accepts only video/*; the chosen file is audio/mpeg" },
    ]);
    expect(res.details?.refs).toEqual([
      { field: "hero", path: [], to: "media", id: "i1", contentType: "image/png", accept: ["video/mp4", "video/webm"] },
      {
        field: "body",
        path: [0, "props", "video"],
        to: "media",
        id: "a1",
        contentType: "audio/mpeg",
        accept: ["video/*"],
      },
    ]);
    const readable = [
      res.error,
      ...boundaryCast<Array<{ message: string }>>(res.details?.fields, "json").map((f) => f.message),
    ].join(" ");
    expect(readable).not.toMatch(/\bi1\b|\ba1\b/);
  });

  it("answers DANGLING_REF first when a referenced id does not exist", async () => {
    const res = await check({ hero: "gone", clip: "i1", body: block({ video: "i1" }) });
    expect(res.code).toBe("DANGLING_REF");
  });
});
