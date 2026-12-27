import { describe, expect, it, vi } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import module, { configSchema } from "./module.ts";
import type { Validator } from "./impl.ts";

const address = (part: string) => ({ type: "string", "x-kestrel-address": part });
const link = {
  type: ["object", "null"],
  required: ["type"],
  additionalProperties: false,
  properties: {
    type: { type: "string" },
    label: { type: "string" },
    url: { ...address("url"), pattern: "^(?:https:|/)" },
    email: address("email"),
    tel: address("tel"),
    hash: address("hash"),
    id: { type: "string" },
  },
};
const navigation = {
  type: "array",
  items: {
    type: "object",
    properties: { link: { oneOf: [{ $ref: "#/$defs/internal" }, { $ref: "#/$defs/external" }] } },
  },
  $defs: {
    internal: {
      type: "object",
      required: ["type", "id"],
      properties: { type: { const: "internal" }, id: { type: "string" }, hash: address("hash") },
    },
    external: {
      type: "object",
      required: ["type", "url"],
      properties: { type: { const: "external" }, url: address("url") },
    },
  },
};
const blocks = {
  type: "array",
  items: {
    type: "object",
    properties: {
      text: { type: "string", format: "html" },
      link,
      rows: { type: "array", items: { type: "object", properties: { link } } },
    },
  },
};
const holder = { type: "object", properties: { homepage: address("url") }, required: ["homepage"] };
const schemas = {
  "pages.links": { type: "object", additionalProperties: link },
  "pages.props": { type: "object", properties: { props: holder, rows: { type: "array", items: holder } } },
  "pages.link": link,
  "pages.cta": { ...link, type: "object" },
  "pages.body": blocks,
  "pages.title": { type: "string" },
  "settings.navigation": navigation,
};

async function makeInstance(given: Record<string, unknown> = schemas): Promise<Validator> {
  const config = configSchema.parse({ schemas: given });
  return boundaryCast<Validator>(
    await module.setup(config, {
      get: () => {
        throw new Error("no contract expected");
      },
      find: () => undefined,
      logger: silentLogger,
      root: process.cwd(),
      eventTriggers: [],
    }),
    "host",
  );
}

const capture: Step = async (ctx: Context) =>
  ok({ ...ctx, result: { payload: ctx.payload, corrections: ctx.corrections?.corrections } });

async function run(step: string, field: string, value: unknown) {
  const validator = await makeInstance();
  const res = await runPipeline(
    definePipeline({ name: "test", steps: [step, "capture.payload"] }),
    { body: { [field]: value } },
    { modules: [{ module, instance: validator }], steps: { "capture.payload": capture } },
  );
  const result = boundaryCast<{ payload: Record<string, unknown>; corrections?: unknown } | undefined>(
    res.result,
    "host",
  );
  return { status: res.status, details: res.details, stored: result?.payload[field], corrections: result?.corrections };
}

describe("validate.check corrects the addresses a schema marks", () => {
  it("stores a corrected address and notes it at its place", async () => {
    const res = await run("validate.check:pages.body", "body", [
      {
        link: { type: "external", url: " https://example.org\t", label: " keep " },
        rows: [{ link: { type: "email", email: "Jo@Exämple.de " } }],
      },
    ]);
    expect(res.status).toBe(200);
    expect(res.stored).toEqual([
      {
        link: { type: "external", url: "https://example.org", label: " keep " },
        rows: [{ link: { type: "email", email: "Jo@Exämple.de" } }],
      },
    ]);
    expect(res.corrections).toEqual([
      {
        path: "/body/0/link/url",
        written: "https://example.org",
        changes: ["edge-white-space", "control-characters"],
        removed: ["U+0009"],
      },
      { path: "/body/0/rows/0/link/email", written: "Jo@Exämple.de", changes: ["edge-white-space"] },
    ]);
  });

  it("follows oneOf and $ref", async () => {
    const res = await run("validate.check:settings.navigation", "navigation", [
      { link: { type: "internal", id: "a", hash: "#top" } },
      { link: { type: "external", url: " /a " } },
    ]);
    expect(res.status).toBe(200);
    expect(res.stored).toEqual([
      { link: { type: "internal", id: "a", hash: "top" } },
      { link: { type: "external", url: "/a" } },
    ]);
  });

  it("judges the corrected value", async () => {
    expect(
      (await run("validate.check:pages.link", "link", { type: "external", url: " javascript:alert(1)" })).status,
    ).toBe(400);
  });

  it("drops a member that is empty after the correction and keeps what else there is", async () => {
    const res = await run("validate.check:pages.link", "link", { type: "external", url: "  ", label: "Read" });
    expect(res.stored).toEqual({ type: "external", label: "Read" });
    expect(res.corrections).toEqual([{ path: "/link/url", written: "", changes: ["edge-white-space"] }]);
  });

  it("stores null when only the type is left", async () => {
    expect((await run("validate.check:pages.link", "link", { type: "external", url: " " })).stored).toBeNull();
    expect((await run("validate.check:pages.body", "body", [{ link: { type: "external", url: "" } }])).stored).toEqual([
      { link: null },
    ]);
  });

  it("leaves an object without a type where it is, its empty member included", async () => {
    const res = await run("validate.check:pages.props", "props", {
      props: { homepage: "" },
      rows: [{ homepage: "  " }],
    });
    expect(res.status).toBe(200);
    expect(res.stored).toEqual({ props: { homepage: "" }, rows: [{ homepage: "" }] });
    expect(res.corrections).toEqual([{ path: "/props/rows/0/homepage", written: "", changes: ["edge-white-space"] }]);
  });

  it("rebuilds each object once, however many of its links are emptied", async () => {
    const validator = await makeInstance();
    const steps = async (count: number): Promise<number> => {
      const value = Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, { type: "url", url: " " }]));
      const entries = vi.spyOn(Object, "entries");
      const { value: corrected } = validator.correctAddresses("pages.links", value);
      const visited = entries.mock.results.reduce(
        (sum, result) => sum + boundaryCast<unknown[]>(result.value, "json").length,
        0,
      );
      entries.mockRestore();
      expect(Object.values(boundaryCast<object>(corrected, "json"))).toEqual(Array.from({ length: count }, () => null));
      return visited;
    };
    expect(await steps(400)).toBeLessThan(5 * (await steps(100)));
  });

  it("notes the corrections of a single under its type in the report of an import", async () => {
    const validator = await makeInstance();
    const lines: unknown[] = [];
    const importing: Step = async (ctx: Context) =>
      ok({ ...ctx, transferJob: { mode: "import", report: (line) => void lines.push(line) } });
    const res = await runPipeline(
      definePipeline({ name: "test", steps: ["test.importing", "validate.check:pages.link"] }),
      { body: { link: { type: "url", url: " /a" } } },
      {
        modules: [{ module, instance: validator }],
        steps: { "test.importing": importing },
        writes: { "test.importing": ["transferJob"] },
      },
    );
    expect(res.status).toBe(200);
    expect(lines).toMatchObject([{ reason: "corrected", document: "pages" }]);
  });

  it("leaves a link sent without an address as it is", async () => {
    const res = await run("validate.check:pages.link", "link", { type: "external" });
    expect(res.stored).toEqual({ type: "external" });
    expect(res.corrections).toBeUndefined();
  });

  it("refuses a required link whose address is only spaces as missing", async () => {
    const res = await run("validate.check:pages.cta", "cta", { type: "external", url: "   " });
    expect(res.status).toBe(400);
    const navigationRes = await run("validate.check:settings.navigation", "navigation", [
      { link: { type: "external", url: "   " } },
    ]);
    expect(navigationRes.status).toBe(400);
  });

  it("corrects nothing for an entry of the trash", async () => {
    const value = { type: "external", url: "/a " };
    const res = await run("validate.check:pages.link?origin=trash", "link", value);
    expect(res.stored).toEqual(value);
    expect(res.corrections).toBeUndefined();
  });

  it("finds nothing to correct a second time", async () => {
    const first = await run("validate.check:pages.link", "link", { type: "internal", id: "a", hash: " #x " });
    const second = await run("validate.check:pages.link", "link", first.stored);
    expect(second.stored).toEqual(first.stored);
    expect(second.corrections).toBeUndefined();
  });

  it("declares the write for a schema that carries the mark, and for no other", async () => {
    const described = module.describe?.(await makeInstance()).check;
    expect(described?.("pages.link").writes).toEqual(["payload.link?", "corrections?"]);
    expect(described?.("pages.link").summary).toContain("Correct the link addresses");
    expect(described?.("pages.title").writes).toEqual([]);
    expect(described?.("pages.link?origin=trash").writes).toEqual(["undeclaredRestore?", "unofferedRestore?"]);
    expect(described?.("pages.link?origin=revision").writes).toEqual([
      "undeclaredRestore?",
      "payload.link?",
      "corrections?",
    ]);
  });

  it("refuses to start with a mark that names no part of an address, or that nothing reads", async () => {
    await expect(makeInstance({ "pages.link": { type: "string", "x-kestrel-address": "mail" } })).rejects.toThrow(
      /x-kestrel-address.*"url", "email", "tel" or "hash"/,
    );
    await expect(makeInstance({ "pages.link": { if: { type: "string" }, then: address("url") } })).rejects.toThrow(
      /x-kestrel-address/,
    );
  });
});
