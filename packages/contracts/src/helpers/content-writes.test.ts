import { describe, expect, it } from "vitest";
import {
  contentChangeOf,
  missingWriteCompanions,
  splitWriteCompanions,
  type WriteCompanion,
  type WritePipelines,
} from "./content-writes.ts";

const WRITE = { writes: ["result"], input: { type: "object" } };
const REMOVE = { writes: ["result"], errors: { 400: "missing id" } };
const REMOVE_TRANSLATION = { writes: ["result"], errors: { 409: "last translation" } };
const OTHER = { writes: [] };

const DESCRIPTIONS: Record<string, { writes: string[] }> = {
  "content.create": WRITE,
  "content.update": WRITE,
  "content.set": WRITE,
  "content.remove": REMOVE,
  "content.removeTranslation": REMOVE_TRANSLATION,
  "content.get": { writes: ["result"] },
};

function step(spec: string) {
  const name = spec.split(":")[0] ?? spec;
  const module = name.startsWith("content.")
    ? "content/default"
    : name.startsWith("other.")
      ? "other/store"
      : `${name.split(".")[0] ?? ""}/default`;
  return { spec, name, module, description: DESCRIPTIONS[name] ?? OTHER };
}

function manifest(pipelines: Record<string, Array<string | { atomic: string[] }>>): WritePipelines {
  return {
    modules: [
      { name: "content/default", provides: ["content@1"] },
      { name: "other/store", provides: [] },
    ],
    pipelines: Object.entries(pipelines).map(([name, steps]) => ({
      name,
      steps: steps.flatMap((entry) =>
        typeof entry === "string"
          ? [step(entry)]
          : entry.atomic.map((spec) => ({ ...step(spec), atomic: steps.indexOf(entry) + 1 })),
      ),
    })),
  };
}

const REVISIONS: Partial<Record<"write" | "remove" | "removeTranslation", WriteCompanion>> = {
  write: { step: "revisions.record", after: true, consequence: "no revision" },
  remove: {
    step: "revisions.remove",
    after: false,
    consequence: "revisions stay",
    purpose: "to delete them with the document",
  },
  removeTranslation: { step: "revisions.removeTranslation", after: false, consequence: "translation revisions stay" },
};

const REFERENCES: Partial<Record<"write" | "remove" | "removeTranslation", WriteCompanion>> = {
  write: { step: "references.index", after: true, consequence: "stale index" },
  remove: { step: "references.unindex", after: false, consequence: "stale index" },
  removeTranslation: { step: "references.index", after: true, consequence: "stale index" },
};

describe("missingWriteCompanions", () => {
  it("reports a save of a recorded type that runs without the companion after it", () => {
    const found = missingWriteCompanions(
      manifest({
        createPage: [{ atomic: ["content.create:pages", "revisions.record:pages"] }],
        updatePage: [{ atomic: ["content.update:pages"] }],
      }),
      "write-without-revision",
      REVISIONS,
    );
    expect(found).toEqual([
      {
        check: "write-without-revision",
        pipeline: "updatePage",
        message: 'pipeline "updatePage" runs content.update:pages without revisions.record:pages after it; no revision',
        hint: "add revisions.record:pages after content.update:pages",
      },
    ]);
  });

  it("reports a companion that runs before the save it belongs to", () => {
    const found = missingWriteCompanions(
      manifest({ updatePage: ["revisions.record:pages", "content.update:pages"] }),
      "write-without-revision",
      REVISIONS,
    );
    expect(found.map((one) => one.pipeline)).toEqual(["updatePage"]);
  });

  it("reports a companion that has to run ahead of the save and stands after it or nowhere, for each type it is asked for", () => {
    const check = {
      write: {
        step: "references.check",
        after: false,
        before: true,
        consequence: "stored unread",
        types: ["pages", "settings"],
      },
    };
    const pipelines = manifest({
      createPage: [{ atomic: ["references.check:pages", "content.create:pages"] }],
      updatePage: ["content.update:pages", "references.check:pages"],
      setSettings: [{ atomic: ["content.set:settings"] }],
      createNote: ["content.create:notes"],
      deletePage: ["content.remove:pages"],
    });
    expect(missingWriteCompanions(pipelines, "write-without-reference-check", check)).toEqual([
      {
        check: "write-without-reference-check",
        pipeline: "updatePage",
        message:
          'pipeline "updatePage" runs content.update:pages without references.check:pages before it; stored unread',
        hint: "add references.check:pages before content.update:pages",
      },
      {
        check: "write-without-reference-check",
        pipeline: "setSettings",
        message:
          'pipeline "setSettings" runs content.set:settings without references.check:settings before it; stored unread',
        hint: "add references.check:settings before content.set:settings",
      },
    ]);
  });

  it("accepts a removal companion anywhere in the pipeline and reports one that is missing", () => {
    const found = missingWriteCompanions(
      manifest({
        createPage: ["content.create:pages", "revisions.record:pages"],
        deletePage: ["revisions.remove:pages", "content.remove:pages"],
        deleteNote: ["content.remove:pages?force=true"],
      }),
      "write-without-revision",
      REVISIONS,
    );
    expect(found).toEqual([
      {
        check: "write-without-revision",
        pipeline: "deleteNote",
        message:
          'pipeline "deleteNote" runs content.remove:pages?force=true without revisions.remove:pages; revisions stay',
        hint: "to delete them with the document, add revisions.remove:pages",
      },
    ]);
  });

  it("asks a translation removal for its own companion and for the index after it", () => {
    const pipelines = manifest({
      createPage: ["content.create:pages", "revisions.record:pages", "references.index:pages"],
      deletePageTranslation: ["content.removeTranslation:pages"],
    });
    expect(missingWriteCompanions(pipelines, "write-without-revision", REVISIONS).map((one) => one.message)).toEqual([
      'pipeline "deletePageTranslation" runs content.removeTranslation:pages without revisions.removeTranslation:pages; translation revisions stay',
    ]);
    expect(
      missingWriteCompanions(pipelines, "write-without-reference-index", REFERENCES).map((one) => one.message),
    ).toEqual([
      'pipeline "deletePageTranslation" runs content.removeTranslation:pages without references.index:pages after it; stale index',
    ]);
  });

  it("leaves types alone that no pipeline names in a companion step", () => {
    expect(
      missingWriteCompanions(
        manifest({
          createPage: ["content.create:pages", "revisions.record:pages"],
          createNote: ["content.create:notes"],
          deleteNote: ["content.remove:notes"],
        }),
        "write-without-revision",
        REVISIONS,
      ),
    ).toEqual([]);
  });

  it("does not ask for the same atomic group: an index after the group of the save is enough", () => {
    const found = missingWriteCompanions(
      manifest({
        setSettings: [
          "authn.requireUser",
          "authz.require:settings.write",
          { atomic: ["content.set:settings", "site.indexMounts"] },
          "references.index:settings",
          "events.emit:settings.updated",
        ],
        createPage: [{ atomic: ["content.create:pages", "references.index:pages"] }],
      }),
      "write-without-reference-index",
      REFERENCES,
    );
    expect(found).toEqual([]);
  });

  it("accepts a step named in instead, for the same type, where the companion is missing", () => {
    const kept: Partial<Record<"write" | "remove" | "removeTranslation", WriteCompanion>> = {
      ...REVISIONS,
      remove: { step: "revisions.remove", after: false, consequence: "revisions stay", instead: ["content.trash"] },
    };
    const pipelines = manifest({
      createPage: ["content.create:pages", "revisions.record:pages"],
      deletePage: ["content.trash:pages", "content.remove:pages"],
      deleteNote: ["content.remove:notes", "revisions.remove:notes"],
      deleteOther: ["content.trash:notes", "content.remove:pages"],
    });
    expect(missingWriteCompanions(pipelines, "write-without-revision", kept).map((found) => found.pipeline)).toEqual([
      "deleteOther",
    ]);
  });

  it("counts only steps of a content@1 provider, and reads none of them as a write", () => {
    expect(
      missingWriteCompanions(
        manifest({
          createPage: ["content.create:pages", "revisions.record:pages"],
          importPage: ["other.create:pages"],
          readPage: ["content.get:pages"],
        }),
        "write-without-revision",
        REVISIONS,
      ),
    ).toEqual([]);
  });
});

describe("splitWriteCompanions", () => {
  const withScope = (pipelines: Parameters<typeof manifest>[0]): WritePipelines => ({
    ...manifest(pipelines),
    modules: [...manifest({}).modules, { name: "persistence/sqlite", provides: ["persistence@1"], atomicScope: true }],
  });
  const apart = (pipelines: WritePipelines): string[] =>
    splitWriteCompanions(pipelines, "apart", REFERENCES).map((one) => one.pipeline);

  it("reports a change and its companion that no atomic group holds together, and says how to join them", () => {
    expect(
      splitWriteCompanions(
        withScope({ setSettings: [{ atomic: ["content.set:settings"] }, "references.index:settings"] }),
        "apart",
        REFERENCES,
      ),
    ).toEqual([
      {
        check: "apart",
        pipeline: "setSettings",
        message:
          'pipeline "setSettings" does not run content.set:settings and references.index:settings in one atomic group; stale index',
        hint: "put content.set:settings and references.index:settings into one { atomic: [...] } group",
      },
    ]);
    expect(
      apart(
        withScope({
          none: ["content.update:pages", "references.index:pages"],
          two: [{ atomic: ["references.unindex:pages"] }, { atomic: ["content.remove:pages"] }],
          translation: [{ atomic: ["content.removeTranslation:pages"] }, "references.index:pages"],
        }),
      ),
    ).toEqual(["none", "two", "translation"]);
  });

  it("accepts a companion in the group of the change, also beside a second one outside", () => {
    expect(
      apart(
        withScope({
          save: [{ atomic: ["content.update:pages", "references.index:pages"] }, "references.index:pages"],
          remove: [{ atomic: ["references.unindex:pages", "content.remove:pages"] }],
        }),
      ),
    ).toEqual([]);
  });

  it("leaves a pipeline to missingWriteCompanions that runs no companion for the type, or runs it ahead of the save", () => {
    expect(
      apart(
        withScope({
          other: ["content.update:pages", "references.index:notes"],
          early: ["references.index:pages", "content.update:pages"],
        }),
      ),
    ).toEqual([]);
  });

  it("reports nothing where no module provides an atomic scope", () => {
    expect(apart(manifest({ save: ["content.update:pages", "references.index:pages"] }))).toEqual([]);
  });
});

describe("contentChangeOf", () => {
  const content = new Set(["content/default"]);
  const at = (
    name: string,
    description: {
      writes: string[];
      input?: { type: string };
      errors?: Record<number, string>;
      effect?: "none" | "read" | "write";
      storesDocument?: false;
    },
  ) => ({ spec: `${name}:pages`, name, module: "content/default", description });

  it("takes a step that declares storesDocument false as no change, whatever else it declares", () => {
    const state = { writes: ["result"], errors: { 409: "stale" }, storesDocument: false as const };
    expect(contentChangeOf(at("content.markTranslationCurrent", state), content)).toBeUndefined();
    expect(
      contentChangeOf(
        at("content.markTranslationCurrent", { ...state, input: { type: "object" }, effect: "write" }),
        content,
      ),
    ).toBeUndefined();
    expect(
      contentChangeOf(at("content.markTranslationCurrent", { writes: ["result"], errors: { 409: "stale" } }), content),
    ).toBe("write");
  });

  it("takes a step that declares effect read as no change, though it writes result and declares an input schema", () => {
    expect(contentChangeOf(at("content.planImport", { ...WRITE, effect: "read" }), content)).toBeUndefined();
    expect(contentChangeOf(at("content.create", { ...WRITE, effect: "write" }), content)).toBe("write");
    expect(contentChangeOf(at("content.create", WRITE), content)).toBe("write");
  });
});
