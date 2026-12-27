import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  boot as bootKestrel,
  defineModule,
  type Kestrel,
  type UnwrittenOptionalReadWarning,
} from "@michaelthielemann/kestrel";
import { definePipeline, type PipelineDefinition } from "@michaelthielemann/kestrel/definePipeline";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import authnModule from "@michaelthielemann/kestrel-authn-multi";
import authzModule from "@michaelthielemann/kestrel-authz-roles";
import contentModule from "@michaelthielemann/kestrel-content-default";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { createFakeBlobstore } from "@michaelthielemann/kestrel-contracts/testing/fakeBlobstore";
import eventsDirect from "@michaelthielemann/kestrel-events-direct";
import eventsInmemory from "@michaelthielemann/kestrel-events-inmemory";
import persistenceModule from "@michaelthielemann/kestrel-persistence-sqlite";
import referencesModule from "@michaelthielemann/kestrel-references-default";
import revisionsModule from "@michaelthielemann/kestrel-revisions-default";
import workflowModule from "@michaelthielemann/kestrel-workflow-default";
import { deriveTransferPipelines, moduleOfSteps, type TransferRoute } from "./derive.ts";
import module from "./module.ts";

const blobstore = defineModule({
  name: "blobstore/test",
  provides: [BLOBSTORE],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return createFakeBlobstore();
  },
});

const STATE = "status=published&initial=draft";
const SIGNED = ["authn.requireUser", "authz.requireRole"];
const save = (references: boolean): PipelineDefinition[] => {
  const indexed = references ? ["references.index:pages"] : [];
  return [
    definePipeline({
      name: "createPage",
      steps: [
        ...SIGNED,
        {
          atomic: [
            "workflow.guard:pages",
            `content.complete:pages?${STATE}&origin=new`,
            "content.create:pages",
            "revisions.record:pages",
            ...indexed,
          ],
        },
      ],
    }),
    definePipeline({
      name: "updatePage",
      steps: [
        ...SIGNED,
        {
          atomic: [
            "workflow.guard:pages",
            `content.complete:pages?${STATE}`,
            "content.update:pages",
            "revisions.record:pages",
            ...indexed,
          ],
        },
      ],
    }),
  ];
};
const SAVE_USER = [definePipeline({ name: "createUser", steps: [...SIGNED, "authn.createUser"] })];
const RESTORE: PipelineDefinition[] = [
  definePipeline({
    name: "restorePage",
    steps: [
      ...SIGNED,
      "content.loadTrash:pages?kind=document",
      {
        atomic: [
          "workflow.guard:pages?origin=trash",
          `content.complete:pages?${STATE}&origin=trash`,
          "content.createWithId:pages?origin=trash",
          "content.dropTrash:pages",
        ],
      },
    ],
  }),
  definePipeline({
    name: "restorePageTranslation",
    steps: [
      ...SIGNED,
      "content.loadTrash:pages?kind=translation",
      {
        atomic: [
          "workflow.guard:pages?origin=trash",
          `content.complete:pages?${STATE}&origin=trash`,
          "content.update:pages?origin=trash",
          "content.dropTrash:pages",
        ],
      },
    ],
  }),
  definePipeline({
    name: "restoreRevision",
    steps: [
      ...SIGNED,
      "revisions.restore:pages",
      {
        atomic: [
          "workflow.guard:pages",
          `content.complete:pages?${STATE}&origin=revision`,
          "content.update:pages",
          "revisions.record:pages",
        ],
      },
    ],
  }),
];
const ROUTES: TransferRoute[] = [
  { pipeline: "importCreatePage", save: "createPage", kind: "create", collection: "pages" },
  { pipeline: "importUpdatePage", save: "updatePage", kind: "update", collection: "pages" },
];
const USER_ROUTES: TransferRoute[] = [{ pipeline: "importUser", save: "createUser", kind: "user" }];
const FIELDS = {
  title: { type: "text" as const, required: true, localized: true },
  status: { type: "enum" as const, options: ["draft", "published"], required: true, localized: true },
};

let kestrel: Kestrel | undefined;

afterEach(async () => {
  await kestrel?.stop();
  kestrel = undefined;
});

interface Server {
  content: boolean;
  references: boolean;
  transfer: boolean;
}

async function unwrittenReads(
  { content, references, transfer }: Server,
  added: PipelineDefinition[] = [],
): Promise<UnwrittenOptionalReadWarning[]> {
  const saves = content ? save(references) : SAVE_USER;
  const routes = content ? ROUTES : USER_ROUTES;
  const derived = deriveTransferPipelines(saves, routes, {
    moduleOf: moduleOfSteps([{ name: "authz/roles", steps: ["authz.requireRole"] }]),
  });
  kestrel = await bootKestrel({
    config: {
      modules: [
        { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
        { use: "./blobstore.ts", config: {} },
        ...(content
          ? [
              {
                use: "@michaelthielemann/kestrel-content-default",
                config: {
                  locales: ["de", "en"],
                  defaultLocale: "de",
                  trashRetentionDays: 30,
                  types: { pages: { kind: "multi", fields: FIELDS } },
                },
              },
              { use: "@michaelthielemann/kestrel-revisions-default", config: {} },
              { use: "@michaelthielemann/kestrel-workflow-default", config: { collections: { pages: "default" } } },
            ]
          : []),
        ...(references
          ? [
              {
                use: "@michaelthielemann/kestrel-references-default",
                config: { targets: { pages: { content: "pages" } } },
              },
            ]
          : []),
        { use: "@michaelthielemann/kestrel-authz-roles", config: { roles: { publisher: ["pages.*"] } } },
        { use: "@michaelthielemann/kestrel-authn-multi", config: {} },
        { use: "@michaelthielemann/kestrel-events-inmemory", config: {} },
        { use: "@michaelthielemann/kestrel-events-direct", config: {} },
        ...(transfer ? [{ use: "@michaelthielemann/kestrel-transfer-default", config: { routes } }] : []),
      ],
      triggers: transfer ? derived.triggers : [],
      http: null,
    },
    modules: {
      "@michaelthielemann/kestrel-persistence-sqlite": persistenceModule,
      "./blobstore.ts": blobstore,
      "@michaelthielemann/kestrel-content-default": contentModule,
      "@michaelthielemann/kestrel-references-default": referencesModule,
      "@michaelthielemann/kestrel-authz-roles": authzModule,
      "@michaelthielemann/kestrel-authn-multi": authnModule,
      "@michaelthielemann/kestrel-events-inmemory": eventsInmemory,
      "@michaelthielemann/kestrel-events-direct": eventsDirect,
      "@michaelthielemann/kestrel-revisions-default": revisionsModule,
      "@michaelthielemann/kestrel-workflow-default": workflowModule,
      "@michaelthielemann/kestrel-transfer-default": module,
    },
    pipelines: [...saves, ...(content ? RESTORE : []), ...(transfer ? derived.pipelines : []), ...added],
    logger: silentLogger,
  });
  return kestrel.warnings.flatMap((warning) => (warning.code === "unwritten-optional-read" ? [warning] : []));
}

describe("optional reads of the steps that save, restore and import an entry", () => {
  it.each([
    { content: true, references: true, transfer: false },
    { content: true, references: true, transfer: true },
    { content: true, references: false, transfer: true },
    { content: false, references: false, transfer: true },
  ])("are all written by a step of the server with %o", async (server) => {
    expect(await unwrittenReads(server)).toEqual([]);
  });

  it("are warned about where a pipeline records references that no module of the server finds", async () => {
    const wrong = definePipeline({
      name: "checkByHand",
      steps: [...SIGNED, "transfer.recordCheck:importCheck,foundRefs"],
    });
    expect(await unwrittenReads({ content: true, references: false, transfer: true }, [wrong])).toMatchObject([
      { pipeline: "checkByHand", step: "transfer.recordCheck:importCheck,foundRefs", key: "foundRefs" },
    ]);
  });

  it("fail the boot where transfer.recordCheck has no argument, and say where it comes from", async () => {
    const wrong = definePipeline({ name: "checkByHand", steps: [...SIGNED, "transfer.recordCheck"] });
    await expect(unwrittenReads({ content: true, references: false, transfer: true }, [wrong])).rejects.toThrow(
      /step "transfer.recordCheck" requires an argument; write "transfer.recordCheck:<arg>".*importCheck.*foundRefs after references.remap.*importGaps after content.planComplete.*deriveTransferPipelines/,
    );
  });

  it.each(["foundRefs", "importCheck,references", "importCheck,"])(
    "fail the boot where transfer.recordCheck names %s, which is not what check steps write",
    async (names) => {
      const wrong = definePipeline({ name: "checkByHand", steps: [...SIGNED, `transfer.recordCheck:${names}`] });
      await expect(unwrittenReads({ content: true, references: false, transfer: true }, [wrong])).rejects.toThrow(
        "the argument lists what the check steps before it write",
      );
    },
  );
});
