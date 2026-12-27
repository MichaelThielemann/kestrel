import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyEdits } from "./apply.ts";
import type { SourceRuleContext } from "./plugin.ts";
import type { Finding } from "./report.ts";
import { upgradingDocs } from "./ruleHelpers.ts";
import { DEFAULT_RULES, readFileOrUndefined } from "./rules.ts";
import { zodDescribeOrderRule } from "./ruleZod.ts";
import { tempDir } from "../../../test-fixtures/tempDir.ts";

let dir: string;
beforeEach(async () => {
  dir = tempDir("kestrel-upgrade-zod-");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function context(): SourceRuleContext {
  return { root: dir, scratch: dir, readFile: readFileOrUndefined, answers: new Map() };
}

async function write(relPath: string, content: string): Promise<string> {
  const file = join(dir, relPath);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, content);
  return file;
}

function applied(finding: Finding | undefined, source: string): string {
  const edits = finding?.fix.kind === "auto" ? finding.fix.edits : [];
  return applyEdits(source, edits).text;
}

describe("zod/describe-order", () => {
  it("moves a .describe() that an object method follows to the end of the chain", async () => {
    const source =
      'import { z } from "zod";\nexport const configSchema = z.object({ smtp: z.object({ host: z.string(), pass: z.string() }).describe("secret").strict() });\n';
    const file = await write("modules/mailer/module.ts", source);
    const findings = await zodDescribeOrderRule.check(context());
    expect(findings).toHaveLength(1);
    expect(findings[0]?.where).toEqual({ file });
    expect(findings[0]?.severity).toBe("error");
    expect(findings[0]?.docs).toBe(upgradingDocs("zod-describe-order"));
    expect(applied(findings[0], source)).toBe(
      'import { z } from "zod";\nexport const configSchema = z.object({ smtp: z.object({ host: z.string(), pass: z.string() }).strict().describe("secret") });\n',
    );
  });

  it("moves it past every object method that follows, on one line or across lines, and keeps a wrapper after it", async () => {
    const source = [
      'import { z } from "zod";',
      "const base = z.object({ user: z.string() });",
      'export const a = base.describe("secret").partial().passthrough().optional();',
      "export const b = z",
      "  .object({ user: z.string() })",
      '  .describe("Mail account")',
      "  .extend({ pass: z.string() })",
      "  .strict();",
      "",
    ].join("\n");
    await write("module.ts", source);
    const findings = await zodDescribeOrderRule.check(context());
    expect(findings).toHaveLength(1);
    const text = applied(findings[0], source);
    expect(text).toContain('export const a = base.partial().passthrough().describe("secret").optional();');
    expect(text).toContain(
      'export const b = z\n  .object({ user: z.string() })\n  .extend({ pass: z.string() })\n  .strict().describe("Mail account");',
    );
  });

  it("moves a .describe() past .or(), .and(), an enum's .extract() or .exclude() and a tuple's .rest()", async () => {
    const source = [
      'import { z } from "zod";',
      'export const a = z.string().describe("secret").or(z.literal(false)).optional();',
      'export const b = z.object({ user: z.string() }).describe("secret").and(z.object({ pass: z.string() }));',
      'export const c = z.enum(["free", "pro", "internal"]).describe("secret").exclude(["internal"]);',
      'export const d = z.enum(["free", "pro"]).describe("secret").extract(["pro"]);',
      'export const e = z.tuple([z.string()]).describe("secret").rest(z.string());',
      "",
    ].join("\n");
    await write("module.ts", source);
    const findings = await zodDescribeOrderRule.check(context());
    expect(findings).toHaveLength(1);
    const text = applied(findings[0], source);
    expect(text).toContain('export const a = z.string().or(z.literal(false)).describe("secret").optional();');
    expect(text).toContain(
      'export const b = z.object({ user: z.string() }).and(z.object({ pass: z.string() })).describe("secret");',
    );
    expect(text).toContain(
      'export const c = z.enum(["free", "pro", "internal"]).exclude(["internal"]).describe("secret");',
    );
    expect(text).toContain('export const d = z.enum(["free", "pro"]).extract(["pro"]).describe("secret");');
    expect(text).toContain('export const e = z.tuple([z.string()]).rest(z.string()).describe("secret");');
  });

  it("leaves a .describe() that is last or followed only by a wrapper, and a file without a zod import", async () => {
    await write(
      "a.ts",
      'import { z } from "zod";\nexport const a = z.object({ pass: z.string() }).strict().describe("secret").optional().default({ pass: "" });\n',
    );
    await write(
      "b.ts",
      'const doc = { describe: (x: string) => ({ strict: () => x }) };\nexport const b = doc.describe("x").strict();\n',
    );
    expect(await zodDescribeOrderRule.check(context())).toEqual([]);
  });
});

describe("zod/describe-order, a secret mark that a later description overwrites", () => {
  it('reports .describe("secret") followed by another .describe() on the same node, without an edit', async () => {
    const source =
      'import { z } from "zod";\nexport const pass = z.string().describe("secret").min(1).describe("Mail password");\n';
    const file = await write("module.ts", source);
    const findings = await zodDescribeOrderRule.check(context());
    expect(findings).toHaveLength(1);
    expect(findings[0]?.where).toEqual({ file });
    expect(findings[0]?.severity).toBe("warning");
    expect(findings[0]?.fix.kind).toBe("manual");
    expect(findings[0]?.suggestion).toContain('.describe("secret")');
    expect(findings[0]?.docs).toBe(upgradingDocs("zod-describe-order"));
  });

  it("reports the overwrite through .brand(), which returns the same node", async () => {
    await write(
      "module.ts",
      'import { z } from "zod";\nexport const pass = z.string().describe("secret").brand<"Pw">().describe("Mail password");\n',
    );
    const findings = await zodDescribeOrderRule.check(context());
    expect(findings).toHaveLength(1);
    expect(findings[0]?.severity).toBe("warning");
  });

  it("leaves a secret mark that comes last, and one below a wrapper that has its own description", async () => {
    await write(
      "a.ts",
      'import { z } from "zod";\nexport const a = z.string().describe("Mail password").describe("secret");\n',
    );
    await write(
      "b.ts",
      'import { z } from "zod";\nexport const b = z.string().describe("secret").optional().describe("Mail password");\n',
    );
    await write(
      "c.ts",
      'import { z } from "zod";\nexport const c = z.string().describe("secret").default("").describe("secret");\n',
    );
    await write(
      "d.ts",
      'import { z } from "zod";\nexport const d = z.string().describe("secret").exactOptional().describe("Mail password");\n',
    );
    expect(await zodDescribeOrderRule.check(context())).toEqual([]);
  });
});

describe("the zod rules", () => {
  it("run with the default rules", () => {
    expect(DEFAULT_RULES.map((r) => r.id)).toContain("zod/describe-order");
  });
});
