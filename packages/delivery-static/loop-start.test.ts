import { describe, expect, it, vi } from "vitest";
import type { Blobstore } from "@michaelthielemann/kestrel-contracts/blobstore";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import { ok } from "@michaelthielemann/kestrel-contracts/errors";
import type { Renderer } from "@michaelthielemann/kestrel-contracts/renderer2";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import { createSiteDefault } from "@michaelthielemann/kestrel-site-default/impl";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { createDeliveryStatic } from "./impl.ts";
import * as loopModule from "./loop.ts";
import { configSchema } from "./module.ts";
import { Runtime } from "./runtime.ts";
import { prepareEnv } from "./setup.ts";
import type { DeliveryDeps } from "./types.ts";

vi.mock("./loop.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof loopModule>();
  return { ...actual, createBackgroundLoop: vi.fn(actual.createBackgroundLoop) };
});

const model: ContentModel = {
  types: {
    pages: {
      kind: "multi",
      fields: {
        slug: { type: "slug", required: true },
        title: { type: "text", required: true },
        status: { type: "enum", options: ["draft", "published"] },
      },
    },
  },
};

const blobs: Blobstore = {
  async put() {
    return ok();
  },
  async get() {
    return ok(null);
  },
  async remove() {
    return ok();
  },
  async move() {
    return ok();
  },
  async list() {
    return ok([]);
  },
};

const renderer: Renderer = {
  formats: () => ["html"],
  async render() {
    return ok({ kind: "rendered", data: "<p></p>", contentType: "text/html", extension: "html" });
  },
};

async function deps(): Promise<DeliveryDeps> {
  const content = await createContentDefault(model, createFakePersistence());
  return {
    content,
    site: createSiteDefault(content),
    renderer,
    blobs,
    db: createFakePersistence(),
    logger: silentLogger,
  };
}

const config = (render: "background" | "events") =>
  configSchema.parse({ types: { pages: {} }, dependencies: { render } });

describe("starting the background loop", () => {
  it("does not start while the runtime is being built, only when asked", async () => {
    const create = vi.mocked(loopModule.createBackgroundLoop);
    create.mockClear();
    const runtime = new Runtime(await prepareEnv(config("background"), await deps(), Date.now));
    expect(create).not.toHaveBeenCalled();
    expect(runtime.env.state.loop).toBeUndefined();
    runtime.scheduler.start();
    expect(create).toHaveBeenCalledTimes(1);
    expect(runtime.env.state.loop).toBeDefined();
    runtime.scheduler.start();
    expect(create).toHaveBeenCalledTimes(1);
    await runtime.env.state.loop?.stop();
  });

  it("is started by createDeliveryStatic, once, and not at all when renders run through events", async () => {
    const create = vi.mocked(loopModule.createBackgroundLoop);
    create.mockClear();
    const delivery = await createDeliveryStatic(config("background"), await deps());
    expect(create).toHaveBeenCalledTimes(1);
    await delivery.close();
    create.mockClear();
    const queued = await createDeliveryStatic(config("events"), {
      ...(await deps()),
      events: { emit: async () => {}, on: () => () => {} },
    });
    expect(create).not.toHaveBeenCalled();
    await queued.close();
  });
});
