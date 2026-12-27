import { describe, it, expect } from "vitest";
import { contentContractTests } from "@michaelthielemann/kestrel-contracts/content.contract.test";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import { err, failure } from "@michaelthielemann/kestrel-contracts/errors";
import type { Result } from "@michaelthielemann/kestrel/result";
import { MODEL_COLLECTION } from "./model.ts";
import { SLUG_MAX_LENGTH } from "@michaelthielemann/kestrel-contracts/helpers/content-schema";
import { createContentDefault, validateModel } from "./impl.ts";
import module from "./module.ts";

contentContractTests((model) => createContentDefault(model, createFakePersistence()));

const ctx = (params: Record<string, string> = {}, payload: Record<string, unknown> = {}): Context =>
  createContext({ trigger: { kind: "http", name: "t" }, params, payload });

const resultOf = (step: Result<Context, KestrelError>): Record<string, unknown> =>
  boundaryCast<Record<string, unknown>>(expectOk(step).result, "host");

describe("content/default", () => {
  it("rejects reserved field names and bad type names in the model", () => {
    expect(() => validateModel({ types: { pages: { kind: "multi", fields: { id: "text" } } } })).toThrow(/reserved/);
    expect(() => validateModel({ types: { "Bad Name": { kind: "multi", fields: {} } } })).toThrow(/invalid type name/);
  });

  it("rejects a field name starting with an underscore, which belongs to the system", () => {
    expect(() => validateModel({ types: { pages: { kind: "multi", fields: { _events: "text" } } } })).toThrow(
      'content/default: field name "_events" of "pages" is reserved – names starting with "_" belong to the system',
    );
    expect(() => validateModel({ types: { pages: { kind: "multi", fields: { _locale: "text" } } } })).toThrow(
      /reserved/,
    );
  });

  it("rejects enums without options and localized fields without locales", () => {
    expect(() => validateModel({ types: { pages: { kind: "multi", fields: { status: { type: "enum" } } } } })).toThrow(
      /needs options/,
    );
    expect(() =>
      validateModel({ types: { pages: { kind: "multi", fields: { title: { type: "text", localized: true } } } } }),
    ).toThrow(/locales/);
    expect(() => validateModel({ locales: ["de"], types: {} })).toThrow(/defaultLocale/);
    expect(() => validateModel({ types: { pages: { kind: "multi", fields: { hero: { type: "ref" } } } } })).toThrow(
      /needs a target/,
    );
  });

  it("rejects an unknown sort field with VALIDATION, not a thrown error", async () => {
    const content = await createContentDefault(
      { types: { notes: { kind: "multi", fields: { text: "text" } } } },
      createFakePersistence(),
    );
    const error = expectErr(await content.list("notes", {}, { sort: { nope: "asc" } }), "VALIDATION");
    expect(error.status).toBe(400);
    expect(error.message).toMatch(/unknown sort field "nope"/);
    expect(expectOk(await content.list("notes", {}, { sort: { updatedAt: "desc" } }))).toMatchObject({ total: 0 });
  });

  it("treats names of Object.prototype members as unknown fields in sorts and in written data", async () => {
    const content = await createContentDefault(
      { types: { notes: { kind: "multi", fields: { text: "text" } } } },
      createFakePersistence(),
    );
    for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"]) {
      const sort = expectErr(await content.list("notes", {}, { sort: { [name]: "asc" } }), "VALIDATION");
      expect(sort.message, name).toMatch(/unknown sort field/);
      const written = expectErr(
        await content.create(
          "notes",
          Object.fromEntries([
            ["text", "x"],
            [name, "y"],
          ]),
        ),
        "VALIDATION",
      );
      expect(written.details, name).toMatchObject({ fields: [{ field: name, message: "unknown field" }] });
    }
  });

  it("answers a type named like an Object.prototype member as unknown, and a filter on such a field as unknown", async () => {
    const content = await createContentDefault(
      { types: { notes: { kind: "multi", fields: { text: "text" } } } },
      createFakePersistence(),
    );
    for (const name of ["constructor", "toString", "__proto__"]) {
      await expect(content.list(name), name).rejects.toThrow(`unknown type "${name}"`);
      await expect(content.get(name, "x"), name).rejects.toThrow(`unknown type "${name}"`);
      await expect(content.list("notes", { [name]: "x" }), name).rejects.toThrow(
        `unknown field "${name}" in filter for "notes"`,
      );
    }
  });

  it("passes a persistence conflict on a column that is no declared field through unchanged", async () => {
    const db = createFakePersistence();
    const conflict = failure("CONFLICT", "duplicate", { details: { field: "constructor" } });
    const content = await createContentDefault(
      { types: { notes: { kind: "multi", fields: { text: "text" } } } },
      {
        ...db,
        createOne: async (collection, data) =>
          collection === MODEL_COLLECTION ? db.createOne(collection, data) : err(conflict),
      },
    );
    expect(expectErr(await content.create("notes", { text: "x" }), "CONFLICT")).toBe(conflict);
  });

  it("uses the injected clock for timestamps", async () => {
    const content = await createContentDefault(
      { types: { notes: { kind: "multi", fields: { text: "text" } } } },
      createFakePersistence(),
      () => 42,
    );
    expect(expectOk(await content.create("notes", { text: "x" }))).toMatchObject({ createdAt: 42, updatedAt: 42 });
  });

  describe("date values", () => {
    const events = { types: { events: { kind: "multi" as const, fields: { at: "date" as const } } } };
    const stored = async (value: unknown) => {
      const content = await createContentDefault(events, createFakePersistence());
      return await content.create("events", { at: value });
    };

    it("stores milliseconds, an ISO string with Z or an offset, and a plain date as the instant they name", async () => {
      expect(expectOk(await stored(1_700_000_000_000))).toMatchObject({ at: 1_700_000_000_000 });
      expect(expectOk(await stored("2024-05-01T10:00:00Z"))).toMatchObject({ at: Date.UTC(2024, 4, 1, 10) });
      expect(expectOk(await stored("2024-05-01T12:00:00.500+02:00"))).toMatchObject({
        at: Date.UTC(2024, 4, 1, 10, 0, 0, 500),
      });
      expect(expectOk(await stored("2024-05-01T05:30-04:30"))).toMatchObject({ at: Date.UTC(2024, 4, 1, 10) });
      expect(expectOk(await stored("2024-05-01"))).toMatchObject({ at: Date.UTC(2024, 4, 1) });
    });

    it("refuses every string that is not a plain date or an ISO date-time with an offset, whatever time zone the server runs in", async () => {
      const zone = process.env.TZ;
      process.env.TZ = "Europe/Berlin";
      try {
        const refused = [
          "2024-05-01T10:00",
          "2024-05-01T10:00:00",
          "2024-05-01T10:00:00.250",
          "2024-05-01 10:00:00",
          "2024-05-01t10:00",
          "2024-05-01T10:00z",
          "2024-05-01 10:00:00Z",
          "May 1, 2024 10:00",
          "2024/05/01 10:00",
          "Wed May 01 2024",
          "Wed, 01 May 2024 10:00:00 GMT",
          "2024-05-01T10:00:00+0200",
          "2024-05-01T10:00:00+02",
        ];
        for (const value of refused) {
          const error = expectErr(await stored(value), "VALIDATION");
          expect(error.details, value).toMatchObject({
            fields: [{ field: "at", message: "expected an ISO date with offset or milliseconds" }],
          });
        }
        expect(expectOk(await stored("2024-05-01T10:00:00.250+00:00"))).toMatchObject({
          at: Date.UTC(2024, 4, 1, 10, 0, 0, 250),
        });
      } finally {
        if (zone === undefined) delete process.env.TZ;
        else process.env.TZ = zone;
      }
    });

    it("still refuses a string that is no date and a value of another type", async () => {
      for (const value of ["tomorrow", "", true, {}]) expectErr(await stored(value), "VALIDATION");
    });

    it("refuses a day that does not exist on the calendar instead of rolling it into the next month", async () => {
      for (const value of ["2024-02-30", "2023-02-29", "2024-04-31T10:00Z", "2024-13-01"])
        expectErr(await stored(value), "VALIDATION");
      expect(expectOk(await stored("2024-02-29"))).toMatchObject({ at: Date.UTC(2024, 1, 29) });
    });
  });

  it("stores a slug of the greatest length and refuses a longer one, naming the bound", async () => {
    const content = await createContentDefault(
      { types: { pages: { kind: "multi", fields: { slug: { type: "slug" } } } } },
      createFakePersistence(),
    );
    expectOk(await content.create("pages", { slug: "a".repeat(SLUG_MAX_LENGTH) }));
    const error = expectErr(await content.create("pages", { slug: "a".repeat(SLUG_MAX_LENGTH + 1) }), "VALIDATION");
    expect(error.details).toMatchObject({
      fields: [{ field: "slug", message: "is longer than 255 characters; shorten it" }],
    });
  });

  it("counts a character of a slug outside the first 65536 once, so such a slug is refused for its form", async () => {
    const content = await createContentDefault(
      { types: { pages: { kind: "multi", fields: { slug: { type: "slug" } } } } },
      createFakePersistence(),
    );
    const messageOf = async (length: number) =>
      expectErr(await content.create("pages", { slug: "\u{1F600}".repeat(length) }), "VALIDATION").details;
    expect(await messageOf(SLUG_MAX_LENGTH)).toMatchObject({
      fields: [{ field: "slug", message: 'expected a slug like "my-page"' }],
    });
    expect(await messageOf(SLUG_MAX_LENGTH + 1)).toMatchObject({
      fields: [{ field: "slug", message: "is longer than 255 characters; shorten it" }],
    });
  });

  it("maps a unique constraint that slips past the pre-check to the same field error", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(
      {
        locales: ["de", "en"],
        defaultLocale: "de",
        types: {
          pages: { kind: "multi", fields: { slug: { type: "slug", required: true, unique: true, localized: true } } },
        },
      },
      db,
    );
    const results = await Promise.all([
      content.create("pages", { slug: "home" }),
      content.create("pages", { slug: "home" }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const failed = results.find((r) => !r.ok);
    expect(failed && !failed.ok ? failed.error : null).toMatchObject({
      code: "VALIDATION",
      status: 400,
      message: 'pages: slug must be unique, "home" exists',
      details: { fields: [{ field: "slug", message: 'must be unique, "home" exists' }] },
    });
    expectOk(await content.create("pages", { slug: "home" }, { locale: "en" }));
    expectErr(await db.createOne("pages", { slug__de: "home" }), "CONFLICT");
  });

  describe("removeTranslation step", () => {
    const model = {
      locales: ["de", "en"],
      defaultLocale: "de",
      types: {
        pages: {
          kind: "multi" as const,
          fields: {
            slug: { type: "slug" as const, required: true, localized: true },
            title: { type: "text" as const, localized: true },
          },
        },
      },
    };

    it("answers VALIDATION for an unknown locale, NOT_FOUND for a missing translation and CONFLICT for the last one", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const doc = expectOk(await content.create("pages", { slug: "a", title: "A" }));
      expectOk(await content.update("pages", doc.id, { slug: "a-en" }, { locale: "en" }));
      const step = module.steps!(content).removeTranslation("pages");

      expect(expectErr(await step(ctx({ id: doc.id })), "VALIDATION").message).toBe("missing locale");
      expect(expectErr(await step(ctx({ id: doc.id, locale: "fr" })), "VALIDATION").message).toBe(
        'pages: locale unknown locale "fr"',
      );
      expect(expectErr(await step(ctx({ id: "nope", locale: "en" })), "NOT_FOUND").message).toBe(
        "pages/nope not found",
      );
      expect(resultOf(await step(ctx({ id: doc.id, locale: "en" })))).toMatchObject({
        slug: "a",
        _translations: { de: true, en: false },
      });
      expect(expectErr(await step(ctx({ id: doc.id, locale: "en" })), "NOT_FOUND").message).toMatch(
        /has no en translation/,
      );
      const last = expectErr(await step(ctx({ id: doc.id, locale: "de" })), "CONFLICT");
      expect(last.status).toBe(409);
      expect(last.message).toMatch(/last translation – remove the document/);
      expect(last.details).toEqual({ reason: "lastTranslation" });
      expect(expectErr(await step(ctx()), "VALIDATION").message).toBe("missing id");
    });
  });

  describe("validation failures", () => {
    const model = {
      types: {
        pages: {
          kind: "multi" as const,
          fields: { slug: { type: "slug" as const, required: true, unique: true }, title: { type: "text" as const } },
        },
      },
    };

    it("passes the field errors of the validate step as details", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const validate = module.steps!(content).validate("pages");
      const error = expectErr(await validate(ctx({}, { title: "x" })), "VALIDATION");
      expect(error.details).toEqual({ fields: [{ field: "slug", message: "required" }] });
      expect(error.message).toBe("pages: slug required");
      expect(expectOk(await validate(ctx({}, { slug: "home" }))).result).toBeUndefined();
    });

    it("passes the field errors of a rejected create as details", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      expectOk(await content.create("pages", { slug: "home" }));
      const create = module.steps!(content).create("pages");
      const error = expectErr(await create(ctx({}, { slug: "home" })), "VALIDATION");
      expect(error.details).toEqual({ fields: [{ field: "slug", message: 'must be unique, "home" exists' }] });
      expect(error.message).toBe('pages: slug must be unique, "home" exists');
    });

    it("refuses an explicit null on a required field that is not localized in an update, with rejectNullRequired", async () => {
      const localized = {
        locales: ["de", "en"],
        defaultLocale: "de",
        types: {
          pages: {
            kind: "multi" as const,
            fields: {
              slug: { type: "slug" as const, required: true },
              title: { type: "text" as const, required: true, localized: true },
              note: "text" as const,
            },
          },
        },
      };
      const content = await createContentDefault(localized, createFakePersistence(), Date.now, {
        rejectNullRequired: true,
      });
      const page = expectOk(await content.create("pages", { slug: "home", title: "Home" }));
      const error = expectErr(await content.update("pages", page.id, { slug: null }), "VALIDATION");
      expect(error.details).toEqual({ fields: [{ field: "slug", message: "required" }] });
      expect(content.validate("pages", { slug: null }, "update")).toEqual({
        ok: false,
        errors: [{ field: "slug", message: "required" }],
      });
      expect(expectOk(await content.get("pages", page.id))).toMatchObject({ slug: "home" });
      expect(expectOk(await content.update("pages", page.id, { title: "Zuhause" }))).toMatchObject({ slug: "home" });
      expect(expectOk(await content.update("pages", page.id, { title: null, note: null }))).toMatchObject({
        title: null,
        note: null,
      });
    });

    it("accepts that null in an update without the option", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const page = expectOk(await content.create("pages", { slug: "home" }));
      expect(expectOk(await content.update("pages", page.id, { slug: null }))).toMatchObject({ slug: null });
    });

    it("answers NOT_FOUND when the updated document does not exist", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const update = module.steps!(content).update("pages");
      expect(expectErr(await update(ctx({ id: "nope" }, { title: "x" })), "NOT_FOUND").message).toBe(
        "pages/nope not found",
      );
      expect(expectErr(await update(ctx({}, { title: "x" })), "VALIDATION").message).toBe("missing id");
    });
  });

  describe("list step", () => {
    const model = { types: { notes: { kind: "multi" as const, fields: { text: "text" as const } } } };
    const listStep = async (maxLimit = 200) => {
      const content = { ...(await createContentDefault(model, createFakePersistence())), maxLimit };
      return module.steps!(content).list("notes");
    };

    it("answers VALIDATION to a sort by a member of Object.prototype", async () => {
      const list = await listStep();
      for (const sort of ["constructor", "-constructor", "toString", "__proto__"]) {
        expect(expectErr(await list(ctx({}, { sort })), "VALIDATION").status, sort).toBe(400);
      }
    });

    it("rejects a non-integer limit, an oversized limit, a negative offset and an unknown sort field with VALIDATION", async () => {
      const list = await listStep(50);
      expect(expectErr(await list(ctx({}, { limit: "abc" })), "VALIDATION").message).toBe(
        "content/default: limit must be an integer",
      );
      expect(expectErr(await list(ctx({}, { limit: "1.5" })), "VALIDATION").message).toBe(
        "content/default: limit must be an integer",
      );
      expect(expectErr(await list(ctx({}, { limit: "0" })), "VALIDATION").message).toBe(
        "content/default: limit must be at least 1",
      );
      expect(expectErr(await list(ctx({}, { limit: "51" })), "VALIDATION").message).toBe(
        "content/default: limit must not exceed 50",
      );
      expect(expectErr(await list(ctx({}, { offset: "x" })), "VALIDATION").message).toBe(
        "content/default: offset must be an integer",
      );
      expect(expectErr(await list(ctx({}, { offset: "-1" })), "VALIDATION").message).toBe(
        "content/default: offset must not be negative",
      );
      const sort = expectErr(await list(ctx({}, { sort: "nope" })), "VALIDATION");
      expect(sort.status).toBe(400);
      expect(sort.message).toMatch(/^content\/default: unknown sort field "nope"/);
    });

    it("accepts valid list parameters and an absent one", async () => {
      const list = await listStep(50);
      expect(resultOf(await list(ctx({}, { limit: "50", offset: "0", sort: "-updatedAt" })))).toMatchObject({
        items: [],
        total: 0,
      });
      expect(resultOf(await list(ctx({}, { limit: 10 })))).toMatchObject({ items: [], total: 0 });
      expect(resultOf(await list(ctx()))).toMatchObject({ items: [], total: 0 });
    });

    it("describes limit with the configured maximum", async () => {
      const content = { ...(await createContentDefault(model, createFakePersistence())), maxLimit: 25 };
      expect(module.describe!(content).list("notes").query?.limit).toEqual({
        type: "integer",
        minimum: 1,
        maximum: 25,
      });
    });
  });

  describe("get step", () => {
    const model = {
      locales: ["de", "en"],
      defaultLocale: "de",
      types: {
        pages: {
          kind: "multi" as const,
          fields: {
            slug: { type: "slug" as const, required: true },
            status: { type: "enum" as const, options: ["draft", "published"], localized: true },
          },
        },
      },
    };

    it("enforces the fixed filter: a published page is returned, a draft and an unpublished locale both NOT_FOUND", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const published = expectOk(await content.create("pages", { slug: "a", status: "published" }));
      expectOk(await content.update("pages", published.id, { status: "published" }, { locale: "en" }));
      const draft = expectOk(await content.create("pages", { slug: "b", status: "draft" }));
      const deOnly = expectOk(await content.create("pages", { slug: "c", status: "published" }));
      const get = module.steps!(content).get("pages?status=published");
      expect(resultOf(await get(ctx({ id: published.id })))).toMatchObject({ slug: "a", status: "published" });
      expectErr(await get(ctx({ id: draft.id })), "NOT_FOUND");
      expectErr(await get(ctx({ id: deOnly.id, locale: "en" })), "NOT_FOUND");
    });

    it("answers VALIDATION for an unknown locale", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const doc = expectOk(await content.create("pages", { slug: "a", status: "published" }));
      const error = expectErr(
        await module.steps!(content).get("pages")(ctx({ id: doc.id, locale: "fr" })),
        "VALIDATION",
      );
      expect(error.status).toBe(400);
      expect(error.message).toMatch(/unknown locale "fr"/);
    });

    it("keeps _locales at the default locale too when fallback=true and no filter is fixed", async () => {
      const content = await createContentDefault(model, createFakePersistence());
      const doc = expectOk(await content.create("pages", { slug: "a", status: "published" }));
      const result = resultOf(await module.steps!(content).get("pages?fallback=true")(ctx({ id: doc.id })));
      expect(result._locales).toEqual({ status: "de" });
    });

    it("returns an empty document instead of NOT_FOUND for a single type that was never set", async () => {
      const single = {
        ...model,
        types: { settings: { kind: "single" as const, fields: { title: { type: "text" as const, localized: true } } } },
      };
      const content = await createContentDefault(single, createFakePersistence());
      const steps = module.steps!(content);
      const get = steps.get("settings");
      expect(resultOf(await get(ctx({ id: "" })))).toEqual({ title: null, _translations: { de: false, en: false } });
      expect(resultOf(await steps.get("settings?fallback=true")(ctx({ id: "", locale: "en" })))).toEqual({
        title: null,
        _locales: {},
        _translations: { de: false, en: false },
      });
      expectOk(await content.set("settings", { title: "Hi" }));
      expect(resultOf(await get(ctx({ id: "" })))).toMatchObject({ title: "Hi" });
      const fresh = await createContentDefault(single, createFakePersistence());
      expectErr(await module.steps!(fresh).get("settings?title=Hi")(ctx({ id: "" })), "NOT_FOUND");
      expect(resultOf(await steps.get("settings?title=Hi")(ctx({ id: "" })))).toMatchObject({ title: "Hi" });
      const noLocales = await createContentDefault(
        { types: { settings: { kind: "single" as const, fields: { title: "text" as const } } } },
        createFakePersistence(),
      );
      expect(resultOf(await module.steps!(noLocales).get("settings")(ctx({ id: "" })))).toEqual({ title: null });
    });

    it("declares params.id only for multi types", async () => {
      const content = await createContentDefault(
        {
          ...model,
          types: { ...model.types, settings: { kind: "single" as const, fields: { title: "text" as const } } },
        },
        createFakePersistence(),
      );
      const described = module.describe!({ ...content, maxLimit: 200 });
      expect(described.get("pages").reads).toEqual(["params.id"]);
      expect(described.get("settings").reads).toEqual([]);
      expect(described.get("settings").errors).toEqual({ 400: "unknown locale" });
      expect(described.get("settings?title=Hi").errors).toEqual({ 400: "unknown locale", 404: "not found" });
    });
  });

  describe("transient persistence failures", () => {
    const model = {
      locales: ["de", "en"],
      defaultLocale: "de",
      types: {
        notes: { kind: "multi" as const, fields: { text: { type: "text" as const, required: true, localized: true } } },
        settings: { kind: "single" as const, fields: { title: "text" as const } },
      },
    };

    it("every contract-backed step answers a retryable 503", async () => {
      const db = createFakePersistence();
      const content = { ...(await createContentDefault(model, db)), maxLimit: 200 };
      const steps = module.steps!(content);
      const note = expectOk(await content.create("notes", { text: "x" }));
      const calls: Array<() => Promise<Result<Context, KestrelError>>> = [
        () => steps.create("notes")(ctx({}, { text: "x" })),
        () => steps.set("settings")(ctx({}, { title: "x" })),
        () => steps.get("notes")(ctx({ id: note.id })),
        () => steps.list("notes")(ctx()),
        () => steps.update("notes")(ctx({ id: note.id }, { text: "y" })),
        () => steps.remove("notes")(ctx({ id: note.id })),
        () => steps.removeTranslation("notes")(ctx({ id: note.id, locale: "en" })),
      ];
      for (const call of calls) {
        db.failNext("TRANSIENT");
        const error = expectErr(await call(), "TRANSIENT");
        expect(error.status).toBe(503);
        expect(error.retryable).toBe(true);
      }
    });
  });
});

describe("content/default: writes that expect the updatedAt the caller read", () => {
  const model = {
    locales: ["de", "en"],
    defaultLocale: "de",
    types: {
      pages: {
        kind: "multi" as const,
        fields: { title: { type: "text" as const, localized: true }, rank: { type: "number" as const } },
      },
      redirects: { kind: "single" as const, fields: { rules: { type: "json" as const } } },
    },
  };
  const ticking = () => {
    let at = 1000;
    return () => (at += 10);
  };

  it("update refuses a stale expectedUpdatedAt with CONFLICT and writes nothing", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const read = expectOk(await content.create("pages", { title: "A", rank: 1 }));
    const theirs = expectOk(await content.update("pages", read.id, { rank: 2 }));
    const stale = expectErr(
      await content.guarded.update("pages", read.id, { rank: 3 }, { expectedUpdatedAt: read.updatedAt }),
      "CONFLICT",
    );
    expect(stale.status).toBe(409);
    expect(stale.details).toEqual({ reason: "stale", updatedAt: theirs.updatedAt });
    expect(expectOk(await content.get("pages", read.id))).toMatchObject({ rank: 2, updatedAt: theirs.updatedAt });
  });

  it("update writes with the current expectedUpdatedAt and without one", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const read = expectOk(await content.create("pages", { title: "A", rank: 1 }));
    const mine = expectOk(
      await content.guarded.update("pages", read.id, { rank: 2 }, { expectedUpdatedAt: read.updatedAt }),
    );
    expect(mine).toMatchObject({ rank: 2 });
    expect(mine.updatedAt).toBeGreaterThan(read.updatedAt);
    expect(expectOk(await content.guarded.update("pages", read.id, { rank: 3 }))).toMatchObject({ rank: 3 });
    expect(expectOk(await content.update("pages", read.id, { rank: 4 }))).toMatchObject({ rank: 4 });
  });

  it("update of a missing document stays NOT_FOUND with an expectedUpdatedAt", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    expectErr(await content.guarded.update("pages", "nope", { rank: 1 }, { expectedUpdatedAt: 1 }), "NOT_FOUND");
  });

  it("a write in another locale makes the token of the whole document stale", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const read = expectOk(await content.create("pages", { title: "A" }));
    expectOk(await content.update("pages", read.id, { title: "A-en" }, { locale: "en" }));
    expectErr(
      await content.guarded.update(
        "pages",
        read.id,
        { title: "B" },
        { locale: "de", expectedUpdatedAt: read.updatedAt },
      ),
      "CONFLICT",
    );
    expect(expectOk(await content.get("pages", read.id))).toMatchObject({ title: "A" });
  });

  it("checks and writes in one statement, so a write that lands after the read still wins", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(model, db, ticking());
    const read = expectOk(await content.create("pages", { title: "A", rank: 1 }));
    let raced = false;
    const racing = await createContentDefault(
      model,
      {
        ...db,
        updateMany: async (collection, filter, patch) => {
          if (!raced) {
            raced = true;
            expectOk(await content.update("pages", read.id, { rank: 2 }));
          }
          return db.updateMany(collection, filter, patch);
        },
      },
      ticking(),
    );
    expectErr(
      await racing.guarded.update("pages", read.id, { rank: 3 }, { expectedUpdatedAt: read.updatedAt }),
      "CONFLICT",
    );
    expect(expectOk(await content.get("pages", read.id))).toMatchObject({ rank: 2 });
  });

  it("answers a guarded save with its own state, so a write that lands right after it makes the next save stale", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(model, db, ticking());
    const read = expectOk(await content.create("pages", { title: "A", rank: 1 }));
    let armed = false;
    const delayed = await createContentDefault(
      model,
      {
        ...db,
        updateMany: async (collection, filter, patch) => {
          const hits = await db.updateMany(collection, filter, patch);
          armed = true;
          return hits;
        },
        findOne: async (collection, filter) => {
          if (armed) {
            armed = false;
            expectOk(await content.update("pages", read.id, { rank: 9 }));
          }
          return db.findOne(collection, filter);
        },
      },
      ticking(),
    );
    const mine = expectOk(
      await delayed.guarded.update("pages", read.id, { rank: 2 }, { expectedUpdatedAt: read.updatedAt }),
    );
    expect(mine).toMatchObject({ rank: 2, title: "A" });
    expectErr(
      await delayed.guarded.update("pages", read.id, { rank: 3 }, { expectedUpdatedAt: mine.updatedAt }),
      "CONFLICT",
    );
    expect(expectOk(await content.get("pages", read.id))).toMatchObject({ rank: 9 });
  });

  it("the update step refuses an expectedUpdatedAt that is not a non-negative integer when called directly", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const read = expectOk(await content.create("pages", { title: "A" }));
    const step = module.steps!(content).update("pages");
    for (const value of ["", "abc", "1.5", "-1", " 1"]) {
      const context = createContext({
        trigger: { kind: "http", name: "t" },
        params: { id: read.id },
        query: { expectedUpdatedAt: value },
        body: { rank: 1 },
      });
      expect(expectErr(await step(context), "VALIDATION").message, JSON.stringify(value)).toMatch(
        /expectedUpdatedAt must be/,
      );
    }
    const current = createContext({
      trigger: { kind: "http", name: "t" },
      params: { id: read.id },
      query: { expectedUpdatedAt: String(read.updatedAt) },
      body: { rank: 1 },
    });
    expect(resultOf(await step(current))).toMatchObject({ rank: 1 });
  });

  it("set refuses a stale expectedUpdatedAt and replaces with the current one", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const read = expectOk(await content.set("redirects", { rules: [{ from: "/a", to: "/b" }] }));
    const theirs = expectOk(
      await content.set("redirects", {
        rules: [
          { from: "/a", to: "/b" },
          { from: "/c", to: "/d" },
        ],
      }),
    );
    const stale = expectErr(
      await content.guarded.set(
        "redirects",
        { rules: [{ from: "/e", to: "/f" }] },
        { expectedUpdatedAt: read.updatedAt },
      ),
      "CONFLICT",
    );
    expect(stale.details).toEqual({ reason: "stale", updatedAt: theirs.updatedAt });
    expect(expectOk(await content.get("redirects"))).toMatchObject({ rules: theirs.rules });
    const mine = expectOk(
      await content.guarded.set("redirects", { rules: [] }, { expectedUpdatedAt: theirs.updatedAt }),
    );
    expect(mine).toMatchObject({ rules: [] });
  });

  it("set on a single that was never stored refuses an expectedUpdatedAt and creates the document without one", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const stale = expectErr(
      await content.guarded.set("redirects", { rules: [] }, { expectedUpdatedAt: 5 }),
      "CONFLICT",
    );
    expect(stale.details).toEqual({ reason: "stale", updatedAt: null });
    expect(expectOk(await content.get("redirects"))).toBeNull();
    expect(expectOk(await content.guarded.set("redirects", { rules: [] }))).toMatchObject({ rules: [] });
  });

  it("removeTranslation refuses a stale expectedUpdatedAt and keeps the translation", async () => {
    const content = await createContentDefault(model, createFakePersistence(), ticking());
    const created = expectOk(await content.create("pages", { title: "A" }));
    const read = expectOk(await content.update("pages", created.id, { title: "A-en" }, { locale: "en" }));
    const theirs = expectOk(await content.update("pages", created.id, { rank: 7 }));
    const stale = expectErr(
      await content.guarded.removeTranslation("pages", created.id, "en", { expectedUpdatedAt: read.updatedAt }),
      "CONFLICT",
    );
    expect(stale.details).toEqual({ reason: "stale", updatedAt: theirs.updatedAt });
    expect(expectOk(await content.get("pages", created.id, { locale: "en" }))).toMatchObject({ title: "A-en" });
    const removed = expectOk(
      await content.guarded.removeTranslation("pages", created.id, "en", { expectedUpdatedAt: theirs.updatedAt }),
    );
    expect(removed._translations).toEqual({ de: true, en: false });
    expectErr(await content.guarded.removeTranslation("pages", "nope", "en", { expectedUpdatedAt: 1 }), "NOT_FOUND");
  });

  it("gives two saves within the same millisecond different updatedAt values", async () => {
    const content = await createContentDefault(model, createFakePersistence(), () => 42);
    const page = expectOk(await content.create("pages", { title: "A" }));
    const first = expectOk(await content.update("pages", page.id, { rank: 1 }));
    const second = expectOk(await content.update("pages", page.id, { title: "A-en" }, { locale: "en" }));
    const removed = expectOk(await content.removeTranslation("pages", page.id, "en"));
    expect([page.updatedAt, first.updatedAt, second.updatedAt, removed.updatedAt]).toEqual([42, 43, 44, 45]);
    const single = expectOk(await content.set("redirects", { rules: [] }));
    const again = expectOk(await content.set("redirects", { rules: [] }));
    expect(again.updatedAt).toBe(single.updatedAt + 1);
  });
});

describe("content/default: locale codes with a region", () => {
  const modelOf = (locales: string[]) => ({
    locales,
    defaultLocale: locales[0] ?? "de",
    types: {
      pages: {
        kind: "multi" as const,
        fields: { title: { type: "text" as const, localized: true }, note: "text" as const },
      },
    },
  });

  it("stores a localized field of de-CH in the column title__de_CH and reads it back under de-CH", async () => {
    const db = createFakePersistence();
    const content = await createContentDefault(modelOf(["de-CH", "fr-CH"]), db);
    const page = expectOk(await content.create("pages", { title: "Grüezi" }, { locale: "de-CH" }));
    expectOk(await content.update("pages", page.id, { title: "Salut" }, { locale: "fr-CH" }));
    const row = expectOk(await db.findOne<Document>("pages", { id: page.id }));
    expect(row).toMatchObject({ title__de_CH: "Grüezi", title__fr_CH: "Salut" });
    expect(Object.keys(row ?? {})).not.toContain("title__de-CH");
    expect(expectOk(await content.get("pages", page.id, { locale: "de-CH" }))).toMatchObject({
      title: "Grüezi",
      _translations: { "de-CH": true, "fr-CH": true },
    });
    expect(expectOk(await content.list("pages", { title: "Salut" }, { locale: "fr-CH" })).total).toBe(1);
  });

  it("rejects a code outside letters, digits, underscore and hyphen, naming the code", () => {
    expect(() => validateModel(modelOf(["de", "de.CH"]))).toThrow(/locale "de\.CH"/);
    expect(() => validateModel(modelOf(["de", "en US"]))).toThrow(/locale "en US"/);
  });

  it("accepts every code that is a column name today, and region codes", () => {
    expect(() => validateModel(modelOf(["de_CH", "fr-CH", "en", "ZH-hant"]))).not.toThrow();
  });

  it("rejects a code outside the pattern when no field is localized too, naming the code", () => {
    const model = {
      locales: ["de.CH"],
      defaultLocale: "de.CH",
      types: { pages: { kind: "multi" as const, fields: { title: "text" as const } } },
    };
    expect(() => validateModel(model)).toThrow(/locale "de\.CH"/);
  });

  it("rejects the field names sortable and filter, naming the type and the field", () => {
    for (const name of ["sortable", "filter"]) {
      const model = { types: { pages: { kind: "multi" as const, fields: { [name]: "text" as const } } } };
      expect(() => validateModel(model)).toThrow(new RegExp(`field name "${name}" of "pages" is reserved`));
    }
  });

  it("rejects codes that map to the same column, naming both, from createContentDefault too", async () => {
    expect(() => validateModel(modelOf(["de-CH", "de_CH"]))).toThrow(/"de-CH" and "de_CH"/);
    expect(() => validateModel(modelOf(["de-CH", "de-ch"]))).toThrow(/"de-CH" and "de-ch"/);
    await expect(createContentDefault(modelOf(["de-CH", "de-ch"]), createFakePersistence())).rejects.toThrow(
      /"de-CH" and "de-ch"/,
    );
  });

  it("does not compare the codes of a model without a localized field", () => {
    const model = {
      locales: ["de-CH", "de_CH"],
      defaultLocale: "de-CH",
      types: { pages: { kind: "multi" as const, fields: { title: "text" as const } } },
    };
    expect(() => validateModel(model)).not.toThrow();
  });
});
