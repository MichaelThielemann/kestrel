import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import type { CheckReport } from "../src/commands/check.ts";
import { copyProject, MINIMAL, removeDir, runCli, tempDir } from "./harness.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function reportOf(dir: string, ...args: string[]): Promise<CheckReport> {
  const { stdout } = await runCli(["check", "--json", "--root", dir, ...args]);
  return boundaryCast<CheckReport>(JSON.parse(stdout), "json");
}

const hostOf = async (dir: string, ...args: string[]): Promise<CheckReport["host"]> =>
  (await reportOf(dir, ...args)).host;

async function store(
  file: string,
  type: string,
  documents: Array<Record<string, unknown>>,
  columns: Record<string, "json">,
): Promise<void> {
  const db = createPersistenceSqlite({ file });
  await db.ensureCollection(type, columns);
  for (const document of documents) await db.createOne(type, document);
  db.close();
}

function example(label: string): string {
  const dir = copyProject(MINIMAL, label);
  dirs.push(dir);
  return dir;
}

describe("kestrel check about content the site no longer declares", { timeout: 60_000 }, () => {
  it("names the pipeline that hands it to visitors, not in the log of a start, and none of the example project as it is", async () => {
    const dir = example("undeclared-read");
    expect(await hostOf(dir)).toEqual([]);
    writeFileSync(
      join(dir, "pipelines", "getSettings.ts"),
      `import { definePipeline } from "../modules.ts";\n\nexport default definePipeline({ name: "getSettings", steps: ["authn.identifyUser", "authz.require:settings.read", "content.get:settings", "authz.fields:settings?shape=item"] });\n`,
    );
    expect(await hostOf(dir)).toEqual([
      expect.objectContaining({
        code: "undeclared-content-delivered",
        severity: "warning",
        pipeline: "getSettings",
        hint: expect.stringContaining("add content.dropUndeclared:settings after content.get:settings") as unknown,
      }),
    ]);
    expect((await reportOf(dir)).warnings.filter((warning) => JSON.stringify(warning).includes("ndeclared"))).toEqual(
      [],
    );
    const human = await runCli(["check", "--root", dir]);
    expect(human.stdout).toMatch(
      /^warning +undeclared-content-delivered pipeline getSettings.*\n +content\.get:settings hands out .*\n +hint: add content\.dropUndeclared:settings/m,
    );
  });

  it("counts the stored parts with --db as a note beside the one warning of the example, and says nothing about an entry without any", async () => {
    const dir = example("undeclared-db");
    const file = join(dir, "stored.db");
    const counted = async () =>
      (await reportOf(dir, "--db", file)).notes.filter(({ code }) => code === "undeclared-content");
    await store(file, "pages", [{ id: "clean", body__de: [] }], { body__de: "json" });
    expect(await counted()).toEqual([]);
    await store(file, "pages", [{ id: "old", body__de: [{ id: "x", type: "carousel", props: {} }] }], {
      body__de: "json",
    });
    expect(await counted()).toEqual([
      {
        code: "undeclared-content",
        message:
          '1 part(s) of 1 stored value(s) of "pages.body" are no longer declared: type "carousel" (1); in old (body__de)',
        hint: expect.stringContaining("nothing has to be done") as unknown,
      },
    ]);
    expect(await hostOf(dir, "--db", file)).toEqual([]);
    const human = await runCli(["check", "--root", dir, "--db", file]);
    expect(human.stdout).toMatch(/^note +undeclared-content\n +1 part\(s\) .*\n +hint: nothing has to be done/m);
    expect(human.stdout).toMatch(/0 errors, 1 warning · 1 note$/m);
  });
});

describe("kestrel update prepare", { timeout: 60_000 }, () => {
  it("hands kestrel-ops the count of the stored parts, and no other command gets it", async () => {
    const dir = tempDir("undeclared-prepare");
    dirs.push(dir);
    const schema = { type: "array", items: { oneOf: [{ type: "object", properties: { type: { const: "hero" } } }] } };
    const modules = [
      {
        use: "@michaelthielemann/kestrel-content-default",
        config: { types: { article: { kind: "multi", fields: { body: "json" } } } },
      },
      { use: "@michaelthielemann/kestrel-validate-jsonschema", config: { schemas: { "article.body": schema } } },
    ];
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-site", private: true, type: "module" }));
    writeFileSync(
      join(dir, "kestrel.config.ts"),
      `export default { modules: ${JSON.stringify(modules)}, triggers: [] };\n`,
    );
    const ops = join(dir, "node_modules", "@michaelthielemann", "kestrel-ops");
    mkdirSync(ops, { recursive: true });
    writeFileSync(
      join(ops, "package.json"),
      JSON.stringify({
        name: "@michaelthielemann/kestrel-ops",
        version: "0.0.0",
        type: "module",
        exports: { "./run": "./run.mjs" },
      }),
    );
    writeFileSync(
      join(ops, "run.mjs"),
      `export const runUpdate = async ([command, file], { reviewContent }) => { console.log(JSON.stringify(reviewContent === undefined ? command : await reviewContent(file))); return 0; };\n`,
    );
    const file = join(dir, "stored.db");
    await store(file, "article", [{ id: "a", body: [{ type: "hero" }, { type: "quote" }] }], { body: "json" });
    const answer = async (command: string): Promise<unknown> =>
      JSON.parse((await runCli(["update", command, file], { cwd: dir })).stdout);
    expect(await answer("prepare")).toEqual([
      {
        message:
          '1 part(s) of 1 stored value(s) of "article.body" are no longer declared: type "quote" (1); in a (body)',
        hint: expect.stringContaining("nothing has to be done") as unknown,
        isNote: true,
      },
    ]);
    expect(await answer("deploy")).toBe("deploy");
  });
});
