import { isErr } from "@michaelthielemann/kestrel/result";
import type { Logger } from "@michaelthielemann/kestrel/logger";
import type { Events } from "@michaelthielemann/kestrel-contracts/events";
import { ownedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.owned";
import type { Content } from "@michaelthielemann/kestrel-contracts/content";
import type { MediaFiles } from "@michaelthielemann/kestrel-contracts/media";
import type { Persistence } from "@michaelthielemann/kestrel-contracts/persistence2";
import type { Workflow, WorkflowDefinition } from "@michaelthielemann/kestrel-contracts/workflow";
import type { BulkConfig } from "./config.ts";
import { createControl, type Control } from "./control.ts";
import { DOCUMENT_KINDS, type PipelineFacts } from "./derive.ts";
import { createLifecycle } from "./lifecycle.ts";
import { createRuns, type Runs } from "./runs.ts";
import { COLLECTIONS, ENTRIES, ENTRIES_INDEXES, ENTRIES_SCHEMA, JOBS, JOBS_INDEXES, JOBS_SCHEMA } from "./store.ts";

export type { BulkConfig } from "./config.ts";
export type { BulkFailure, BulkJob, BulkJobDetail, BulkStart, Control, Page } from "./control.ts";
export type { BulkKind, BulkRoute } from "./derive.ts";
export type { BulkStop, EntryFailure } from "./store.ts";

export interface BulkDeps {
  db: Persistence;
  events: Events;
  /** Tells the version of the document a translation from the trash is written onto; a route for such translations needs it. */
  content?: Content | undefined;
  /** Tells what became of a medium whose run was lost; a route for media needs it. */
  media?: MediaFiles | undefined;
  /** Tells which transitions take a comment, so that a start with one no entry could take is refused. */
  workflow?: Workflow | undefined;
  logger?: Logger | undefined;
  now?: () => number;
  /** Whether the server runs on a copy of the data: jobs are stored and shown, and no entry is started. */
  localStart?: boolean;
}

/** What the module keeps: the jobs of its users and the runs of their entries. */
export interface BulkDefault {
  config: BulkConfig;
  /** What users do with their jobs. */
  control: Control;
  /** The runs of the entries. */
  runs: Runs;
  /** Whether the server runs on a copy of the data. */
  rests: boolean;
  /** The workflows of the site by collection. */
  workflows: Readonly<Record<string, WorkflowDefinition>>;
  /** Filled when the module attaches: what the booted steps of each derived pipeline declare. */
  attached: { facts: ReadonlyMap<string, PipelineFacts> };
}

/** Sets up the module's collections and returns its operations. */
export async function createBulkDefault(config: BulkConfig, deps: BulkDeps): Promise<BulkDefault> {
  const forMedia = config.routes.find((route) => !DOCUMENT_KINDS.includes(route.kind));
  if (forMedia !== undefined && deps.media === undefined)
    throw new Error(
      `bulk/default: the route ${forMedia.pipeline} is for media, and no media@1 provider tells whether a medium was deleted or moved before a restart; add a provider of media@1 or remove the route`,
    );
  const forTranslations = config.routes.find((route) => route.kind === "restoreTranslation");
  if (forTranslations !== undefined && deps.content === undefined)
    throw new Error(
      `bulk/default: the route ${forTranslations.pipeline} restores translations, and no content@1 provider tells the version of the document each is written onto; add a provider of content@1 or remove the route`,
    );
  const db = ownedPersistence(deps.db, "bulk/default", COLLECTIONS);
  for (const [name, schema, indexes] of [
    [JOBS, JOBS_SCHEMA, JOBS_INDEXES],
    [ENTRIES, ENTRIES_SCHEMA, ENTRIES_INDEXES],
  ] as const) {
    const ensured = await db.ensureCollection(name, schema, { indexes });
    if (isErr(ensured)) throw new Error(`bulk/default: cannot create ${name}: ${ensured.error.message}`);
  }
  const attached: BulkDefault["attached"] = { facts: new Map() };
  const rests = deps.localStart === true;
  const shared = {
    db,
    events: deps.events,
    logger: deps.logger,
    now: deps.now ?? Date.now,
    facts: () => attached.facts,
    rests,
  };
  const lifecycle = createLifecycle(config, shared);
  const runs = createRuns(config, { ...shared, lifecycle, content: deps.content, media: deps.media });
  const control = createControl(config, { ...shared, lifecycle, nudge: runs.nudge });
  return { config, control, runs, rests, workflows: deps.workflow?.definitions() ?? {}, attached };
}
