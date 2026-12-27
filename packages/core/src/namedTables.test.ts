import { describe, expect, it } from "vitest";
import { z } from "zod";
import { boot, checkBoot, type BootInput, type Kestrel } from "./boot.ts";
import { defineModule, type ModuleDefinition } from "./defineModule.ts";
import { silentLogger } from "./logger.ts";

interface Named {
  instanceState?: Readonly<Record<string, string>>;
  settled?: readonly string[];
}

const naming = (name: string, { instanceState, settled }: Named): ModuleDefinition =>
  defineModule({
    name,
    provides: [],
    requires: [],
    configSchema: z.object({}),
    setup: async () => ({}),
    ...(instanceState === undefined ? {} : { instanceState }),
    ...(settled === undefined ? {} : { settled: async () => settled }),
  });

const input = (modules: Record<string, ModuleDefinition>, localStart: boolean): BootInput => ({
  config: { modules: Object.keys(modules).map((use) => ({ use })), triggers: [], http: null },
  modules,
  pipelines: [],
  localStart,
  logger: silentLogger,
});

async function namedBy(
  modules: Record<string, ModuleDefinition>,
  localStart: boolean,
): Promise<Kestrel["namedTables"]> {
  const kestrel = await boot(input(modules, localStart));
  await kestrel.stop();
  return kestrel.namedTables;
}

const index = naming("search/index", { instanceState: { search_index: "words of the stored documents" } });
const converter = naming("notes/default", {
  instanceState: { notes_runs: "the last pass" },
  settled: ["notes", "notes_tags", "notes"],
});

describe("the tables a module names", () => {
  it("are told with the module that names them, those its work changed only after a local start", async () => {
    const plain = naming("plain/module", {});
    expect(await namedBy({ index, converter, plain }, true)).toEqual([
      { module: "search/index", instanceState: ["search_index"], settled: [] },
      { module: "notes/default", instanceState: ["notes_runs"], settled: ["notes", "notes_tags"] },
    ]);
    expect(await namedBy({ index, converter, plain }, false)).toEqual([
      { module: "search/index", instanceState: ["search_index"], settled: [] },
      { module: "notes/default", instanceState: ["notes_runs"], settled: [] },
    ]);
  });

  it("are refused at every start when two modules name one of them as instance state", async () => {
    const other = naming("search/other", { instanceState: { search_index: "the same words" } });
    const reason =
      'names the table "search_index" as instance state, and so does search/index; a table belongs to the one module that creates it. fix: take "search_index" out of instanceState of the module that does not create it';
    for (const localStart of [true, false])
      await expect(boot(input({ index, other }, localStart))).rejects.toMatchObject({
        code: "table-named-twice",
        module: "search/other",
        reason,
      });
    expect((await checkBoot(input({ index, other }, false), { setup: "none" })).errors).toEqual([
      expect.objectContaining({ code: "table-named-twice", module: "search/other", reason }),
    ]);
  });

  it.each([
    [
      "another module names it as instance state",
      { index, converter: naming("notes/default", { settled: ["search_index"] }) },
      "search_index",
      "search/index names it as instance state",
    ],
    [
      "the module itself names it as instance state",
      { converter: naming("notes/default", { instanceState: { notes: "a copy" }, settled: ["notes"] }) },
      "notes",
      "notes/default names it as instance state",
    ],
    [
      "another module changed it too",
      {
        first: naming("notes/first", { settled: ["notes"] }),
        converter: naming("notes/default", { settled: ["notes"] }),
      },
      "notes",
      "notes/first names it as changed by its work",
    ],
  ])("are refused as the result of a module's work when %s", async (_when, modules, table, claim) => {
    await expect(boot(input(modules, true))).rejects.toMatchObject({
      code: "table-named-twice",
      module: "notes/default",
      reason: `names the table "${table}" as changed by its work on the stored data, but ${claim}, so it is not clear whether an update brings its rows along. fix: let settled name only tables the module creates itself, and none of its instanceState`,
    });
    await expect(boot(input(modules, false))).resolves.toMatchObject({ localStart: false });
  });
});
