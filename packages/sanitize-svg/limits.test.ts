import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Result } from "@michaelthielemann/kestrel/result";
import module, { configSchema } from "./module.ts";

const MIB = 1024 * 1024;
const svg = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`;

async function upload(text: string, config: { maxBytes?: number } = {}): Promise<Result<Context, KestrelError>> {
  const steps = boundaryCast<Record<string, (ctx: Context) => Promise<Result<Context, KestrelError>>>>(module.steps!(configSchema.parse(config)), "host");
  const file = (name: string, data: string) => ({ field: "file", filename: name, contentType: "image/svg+xml", data: new TextEncoder().encode(data) });
  return steps.svg!({ ...createContext({ trigger: { kind: "http", name: "test" }, body: {}, payload: {} }), files: [file("a.svg", svg("<rect/>")), file("b.svg", text)] });
}

async function refusal(text: string, config: { maxBytes?: number } = {}): Promise<KestrelError> {
  const result = await upload(text, config);
  if (result.ok) throw new Error("the file was accepted");
  return result.error;
}

function cleanedAlone(source: string): { refused: string | null; ms: number; mib: number } {
  const impl = new URL("./impl.ts", import.meta.url).href;
  const script = `
    const { cleanSvg } = await import(${JSON.stringify(impl)});
    cleanSvg("<svg><style>.a{fill:red}</style><rect class='a' style='x:1'/></svg>");
    const text = ${source};
    const before = process.memoryUsage().rss;
    const start = performance.now();
    let refused = null;
    try { cleanSvg(text); } catch (error) { refused = error.message; }
    console.log(JSON.stringify({ refused, ms: performance.now() - start, mib: process.resourceUsage().maxRSS / 1024 - before / ${MIB} }));`;
  const out = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script], { encoding: "utf8", cwd: fileURLToPath(new URL(".", import.meta.url)) });
  return boundaryCast<{ refused: string | null; ms: number; mib: number }>(JSON.parse(out), "json");
}

describe("a file whose styles hold more than is read", () => {
  const LIMIT = 100_000;

  it("is refused with the number, the limit, the cause and the fix, from a style element as from an attribute", async () => {
    for (const [inside, parts] of [
      [`<style>${"{".repeat(LIMIT + 1)}</style>`, LIMIT + 1],
      [`<style>${".a{fill:red;}".repeat(LIMIT)}</style>`, 2 * LIMIT],
      [`<style>${"/**/".repeat(LIMIT + 1)}</style>`, LIMIT + 1],
      [`<rect style="${"x:1;".repeat(LIMIT + 1)}"/>`, LIMIT + 1],
    ] as const) {
      const error = await refusal(svg(inside));
      expect(error).toMatchObject({ code: "VALIDATION", status: 400, details: { reason: "style-too-complex", field: "file", path: "/files/1", parts, limit: LIMIT } });
      expect(error.message).toBe(`sanitize/svg: the file is refused, because one of its styles holds ${parts} rules, declarations and comments, and at most ${LIMIT} are read`);
      expect(error.hint).toBe("simplify the drawing, or export it with presentation attributes instead of styles");
    }
  });

  it("is read up to the limit", async () => {
    const result = await upload(svg(`<style>.a{${"fill:red;".repeat(LIMIT - 1)}}</style><rect class="a"/>`));
    expect(result.ok && new TextDecoder().decode(result.value.files[1]?.data)).toBe(svg('<rect class="a" fill="red"></rect>'));
  });

  it("is refused before the memory is used", { timeout: 120_000 }, () => {
    for (const source of [`"<svg><path style='" + "{".repeat(${2 * MIB - 40}) + "'/></svg>"`, `"<svg><style>" + "a{".repeat(${MIB - 40}) + "</style></svg>"`]) {
      const { refused, ms, mib } = cleanedAlone(source);
      expect(refused, source).toContain("at most 100000 are read");
      expect(mib, source).toBeLessThan(64);
      expect(ms, source).toBeLessThan(2000);
    }
  });
});
