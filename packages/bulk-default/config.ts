import { z } from "zod";

const COLLECTION = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

const routeSchema = z
  .object({
    pipeline: z
      .string()
      .regex(
        /^bulk[A-Z][A-Za-z0-9]*$/,
        'the pipeline of a bulk action starts with "bulk" and a capital letter, e.g. "bulkUpdatePage"',
      ),
    source: z.string().min(1),
    kind: z.enum(["change", "delete", "restore", "restoreTranslation", "deleteMedia", "moveMedia"]),
    collection: z.string().regex(COLLECTION).optional(),
    translations: z.string().min(1).optional(),
    madeUpFor: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine(
    (route) => (route.kind !== "deleteMedia" && route.kind !== "moveMedia") === (route.collection !== undefined),
    { message: "a route for documents names its collection, and a route for media names none", path: ["collection"] },
  )
  .refine((route) => route.translations === undefined || route.kind === "restore", {
    message: "only a restore route names one for its translations",
    path: ["translations"],
  });

/** The config of bulk/default: the actions a job may run, and the limits every job is held to. */
export const configSchema = z
  .object({
    routes: z
      .array(routeSchema)
      .default([])
      .describe(
        "The bulk actions: per pipeline the pipeline of the single entry it mirrors (source), what it does (change, delete, restore, restoreTranslation, deleteMedia or moveMedia), for documents the collection, for a restore in translations the pipeline of the route that brings its translations back, and in madeUpFor the steps behind the change whose loss changes nothing because something else makes up for them; the same list deriveBulkPipelines derives them from",
      ),
    maxEntries: z.number().int().positive().max(10_000).default(1000).describe("The most entries one job may have"),
    maxOpenJobs: z
      .number()
      .int()
      .positive()
      .max(100)
      .default(5)
      .describe("The most jobs one account may have under way"),
    raiseAhead: z
      .number()
      .int()
      .positive()
      .max(1000)
      .default(200)
      .describe("The most entries of one job that wait in the event queue at a time"),
    maxAttempts: z
      .number()
      .int()
      .positive()
      .max(20)
      .default(3)
      .describe(
        "How often an entry is tried that fails for a passing reason, or whose run is lost, before it counts as failed",
      ),
    stuckAfterSeconds: z
      .number()
      .int()
      .positive()
      .default(300)
      .describe(
        "After how long without any progress of a job the runs of its entries count as lost; longer than the longest run of one entry",
      ),
    retentionDays: z
      .number()
      .int()
      .positive()
      .max(365)
      .default(7)
      .describe("How many days a job is kept after it ended"),
  })
  .strict()
  .refine((config) => new Set(config.routes.map((route) => route.pipeline)).size === config.routes.length, {
    message: "a pipeline is named by two routes",
    path: ["routes"],
  })
  .refine(
    (config) =>
      config.routes.every(
        ({ translations, collection }) =>
          translations === undefined ||
          config.routes.some(
            (route) =>
              route.pipeline === translations && route.kind === "restoreTranslation" && route.collection === collection,
          ),
      ),
    { message: "translations names no route of kind restoreTranslation for the same collection", path: ["routes"] },
  );

/** The config of bulk/default after its defaults. */
export type BulkConfig = z.infer<typeof configSchema>;
