import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS_FILE = join(HERE, "..", "..", "..", "docs", "upgrading.md");

function cutoverSection(markdown: string): string {
  const start = markdown.indexOf("## Cutover");
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

function underscoreFieldSection(markdown: string): string {
  const start = markdown.indexOf("#### model-underscore-field");
  const end = markdown.indexOf("\n#### ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

describe("the cutover docs state the real drain condition", () => {
  it("names events.readQueueStatus with pending and running at 0 as the condition for stepping back to events-direct", () => {
    const section = cutoverSection(readFileSync(DOCS_FILE, "utf8"));
    expect(section).toContain("events.readQueueStatus");
    expect(section).toMatch(/pending.*running.*(0|zero)|running.*pending.*(0|zero)/s);
  });

  it("says in step 5 that the pipeline-less data counts stop seeing rows once they are fanned out", () => {
    const section = cutoverSection(readFileSync(DOCS_FILE, "utf8"));
    const stepFive = section.slice(section.search(/^5\. /m));
    expect(stepFive).toMatch(/`events\.readQueueStatus`.*both `pending` and\s+`running` to reach 0/s);
    expect(stepFive).toMatch(/`data`'s\s+pipeline-less counts no longer see those rows/);
  });
});

describe("the underscore-field docs describe the counted, data-verified behaviour", () => {
  it("describes counting stored values per locale column through persistence@1", () => {
    const section = underscoreFieldSection(readFileSync(DOCS_FILE, "utf8"));
    expect(section).toMatch(/persistence@1/);
    expect(section).toMatch(/count per locale column for a localized field/);
  });

  it("lists the model rule as ask / auto in the rule reference table", () => {
    const markdown = readFileSync(DOCS_FILE, "utf8");
    const row = markdown.split("\n").find((line) => line.includes("model/underscore-field"));
    expect(row).toBeDefined();
    expect(row).toContain("ask / auto");
  });
});

function mediaConversionSection(markdown: string): string {
  const start = markdown.indexOf("## 7. Converting the stored media");
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end === -1 ? undefined : end);
}

describe("the media conversion docs name what happens to a 5.x SVG", () => {
  it("says every 5.x SVG is served as application/octet-stream, how the plan lists them and that a new upload gets a new id", () => {
    const section = mediaConversionSection(readFileSync(DOCS_FILE, "utf8"));
    expect(section).toContain("### SVG files");
    expect(section).toContain("application/octet-stream");
    expect(section).toContain("svgDemoted");
    expect(section).toMatch(/new item with a new id/);
  });
});

describe("the upgrade README names every query the tool sends to SQLite itself", () => {
  it("lists the table and column lookups next to PRAGMA quick_check", () => {
    const readme = readFileSync(join(HERE, "..", "README.md"), "utf8");
    expect(readme).toContain("PRAGMA quick_check");
    expect(readme).toContain("sqlite_master");
    expect(readme).toContain("PRAGMA table_info");
  });
});

describe("the media conversion docs say how to go on when every original is lost", () => {
  it("names --originals-gone in the steps and in the usage line", () => {
    const section = mediaConversionSection(readFileSync(DOCS_FILE, "utf8"));
    expect(section).toContain("`--originals-gone`");
    expect(readFileSync(join(HERE, "..", "README.md"), "utf8")).toContain("[--originals-gone]");
  });
});
