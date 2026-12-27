import { execFile } from "node:child_process";
import { extname } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { correctFileName, correctUploadName, judgeFileName, nameFor } from "./names.ts";
import { extensionIn } from "./extensions.ts";

const run = promisify(execFile);

const WITHOUT_NODE = (href: string, call: string) => `
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      if (found.url.startsWith("node:")) throw new Error(\`\${context.parentURL} needs \${found.url}\`);
      return found;
    },
  });
  const { log } = console;
  for (const name of ["Buffer", "process"]) delete globalThis[name];
  const names = await import(${JSON.stringify(href)});
  log(JSON.stringify(names.${call}));
`;

function cpuMs(run: () => void): number {
  const started = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

describe("an uploaded name with a long run of hyphens", () => {
  it("is corrected in the time its length takes", () => {
    expect(
      cpuMs(() => {
        correctUploadName(`a${"-".repeat(1 << 16)}b.png`, "image/png");
      }),
    ).toBeLessThan(500);
  });
});

describe("correctFileName", () => {
  it.each([
    ["photo-1.jpg", { value: "photo-1.jpg", changes: [] }],
    ["Müller & Söhne.pdf", { value: "Mueller-Soehne.pdf", changes: ["address-form"] }],
    ["a\u0007b.txt", { value: "a-b.txt", changes: ["control-characters", "address-form"], removed: ["U+0007"] }],
    ["会议 2026.txt", { value: "会议-2026.txt", changes: ["address-form"] }],
    [`${"n".repeat(300)}.txt`, { value: `${"n".repeat(196)}.txt`, changes: ["shortened"] }],
  ])("says how %j is stored and what changed", (sent, corrected) => {
    expect(correctFileName(sent)).toEqual(corrected);
  });

  it("runs where node's modules and its globals are missing", async () => {
    const { href } = new URL("./names.ts", import.meta.url);
    const { stdout } = await run(process.execPath, [
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "-e",
      WITHOUT_NODE(href, 'correctFileName("Über uns.PNG")'),
    ]);
    expect(JSON.parse(stdout)).toEqual({ value: "Ueber-uns.PNG", changes: ["address-form"] });
  }, 30_000);
});

describe("correctUploadName", () => {
  it("answers the name an upload stores and what changed", () => {
    expect(correctUploadName("Über uns.PNG", "image/png")).toEqual({
      value: "Ueber-uns.png",
      changes: ["address-form"],
    });
    expect(correctUploadName("logo.svg", "image/svg+xml", true)).toEqual({ value: "logo.svg", changes: [] });
    expect(correctUploadName("logo.svg", "image/svg+xml").value).toBe(nameFor("logo.svg", "image/svg+xml"));
  });
});

describe("judgeFileName", () => {
  const longest = `${"n".repeat(251)}.txt`;

  it.each([
    ["the longest name", longest, false],
    ["one character more", `n${longest}`, true],
    ["a control character more, which is not stored", `n\t${longest.slice(1)}`, false],
    ["folders before the name", `a/b/${longest}`, false],
    ["characters outside the basic plane, which count as one", `${"\u{1F389}".repeat(251)}.txt`, false],
  ])("judges %s", (_case, name, tooLong) => {
    expect(judgeFileName(name).tooLong).toBe(tooLong);
  });

  it("lets the name pass that the file has", () => {
    const held = `n${longest}`;
    expect(judgeFileName(held, held)).toEqual({ counted: held, tooLong: false });
    expect(judgeFileName(`${held}n`, held)).toEqual({ counted: `${held}n`, tooLong: true });
  });
});

describe("extensionIn", () => {
  it.each([
    "a.jpg",
    "a.b.jpg",
    ".jpg",
    "..jpg",
    "a..jpg",
    "a.",
    ".",
    "..",
    "",
    "a",
    "a/b.jpg",
    "a/.jpg",
    "a.jpg/",
    "a.jpg/b",
    "/.jpg",
    "a.jpg//",
    "a.JPG",
    "a.jpg ",
    "a\\.jpg",
  ])("finds the extension of %j that node finds", (name) => {
    expect(extensionIn(name)).toBe(extname(name).toLowerCase() === ".jpg" ? extname(name) : "");
  });
});
