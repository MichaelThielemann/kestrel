import { describe, expect, it } from "vitest";
import type { Context } from "@michaelthielemann/kestrel/context";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { KeptFields } from "../keptFields.ts";
import { noteCorrections, withCorrections } from "./corrections.ts";
import {
  heldFields,
  isKept,
  keptFailure,
  partedGaps,
  refusedKept,
  refusedSentFields,
  withoutKept,
  withoutKeptCorrections,
} from "./kept-fields.ts";

const kept: KeptFields = { except: ["title", "updatedAt"] };
const FIELDS = ["title", "remark", "sku"];

describe("kept fields", () => {
  it("keeps every field but those named, so that one nobody named is kept too, and none where nothing says so", () => {
    expect(FIELDS.filter((field) => isKept(kept, field))).toEqual(["remark", "sku"]);
    expect(FIELDS.filter((field) => isKept(undefined, field))).toEqual([]);
  });

  it("completes what was sent with the stored values, and with null where nothing is stored", () => {
    expect(heldFields(kept, FIELDS, { title: "Alt", remark: "r", id: "1" }, { title: "Neu" })).toEqual({
      remark: "r",
      sku: null,
    });
    expect(heldFields(kept, FIELDS, null, {})).toEqual({ remark: null, sku: null });
    expect(heldFields(kept, FIELDS, { remark: "r" }, { remark: "given", sku: undefined })).toEqual({ sku: null });
    expect(heldFields(undefined, FIELDS, { remark: "r" }, {})).toEqual({});
    expect(withoutKept(kept, { title: "Neu", remark: "r" })).toEqual({ title: "Neu" });
    expect(withoutKept(undefined, { title: "Neu", remark: "r" })).toEqual({ title: "Neu", remark: "r" });
  });

  it("refuses a request that sends one, null included, and names what it sent", () => {
    expect(
      refusedSentFields(
        { keptFields: kept, body: { title: "Neu", remark: "r", sku: null, locale: "de" } },
        "posts",
        FIELDS,
      ),
    ).toMatchObject({
      code: "VALIDATION",
      message:
        'posts: nothing was written, because the request sends "remark", "sku", which this account must not change',
      details: { reason: "kept-field", fields: [{ field: "remark" }, { field: "sku" }] },
    });
    expect(
      refusedSentFields({ keptFields: kept, body: { title: "Neu", locale: "de" } }, "posts", FIELDS),
    ).toBeUndefined();
    expect(refusedSentFields({ body: { remark: "r" } }, "posts", FIELDS)).toBeUndefined();
    expect(
      refusedSentFields({ keptFields: { ...kept, whole: true }, body: { remark: "r" } }, "posts", FIELDS),
    ).toBeUndefined();
  });

  it("names a field the request did not send in the cause alone", () => {
    const refusal = keptFailure("kept-required", "posts: nothing was written", ["remark"], {
      outcome: "; the entry stays as it is",
    });
    expect(refusal.message).toBe(
      "posts: nothing was written, because a required field is empty that this account must not change; the entry stays as it is",
    );
    expect(refusal.details).toEqual({ reason: "kept-required" });
    expect(String(refusal.cause)).toContain("remark");
    expect(refusal.hint).toBe("have the field filled by an account that may change every field");
  });

  it("tells a refused value the request sent from one that is stored", () => {
    expect(
      refusedKept({ keptFields: kept, body: { remark: "r" } }, "posts", ["remark"], "remark is too long")?.details,
    ).toMatchObject({ reason: "kept-field" });
    expect(
      refusedKept(
        { keptFields: { ...kept, whole: true }, body: { remark: "r" } },
        "posts",
        ["title", "remark"],
        "remark is too long",
      )?.details,
    ).toEqual({ reason: "kept-invalid" });
    expect(refusedKept({ keptFields: kept, body: {} }, "posts", ["title"], "title is too long")).toBeUndefined();
    expect(refusedKept({ body: { remark: "r" } }, "posts", ["remark"], "remark is too long")).toBeUndefined();
  });

  it("leaves the corrections in them out of what the answer merges", () => {
    const at = (path: string) => ({ path, value: "a", changes: ["edge-white-space" as const] });
    const noted = noteCorrections(boundaryCast<Context>({ keptFields: kept, params: {}, payload: {} }, "host"), [
      at("/title"),
      at("/remark/0/text"),
      at("/sku"),
    ]);
    const answered = (ctx: Context) => withCorrections(withoutKeptCorrections(ctx), {})._corrected;
    expect(answered(noted)).toEqual({
      corrections: [{ path: "/title", written: "a", changes: ["edge-white-space"] }],
      total: 1,
    });
    const { keptFields: _all, ...open } = noted;
    void _all;
    expect(answered(boundaryCast<Context>(open, "host"))).toMatchObject({
      corrections: [{ path: "/title" }, { path: "/remark/0/text" }, { path: "/sku" }],
      total: 3,
    });
  });

  it("judges by every gap and shows only those outside them", () => {
    const rules = {
      type: "posts",
      fields: { title: { type: "text" as const, required: true }, remark: { type: "text" as const, required: true } },
    };
    const documents = [{ locale: "de", document: { title: "", remark: "" } }];
    expect(partedGaps(kept, rules, documents)).toEqual({
      all: { locale: "de", gaps: [{ locale: "de", paths: ["/title", "/remark"], total: 2 }], total: 2 },
      shown: { locale: "de", gaps: [{ locale: "de", paths: ["/title"], total: 1 }], total: 1 },
      hidden: ["remark"],
    });
    expect(partedGaps(kept, rules, [{ locale: "de", document: { title: "Neu", remark: "" } }])).toMatchObject({
      shown: null,
      hidden: ["remark"],
    });
    expect(partedGaps(undefined, rules, documents)).toMatchObject({ shown: { total: 2 }, hidden: [] });
  });
});
