import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FakeApp } from "../fakeApp.fixture.ts";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const url = (...parts: string[]): string => pathToFileURL(join(PACKAGES, ...parts)).href;

export const BUILT_RELEASE = `import { boot, localStartRequested, writeBootReport } from ${JSON.stringify(url("core", "src", "index.ts"))};
import persistence from ${JSON.stringify(url("persistence-sqlite", "module.ts"))};
import content from ${JSON.stringify(url("content-default", "module.ts"))};
import { createServer } from "node:http";
const PERSISTENCE = "@michaelthielemann/kestrel-persistence-sqlite";
const CONTENT = "@michaelthielemann/kestrel-content-default";
const config = { modules: [{ use: PERSISTENCE, config: { file: process.env.DB } }, { use: CONTENT, config: { types: { article: { kind: "multi", fields: JSON.parse(process.env.MODEL_FIELDS ?? '{"title":"text"}') } } } }], triggers: [] };
const kestrel = await boot({ config, modules: { [PERSISTENCE]: persistence, [CONTENT]: content }, pipelines: [], localStart: localStartRequested() });
writeBootReport({ localStart: kestrel.localStart, warnings: [...kestrel.warnings, ...(process.env.EXTRA_WARNING === undefined ? [] : [{ code: "module-warning", module: "probe/host", check: "from-env", message: process.env.EXTRA_WARNING, stopsDeploy: true }])] });
if (process.env.PORT === undefined) await kestrel.stop();
else {
  createServer((req, res) => {
    res.statusCode = req.url === "/ready" ? 200 : 404;
    res.end();
  }).listen(Number(process.env.PORT), "127.0.0.1");
}
`;

/**
 * Writes a stored content model with the extra field `legacy` into the database of `app`: the built release boots on a
 * scratch database once, and its `content_model` table and row are copied over.
 */
export async function seedStoredModel(app: FakeApp | null, script: string, scratch: string): Promise<void> {
  execFileSync(process.execPath, [script], {
    env: { DB: scratch, MODEL_FIELDS: '{"title":"text","legacy":"text"}', PATH: process.env.PATH ?? "" },
    stdio: "pipe",
  });
  const source = new DatabaseSync(scratch, { readOnly: true });
  for (const row of source
    .prepare("SELECT sql FROM sqlite_master WHERE tbl_name = 'content_model' AND sql IS NOT NULL")
    .all())
    app?.run(String(Reflect.get(row, "sql")));
  for (const row of source.prepare("SELECT * FROM content_model").all()) {
    const columns = Object.keys(row);
    app?.run(
      `INSERT INTO content_model (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ...columns.map((c) => {
        const value: unknown = Reflect.get(row, c);
        return typeof value === "bigint"
          ? Number(value)
          : typeof value === "string" || typeof value === "number"
            ? value
            : null;
      }),
    );
  }
  source.close();
  await app?.sync();
}
