import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Content, ContentDocument, ContentModel } from "../content.ts";
import { err, failure, ok } from "../errors.ts";
import { WORKFLOW_TEST_DEFINITIONS, WORKFLOW_TEST_MODEL, workflowContractTests } from "../workflow.contract.test.ts";
import { expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import { createFakeWorkflow } from "@michaelthielemann/kestrel-contracts/testing/fakeWorkflow";

interface Stored {
  id: string;
  createdAt: number;
  updatedAt: number;
  shared: Record<string, unknown>;
  byLocale: Record<string, Record<string, unknown>>;
}

function memoryContent(model: ContentModel, now: () => number): Content {
  const docs = new Map<string, Stored>();
  const defaultLocale = model.defaultLocale ?? "en";
  const isLocalized = (type: string, field: string): boolean => {
    const definition = model.types[type]?.fields[field];
    return typeof definition === "object" && definition.localized === true;
  };
  const write = (type: string, stored: Stored, data: Record<string, unknown>, locale: string): void => {
    for (const [field, value] of Object.entries(data)) {
      if (isLocalized(type, field)) stored.byLocale[locale] = { ...stored.byLocale[locale], [field]: value };
      else stored.shared[field] = value;
    }
    stored.updatedAt = now();
  };
  const view = (stored: Stored, locale: string): ContentDocument => ({
    id: stored.id,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    ...stored.shared,
    ...stored.byLocale[locale],
  });
  const unsupported = () => err(failure("VALIDATION", "not supported by this test double"));

  return {
    model: () => model,
    validate: (_type, data) => ({ ok: true, data }),
    async get(type, id, options) {
      const stored = id === undefined ? undefined : docs.get(`${type}/${id}`);
      return ok(stored === undefined ? null : view(stored, options?.locale ?? defaultLocale));
    },
    async list() {
      return unsupported();
    },
    async create(type, data, options) {
      const stored: Stored = { id: randomUUID(), createdAt: now(), updatedAt: now(), shared: {}, byLocale: {} };
      write(type, stored, data, options?.locale ?? defaultLocale);
      docs.set(`${type}/${stored.id}`, stored);
      return ok(view(stored, options?.locale ?? defaultLocale));
    },
    async set() {
      return unsupported();
    },
    async update(type, id, patch, options) {
      const stored = docs.get(`${type}/${id}`);
      if (stored === undefined) return err(failure("NOT_FOUND", `no ${type} "${id}"`));
      write(type, stored, patch, options?.locale ?? defaultLocale);
      return ok(view(stored, options?.locale ?? defaultLocale));
    },
    async remove(type, id) {
      docs.delete(`${type}/${id}`);
      return ok(undefined);
    },
    async removeTranslation() {
      return unsupported();
    },
  };
}

workflowContractTests(async ({ model, definitions, now }) => {
  const content = memoryContent(model, now);
  return { content, ...createFakeWorkflow({ content, definitions, now }) };
});

describe("fakeWorkflow", () => {
  it("runs a schedule as the configured marker", async () => {
    let clock = 1_000;
    const content = memoryContent(WORKFLOW_TEST_MODEL, () => clock);
    const fake = createFakeWorkflow({
      content,
      definitions: WORKFLOW_TEST_DEFINITIONS,
      now: () => clock,
      scheduleMarker: "timer",
    });
    const doc = expectOk(await content.create("notes", { title: "Hours", status: "draft" }));
    const target = { collection: "notes", documentId: doc.id, locale: "de" };
    expectOk(await fake.workflow.schedule(target, "publish", 2_000, { id: "u1", name: "Ann" }));
    clock = 3_000;
    await fake.runDue();
    expect(expectOk(await fake.workflow.history(target)).items[0]?.actor).toEqual({ id: null, name: "timer" });
  });
});
