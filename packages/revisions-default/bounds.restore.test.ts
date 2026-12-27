import { describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { Context, Step } from "@michaelthielemann/kestrel/context";
import type { Contract } from "@michaelthielemann/kestrel/defineContract";
import type { Deps } from "@michaelthielemann/kestrel/defineModule";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { ok } from "@michaelthielemann/kestrel/result";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { CONTENT, type Content, type ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { RevisionPage } from "@michaelthielemann/kestrel-contracts/revisions";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import validateModule, { configSchema as validateConfig } from "@michaelthielemann/kestrel-validate-jsonschema";
import module, { configSchema } from "./module.ts";

const model: ContentModel = {
  locales: ["de"],
  defaultLocale: "de",
  types: { pages: { kind: "multi", fields: { title: "text", score: "number" } } },
};

function content(): Content {
  const notImplemented = () => Promise.reject(new Error("not needed"));
  return {
    model: () => model,
    validate: () => ({ ok: true, data: {} }),
    get: notImplemented,
    list: notImplemented,
    create: notImplemented,
    set: notImplemented,
    update: notImplemented,
    remove: notImplemented,
    removeTranslation: notImplemented,
  };
}

function depsWith(providers: Map<string, unknown>): Deps {
  return {
    get<T>(contract: Contract<T>): T {
      if (!providers.has(contract.name)) throw new Error(`no provider for "${contract.name}"`);
      return boundaryCast<T>(providers.get(contract.name), "host");
    },
    find: <T>(contract: Contract<T>): T | undefined =>
      boundaryCast<T | undefined>(providers.get(contract.name), "host"),
    logger: silentLogger,
    root: process.cwd(),
    eventTriggers: [],
  };
}

const save: Step = async (ctx: Context) => ok({ ...ctx, result: { id: "p1", ...ctx.payload } });

async function instances() {
  const providers = new Map<string, unknown>([
    [PERSISTENCE.name, createFakePersistence()],
    [CONTENT.name, content()],
  ]);
  const revisions = await module.setup(configSchema.parse({}), depsWith(providers));
  const validator = await validateModule.setup(
    validateConfig.parse({ schemas: { "pages.score": { type: ["number", "null"], minimum: 1, maximum: 10 } } }),
    depsWith(new Map()),
  );
  return { revisions, validator };
}

describe("revisions/default restoring a snapshot above a configured field bound", () => {
  it("is refused by the field's check and names the field, while a snapshot within the bound restores", async () => {
    const { revisions, validator } = await instances();
    const modules = [
      { module, instance: revisions },
      { module: validateModule, instance: validator },
    ];
    const record = (payload: Record<string, unknown>) =>
      runPipeline(
        definePipeline({ name: "record", steps: ["test.save", "revisions.record:pages"] }),
        { body: payload, payload },
        { modules, steps: { "test.save": save } },
      );
    expect((await record({ title: "Within", score: 5 })).status).toBe(200);
    expect((await record({ title: "Above", score: 99 })).status).toBe(200);
    const listed = await runPipeline(
      definePipeline({ name: "list", steps: ["revisions.list:pages"] }),
      { params: { id: "p1" } },
      { modules },
    );
    const items = boundaryCast<RevisionPage>(listed.result, "host").items;
    const [above, within] = items;

    const restore = (revisionId: string) =>
      runPipeline(
        definePipeline({
          name: "restore",
          steps: ["revisions.restore:pages", "validate.check:pages.score", "test.save"],
        }),
        { params: { id: "p1", revisionId } },
        { modules, steps: { "test.save": save } },
      );
    const refused = await restore(above?.id ?? "");
    expect(refused.status).toBe(400);
    expect(refused.code).toBe("VALIDATION");
    expect(refused.error).toContain("pages.score");
    expect(refused.details).toMatchObject({ fields: [{ field: "score", message: "must be <= 10" }] });

    const restored = await restore(within?.id ?? "");
    expect(restored.status).toBe(200);
    expect(restored.result).toMatchObject({ id: "p1", title: "Within", score: 5 });
  });
});
