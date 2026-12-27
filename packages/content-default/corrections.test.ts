import { describe, expect, it } from "vitest";
import type { TransferReportLine } from "@michaelthielemann/kestrel-contracts/transferContext";
import type { Document } from "@michaelthielemann/kestrel-contracts/persistence2";
import { WRITTEN_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { createContentDefault, type ContentDefault } from "./impl.ts";
import module from "./module.ts";

const TYPED = " \t\u0007\u001b[2J\u0085\u2028\ufffe\r\n\n ";
const LOST = `${TYPED}\u0000a\ud800b`;
const KEPT = `${TYPED}ab`;
const LONG = "x".repeat(WRITTEN_LIMIT);
const ID = "0b8f9f0e-3c55-4d7e-9a53-1f2f7d1f6a10";

const FIELDS = {
  title: { type: "text", localized: true },
  body: { type: "richtext" },
  blocks: { type: "json" },
} as const;
const MODEL: Parameters<typeof createContentDefault>[0] = {
  locales: ["de"],
  defaultLocale: "de",
  types: { notes: { kind: "multi", fields: FIELDS }, settings: { kind: "single", fields: FIELDS } },
};
const SENT = {
  title: LOST,
  body: `${LONG}\u0000`,
  blocks: [{ kind: "hero", text: LOST, rows: [{ name: TYPED }, { name: `${LONG}y\udc00` }] }],
};
const STORED = {
  title: KEPT,
  body: LONG,
  blocks: [{ kind: "hero", text: KEPT, rows: [{ name: TYPED }, { name: `${LONG}y` }] }],
};
const CHANGES = ["control-characters"];
const CORRECTED = {
  corrections: [
    { path: "/title", written: KEPT, changes: CHANGES, removed: ["U+0000", "U+D800"] },
    { path: "/body", written: LONG, changes: CHANGES, removed: ["U+0000"] },
    { path: "/blocks/0/text", written: KEPT, changes: CHANGES, removed: ["U+0000", "U+D800"] },
    { path: "/blocks/0/rows/1/name", changes: CHANGES, removed: ["U+DC00"] },
  ],
  total: 4,
};

async function store(): Promise<{
  content: ContentDefault;
  run: (step: string, input: Record<string, unknown>, extra?: Record<string, Step>) => ReturnType<typeof runPipeline>;
}> {
  const content = await createContentDefault(MODEL, createFakePersistence());
  return {
    content,
    run: (step, input, extra = {}) =>
      runPipeline(definePipeline({ name: "write", steps: [...Object.keys(extra), step] }), input, {
        modules: [{ module, instance: content }],
        steps: extra,
        writes: { "test.import": ["transferJob"] },
      }),
  };
}

describe("content/default: a text with the two characters no store gives back", () => {
  it.each([
    ["content.create:notes", async (content: ContentDefault, id: string) => content.get("notes", id)],
    ["content.createWithId:notes", async (content: ContentDefault) => content.get("notes", ID)],
    ["content.update:notes", async (content: ContentDefault, id: string) => content.get("notes", id)],
    ["content.set:settings", async (content: ContentDefault) => content.get("settings")],
  ])(
    "%s stores it without them in a text field and in a block alike, everything else as typed, and names each place",
    async (step, read) => {
      const { content, run } = await store();
      const before = step === "content.update:notes" ? expectOk(await content.create("notes", { title: "a" })).id : ID;
      const { status, result } = await run(step, { params: { id: before }, body: SENT });
      expect(status).toBe(200);
      expect(result).toMatchObject({ ...STORED, _corrected: CORRECTED });
      const stored = expectOk(await read(content, String(boundaryCast<Document>(result, "host").id)));
      expect(stored).toMatchObject(STORED);
      expect(stored).not.toHaveProperty("_corrected");
    },
  );

  it("sends a sent value back unchanged and says nothing when the text holds neither", async () => {
    const { run } = await store();
    const { result } = await run("content.create:notes", { body: STORED });
    expect(result).toMatchObject(STORED);
    expect(result).not.toHaveProperty("_corrected");
  });

  it("is judged as it is stored, by the check in front of the write too", async () => {
    const { run } = await store();
    const seen: Record<string, unknown>[] = [];
    const look = { "test.look": async (ctx: Context) => (seen.push(ctx.payload), ok(ctx)) };
    expect((await run("content.validate:notes", { body: SENT }, look)).status).toBe(200);
    expect(seen).toEqual([SENT]);
  });

  it("is written by a caller of the contract too where the paths of the value are very long together", async () => {
    const { content } = await store();
    const long = { ["k".repeat(9000)]: Array.from({ length: 1000 }, () => "x") };
    const { id } = expectOk(await content.create("notes", { title: "a", blocks: { ...long, text: "x\u0000" } }));
    expect(expectOk(await content.get("notes", id))?.blocks).toEqual({ ...long, text: "x" });
  });

  it("is written the same by a caller of the contract, who has nobody to tell", async () => {
    const { content } = await store();
    expect(expectOk(await content.create("notes", SENT))).toMatchObject(STORED);
    expect(expectOk(await content.set("settings", SENT))).toMatchObject(STORED);
    const { id } = expectOk(await content.create("notes", { title: "a" }));
    expect(expectOk(await content.update("notes", id, SENT))).toMatchObject(STORED);
  });

  it("is named in the report of an import with the document and the field", async () => {
    const { run } = await store();
    const lines: TransferReportLine[] = [];
    const importing = {
      "test.import": async (ctx: Context) =>
        ok({
          ...ctx,
          transferJob: { mode: "import" as const, report: (line: TransferReportLine) => void lines.push(line) },
        }),
    };
    expect(
      (
        await run(
          "content.createWithId:notes",
          { params: { id: ID }, body: { title: "a\u0000", blocks: [{ text: "b\ud800" }] } },
          importing,
        )
      ).status,
    ).toBe(200);
    expect(lines).toEqual([
      {
        reason: "corrected",
        document: ID,
        field: "title",
        value: "a\u0000",
        written: "a",
        path: "/title",
        changes: ["control-characters"],
        removed: ["U+0000"],
      },
      {
        reason: "corrected",
        document: ID,
        field: "blocks",
        value: "b\ud800",
        written: "b",
        path: "/blocks/0/text",
        changes: ["control-characters"],
        removed: ["U+D800"],
      },
    ]);
  });
});
