import { rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeMedia } from "@michaelthielemann/kestrel-contracts/testing/fakeMedia";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { tempDir } from "../../test-fixtures/tempDir.ts";
import { createReferencesDefault, readSchemaFile } from "./impl.ts";
import { site, targets } from "./site.fixture.ts";

const schema = { type: "object", properties: { image: { type: "string", "x-kestrel-ref": "media" } } };

describe("references/default: a watched schema file that cannot be read", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function watching() {
    const dir = tempDir("references-watch-");
    dirs.push(dir);
    const file = join(dir, "body.json");
    let saved = Math.floor(Date.now() / 1000);
    const write = (text: string): void => {
      writeFileSync(file, text);
      saved += 10;
      utimesSync(file, saved, saved);
    };
    write(JSON.stringify(schema));
    const pages = site();
    const id = pages.add({ hero: null, body: { image: "m1" } });
    const warnings: Array<{ message: string; data?: Record<string, unknown> }> = [];
    const refs = createReferencesDefault(
      { targets, schemas: { "pages.body": await readSchemaFile("pages.body", file) }, watch: true },
      pages.content,
      createFakePersistence(),
      () => 1,
      createFakeMedia(),
      (message, data) => warnings.push({ message, ...(data === undefined ? {} : { data }) }),
    );
    const save = async (): Promise<number> => expectOk(await refs.index("pages", id));
    return { file, write, save, warnings };
  }

  it("keeps the last good schema and says once what is wrong with the file", async () => {
    const { file, write, save, warnings } = await watching();
    write("{ half written");
    expect([await save(), await save()]).toEqual([1, 1]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain('schema "pages.body" keeps its last good version, because its file');
    expect(warnings[0]?.data).toMatchObject({ schema: "pages.body", path: file });
    expect(warnings[0]?.data?.hint).toContain("correct the file");
  });

  it("warns again about the next version that cannot be read, and about a file that is gone", async () => {
    const { file, write, save, warnings } = await watching();
    write("{ half written");
    await save();
    write("[]");
    await save();
    rmSync(file);
    await save();
    await save();
    expect(warnings.map(({ message }) => message.replace(/^.*cannot be read: /, ""))).toEqual([
      expect.stringContaining("JSON"),
      "not a JSON object",
      expect.stringContaining("ENOENT"),
    ]);
  });

  it("warns again when the same fault comes back after the file was read", async () => {
    const { write, save, warnings } = await watching();
    write("[]");
    await save();
    write(JSON.stringify(schema));
    await save();
    write("[]");
    await save();
    expect(warnings).toHaveLength(2);
  });
});
