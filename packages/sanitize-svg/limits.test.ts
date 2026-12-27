import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createContext, type Context } from "@michaelthielemann/kestrel/context";
import type { KestrelError } from "@michaelthielemann/kestrel/errors";
import type { Result } from "@michaelthielemann/kestrel/result";
import { cleanSvg } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const MIB = 1024 * 1024;
const svg = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg">${inside}</svg>`;

async function upload(text: string, config: { maxBytes?: number } = {}): Promise<Result<Context, KestrelError>> {
  const steps = boundaryCast<Record<string, (ctx: Context) => Promise<Result<Context, KestrelError>>>>(
    module.steps!(configSchema.parse(config)),
    "host",
  );
  const file = (name: string, data: string) => ({
    field: "file",
    filename: name,
    contentType: "image/svg+xml",
    data: new TextEncoder().encode(data),
  });
  return steps.svg!({
    ...createContext({ trigger: { kind: "http", name: "test" }, body: {}, payload: {} }),
    files: [file("a.svg", svg("<rect/>")), file("b.svg", text)],
  });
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
  const out = execFileSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script],
    { encoding: "utf8", cwd: fileURLToPath(new URL(".", import.meta.url)) },
  );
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
      expect(error).toMatchObject({
        code: "VALIDATION",
        status: 400,
        details: { reason: "style-too-complex", field: "file", path: "/files/1", parts, limit: LIMIT },
      });
      expect(error.message).toBe(
        `sanitize/svg: the file is refused, because one of its styles holds ${parts} rules, declarations and comments, and at most ${LIMIT} are read`,
      );
      expect(error.hint).toBe("simplify the drawing, or export it with presentation attributes instead of styles");
    }
  });

  it("is read up to the limit", async () => {
    const result = await upload(svg(`<style>.a{${"fill:red;".repeat(LIMIT - 1)}}</style><rect class="a"/>`));
    expect(result.ok && new TextDecoder().decode(result.value.files[1]?.data)).toBe(
      svg('<rect class="a" fill="red"></rect>'),
    );
  });

  it("is refused before the memory is used", { timeout: 120_000 }, () => {
    for (const source of [
      `"<svg><path style='" + "{".repeat(${2 * MIB - 40}) + "'/></svg>"`,
      `"<svg><style>" + "a{".repeat(${MIB - 40}) + "</style></svg>"`,
    ]) {
      const { refused, ms, mib } = cleanedAlone(source);
      expect(refused, source).toContain("at most 100000 are read");
      expect(mib, source).toBeLessThan(64);
      expect(ms, source).toBeLessThan(2000);
    }
  });
});

describe("a file whose styles grow when they are copied to the elements", () => {
  const shared = (value: number, uses: number) =>
    svg(`<style>.a{fill:${"a".repeat(value)}}</style>${'<g class="a"/>'.repeat(uses)}`);

  it("is refused as too large with what the copies take, the limit, the cause and the fix", async () => {
    const error = await refusal(shared(1000, 500), { maxBytes: 100_000 });
    expect(error).toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      status: 413,
      details: { reason: "copied-styles-too-large", field: "file", path: "/files/1", limit: 100_000 },
    });
    expect(error.message).toBe(
      "sanitize/svg: the file is refused, because its styles take more than 100000 bytes once they are copied to the elements that use them; the file itself is not too large",
    );
    expect(error.hint).toBe(
      "set the style on a group instead of on each element in it, or raise maxBytes of sanitize/svg",
    );
  });

  it("is stored while the copies stay within the limit", async () => {
    expect((await upload(shared(1000, 99), { maxBytes: 100_000 })).ok).toBe(true);
    expect((await upload(shared(1000, 100), { maxBytes: 100_000 })).ok).toBe(false);
  });

  it("does not count the style of an element itself, which only moves", async () => {
    expect((await upload(svg(`<g style="fill:${"a".repeat(1000)}"/>`.repeat(50)), { maxBytes: 60_000 })).ok).toBe(true);
  });

  it("keeps a limit where the cleaning is called without one", () => {
    expect(() => cleanSvg(shared(100_000, 100))).toThrow("take more than 2097152 bytes");
  });

  it("is refused before the copies are built", { timeout: 120_000 }, () => {
    const classes = cleanedAlone(
      `"<svg><style>" + Array.from({ length: 200000 }, (_, n) => ".a" + n.toString(36)).join(",") + "{" + ${JSON.stringify("fill stroke opacity x y r cx cy rx ry width height filter mask color direction display overflow visibility transform".split(" "))}.map((name) => name + ":1").join(";") + "}</style><rect/></svg>"`,
    );
    expect(classes.refused).toBeNull();
    expect(classes.mib).toBeLessThan(120);
    const { refused, ms, mib } = cleanedAlone(
      `"<svg><style>.a{fill:" + "a".repeat(8000) + "}</style>" + '<g class="a"/>'.repeat(140000) + "</svg>"`,
    );
    expect(refused).toContain("its styles take more than 2097152 bytes");
    expect(mib).toBeLessThan(200);
    expect(ms).toBeLessThan(2000);
    const names = `Array.from({ length: 60000 }, (_, n) => "a" + n.toString(36))`;
    const sharing = cleanedAlone(
      `"<svg><style>" + ${names}.map((name) => "." + name).join(",") + "{fill:" + "a".repeat(${MIB}) + "}</style><g class='" + ${names}.join(" ") + "'/></svg>"`,
    );
    expect(sharing.refused).toContain("its styles take more than 2097152 bytes");
    expect(sharing.ms).toBeLessThan(2000);
  });
});

describe("a file whose elements nest too deep", () => {
  const nested = (depth: number, element = "g") =>
    svg(`<${element}>`.repeat(depth - 1) + `</${element}>`.repeat(depth - 1));

  it("is refused with the depth, the limit, the cause and the fix, also for elements that would be taken out", async () => {
    const error = await refusal(nested(513));
    expect(error).toEqual({
      code: "VALIDATION",
      status: 400,
      retryable: false,
      message:
        "sanitize/svg: the SVG file at /files/1 was not stored, because it has more than 512 elements inside each other, and reading it could keep the server busy",
      details: { reason: "markup-too-deep", field: "file", path: "/files/1", depth: 513, limit: 512 },
      hint: "ungroup the drawing, or export it again",
    });
    for (const text of [nested(513, "x"), nested(513, "foreignObject"), "<script>".repeat(513), svg("<g>".repeat(600))])
      expect((await refusal(text)).details, text.slice(0, 80)).toMatchObject({ reason: "markup-too-deep" });
  });

  it("is stored down to the limit", async () => {
    const result = await upload(nested(512));
    expect(result.ok && new TextDecoder().decode(result.value.files[1]?.data)).toBe(nested(512));
  });

  it("is refused fast, whatever it is made of", { timeout: 120_000 }, () => {
    for (const part of ["<g>", "<script>", "<x>", "<text>a"]) {
      const { refused, ms } = cleanedAlone(
        `"<svg>" + ${JSON.stringify(part)}.repeat(${Math.floor((2 * MIB - 5) / part.length)})`,
      );
      expect(refused, part).toContain("more than 512 elements inside each other");
      expect(ms, part).toBeLessThan(1000);
    }
  });
});
